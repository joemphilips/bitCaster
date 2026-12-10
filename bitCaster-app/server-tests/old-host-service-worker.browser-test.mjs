// A tab of the cached app on an old host ends on the target origin, and the old host keeps
// no service worker. Needs the app build: `npm run test:old-host:browser` makes it and runs
// this test.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, cp, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { chromiumLaunchOptions } from '../../scripts/playwright-launch.mjs'

const deadline = 30000
const app = fileURLToPath(new URL('..', import.meta.url))
for (const file of ['dist/index.html', 'dist/sw.js'])
  await stat(join(app, file)).catch(() => {
    throw new Error(`${file} is missing. Run npm run build first.`)
  })

// The package layout of scripts/prepare-frontend-package.sh: the app build and the server files.
const scratch = await mkdtemp(join(tmpdir(), 'old-host-sw-'))
const served = join(scratch, 'app')
await cp(join(app, 'dist'), served, { recursive: true })
for (const file of [
  'server.js',
  'content-security-policy.js',
  'deployment-identity.js',
  'retirement-sw.js',
])
  await copyFile(join(app, file), join(served, file))
await symlink(join(app, 'node_modules'), join(served, 'node_modules'), 'dir')
const workspaceModules = join(app, '..', 'node_modules')
if (
  await stat(workspaceModules).then(
    (entry) => entry.isDirectory(),
    () => false,
  )
)
  await symlink(workspaceModules, join(scratch, 'node_modules'), 'dir')

// A service worker belongs to one origin. Both servers use the same port. The old host is
// localhost (origin A); the target is 127.0.0.1 (origin B). Both are secure contexts.
const holder = createServer().listen(0, '127.0.0.1')
await once(holder, 'listening')
const port = holder.address().port
await new Promise((resolve) => holder.close(resolve))
const oldOrigin = `http://localhost:${port}`
const targetOrigin = `http://127.0.0.1:${port}`

let server
async function startServer(env) {
  const child = spawn(process.execPath, [join(served, 'server.js')], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const listening = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('Listening on port')) resolve()
    })
    child.stderr.on('data', (chunk) => (output += chunk))
    child.once('exit', (code) => reject(new Error(`server exited with ${code}: ${output}`)))
  })
  await Promise.race([
    listening,
    // An unreferenced timer does not keep the test process alive after the server listens.
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('server did not listen')), deadline).unref(),
    ),
  ])
  return child
}
async function stopServer() {
  if (!server || server.exitCode !== null) return
  const exit = once(server, 'exit')
  server.kill()
  await exit
}

const browser = await chromium.launch(chromiumLaunchOptions())
after(async () => {
  await browser.close()
  await stopServer()
  await rm(scratch, { recursive: true, force: true })
})

test(
  'a tab of the cached app on the old host ends on the target origin with no old worker',
  { timeout: 4 * deadline },
  async () => {
    server = await startServer({})
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`${oldOrigin}/markets/some-market?tab=trade`)
    // The app service worker installs and controls the page.
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, {
      timeout: deadline,
    })
    await page.evaluate(() => localStorage.setItem('old-origin-wallet', 'kept'))

    await stopServer()
    server = await startServer({
      OLD_HOST_NAMES: 'localhost',
      OLD_HOST_TARGET_ORIGIN: targetOrigin,
    })
    // The old worker serves the cached app. The browser finds the retirement worker at its
    // update check, and that worker reloads the page from the network, which redirects it.
    await page.reload()
    await page.waitForURL((url) => url.origin === targetOrigin, { timeout: deadline })
    const moved = new URL(page.url())
    assert.equal(`${moved.pathname}${moved.search}`, '/markets/some-market?tab=trade')
    await page.locator('#root').waitFor({ state: 'attached', timeout: deadline })

    // The old origin has no registration: no worker serves the cached app there again. Only
    // /sw.js of the old host is not redirected, so a page there can read its registrations.
    const probe = await context.newPage()
    const response = await probe.goto(`${oldOrigin}/sw.js`)
    assert.equal(response.status(), 200)
    assert.equal(new URL(probe.url()).origin, oldOrigin)
    await probe.waitForFunction(
      async () => (await navigator.serviceWorker.getRegistrations()).length === 0,
      null,
      { timeout: deadline },
    )
    // The retirement worker does not delete the browser storage of the old origin.
    assert.equal(await probe.evaluate(() => localStorage.getItem('old-origin-wallet')), 'kept')
    // A new visit to the old host ends on the target origin.
    await probe.goto(`${oldOrigin}/portfolio`)
    assert.equal(probe.url(), `${targetOrigin}/portfolio`)
    await context.close()
  },
)

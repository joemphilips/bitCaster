// Local only. Run npm run build for B before this test.
import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { build, preview } from 'vite'
import { chromiumLaunchOptions } from '../../scripts/playwright-launch.mjs'

test('only an update reloads the page, once', { timeout: 180000 }, async (t) => {
  // Build A with Push but no activation handler. Mark its HTML so a stale reload fails.
  const scratch = await mkdtemp(join(tmpdir(), 'app-update-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const publicDir = join(scratch, 'public')
  const outDir = join(scratch, 'a')
  await cp('public', publicDir, { recursive: true })
  await writeFile(join(publicDir, 'update-sw.js'), '')
  await build({
    publicDir,
    build: { outDir },
    logLevel: 'error',
    plugins: [
      {
        name: 'mark-a',
        transformIndexHtml: (html) => html.replace('<html ', '<html data-build="a" '),
      },
    ],
  })

  const serve = (dir, port) =>
    preview({
      configFile: false,
      build: { outDir: dir },
      preview: { host: '127.0.0.1', port, strictPort: true },
    })
  let server = await serve(outDir, 0)
  t.after(() => server.close())
  const { port } = server.httpServer.address()
  const origin = `http://127.0.0.1:${port}`
  const url = `${origin}/portfolio?tab=trade`
  const browser = await chromium.launch(chromiumLaunchOptions())
  t.after(() => browser.close())

  async function visit() {
    const context = await browser.newContext()
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    await context.routeWebSocket('**/*', (socket) => socket.close())
    const page = await context.newPage()
    const visits = []
    page.on('request', (request) => {
      if (request.isNavigationRequest()) visits.push(request.url())
    })
    await page.goto(url)
    await activated(page)
    return { page, visits }
  }

  const checkForUpdate = (page) =>
    page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready
      await registration.update()
    })

  async function activated(page) {
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')
    // A second check of the same build must not trigger another reload.
    await checkForUpdate(page)
  }

  const old = await visit()
  assert.equal(await old.page.locator('html').getAttribute('data-build'), 'a')
  assert.deepEqual(old.visits, [url])
  await server.close()
  server = await serve('dist', port)
  await Promise.all([old.page.waitForEvent('load', { timeout: 30000 }), checkForUpdate(old.page)])
  await activated(old.page)
  assert.equal(await old.page.locator('html').getAttribute('data-build'), null)
  const fresh = await visit()
  assert.deepEqual(fresh.visits, [url])
  assert.deepEqual(old.visits, [url, url])
})

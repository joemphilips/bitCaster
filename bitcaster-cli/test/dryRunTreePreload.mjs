// Print every registered command, its help gaps and its declared --dry-run mode
// instead of parsing arguments. The CLI still runs its startup declaration check first.
import { Command } from 'commander'
import { commandPath, dryRunModeOf } from '../src/dryRunPolicy.ts'

Command.prototype.parseAsync = async function () {
  const commands = []
  const walk = (command) => {
    for (const child of command.commands) {
      commands.push({
        path: commandPath(child),
        // Test-only read of Commander's private action field.
        hasAction: child._actionHandler !== null,
        mode: dryRunModeOf(child) ?? null,
        described: child.description() !== '',
        bareOptions: child.options.filter((o) => !o.description).map((o) => o.flags),
      })
      walk(child)
    }
  }
  walk(this)
  process.stdout.write(`${JSON.stringify(commands)}\n`)
  return this
}

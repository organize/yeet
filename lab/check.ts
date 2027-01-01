import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const directory = new URL('./', import.meta.url)
const incidents = readdirSync(directory).filter(
  (name) => name.startsWith('nightmare-') && name.endsWith('.mts'),
)
const checks = [
  '--compare',
  '--operations',
  '--lifetime',
  '--contract',
  '--dispatch',
  '--palette',
]
for (const runtime of ['node', 'bun']) {
  function run(...args: string[]) {
    execFileSync(runtime, args, { cwd: directory, stdio: 'inherit' })
  }
  for (const name of incidents) run(name)
  run('transfer.mts')
  for (const flags of [[], ['--compact']])
    run('--expose-gc', 'rendezvous.mts', ...checks, ...flags)
}

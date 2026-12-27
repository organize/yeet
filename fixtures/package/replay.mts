import {
  compareSchedules,
  schedule,
  type Controls,
} from '@big-time/yeet/testing'

type Delivery = { delays: number[] }

function printer(duplicate: boolean) {
  return async ({ choose, gate, sleep }: Controls, input: Delivery) => {
    const copies: number[] = []
    const read = () => choose.at('desk "A"#1', { ready: false, lost: true })
    const lost = await read()
    await Promise.all([gate('send'), sleep(input.delays.shift() ?? 0)])
    copies.push(1)
    if (lost && duplicate) copies.push(1)
    await read()
    return { copies }
  }
}

export async function record() {
  const report = await compareSchedules(printer(false), printer(true), {
    seed: 1,
    generate: () => ({ delays: [7] }),
    smaller: ({ delays }) => (delays[0] === 7 ? [{ delays: [1] }] : []),
    maxFaults: 1,
    shrink: true,
    maxContrasts: 8,
  })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected a duplicate')
  const { input, replay, original, contrast, error } = report.error
  if (
    !original ||
    !contrast?.passing ||
    error._tag !== 'Changed:copies' ||
    error.index !== 1
  )
    throw new Error('Missing replay evidence')
  const { passing } = contrast
  return [
    { input: original.input, replay: original.replay },
    { input, replay },
    { input: passing.input, replay: passing.replay },
  ]
}

export async function verify(saved: Awaited<ReturnType<typeof record>>) {
  for (const [i, witness] of saved.entries()) {
    for (const duplicate of [false, true]) {
      const run = await schedule(printer(duplicate), { replay: witness })
      if (
        run._tag !== 'Right' ||
        run.value.maxFaults !== 1 ||
        run.value.outcome.copies.length !== (duplicate && i < 2 ? 2 : 1) ||
        witness.input.delays[0] !== (i === 0 ? 7 : 1)
      )
        throw new Error(`Replay ${i} failed`)
    }
  }
}

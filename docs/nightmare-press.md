[The Nightmares](nightmares.md) · [Run the program](../examples/nightmare-press.mts)

# The Second Evening Edition

At 2 ms the east press publishes the evening edition. At 5 ms the east
press publishes the evening edition. At no point did two presses have
permission to publish at once.

The editor would like to know when we started having two evenings.

```sh
node examples/nightmare-press.mts trace
```

## Read the two receipts

East and west each grant a local lease. A child watches each lease for
expiry. Both presses are ready at 1 ms. The first successful acquisition
wins, its rival stops watching and the rival's lease takes 1 ms to close.
Only then can the newsroom send a story.

| Time | What the newsroom sees                | What the wire service sees |
| ---- | ------------------------------------- | -------------------------- |
| 2 ms | Only `east-1` is live                 | Publish under `east-1`     |
| 3 ms | No receipt. Close the lease and retry | One edition                |
| 5 ms | Only `east-2` is live                 | Publish under `east-2`     |
| 6 ms | Success                               | Two editions               |

These are the times in the **minimized** run. The original receipt delay
was 1 ms. The scheduler shrinks it to zero. The duplicate survives even
when the job finishes comfortably inside the 7 ms deadline.

## Keep the watcher with the lease

Each press starts its watcher before the lease finishes opening. Here is
the ownership part with the clock and the incident log left out.

```ts
import { acquire, resource, spawn } from '@big-time/yeet'

function pressAt(site: string) {
  return resource(async function* () {
    yield* spawn((child) => watch(site, child)) // child: ScopeSignal
    return yield* acquire(() => open(site), { release: close })
  })
}

const presses = resource.first([pressAt('east'), pressAt('west')])
```

An ordinary async generator can start a watcher and open a lease.
Wrapping it in `resource` lets the two branches compete. The winning
watcher stays with its lease until the attempt closes.

## Change one key

```ts
async function* publicationKey(key: 'lease' | 'edition') {
  const id = yield* presses // id: string
  return key === 'lease' ? id : 'evening'
}
```

The press needs a fresh lease on each attempt. The wire service needs the
same edition ID on both attempts. Replay the saved violation with the
second key and the final line at 5 ms becomes `duplicate ignored east-2`.

The program models the wire service with a set. A real publisher needs to
record the edition ID and its effect atomically, and remember it across
restarts. An in-memory set only lasts as long as this experiment.

## Stop the presses

In the second half, watch the two events due at 2 ms. The winning lease
can expire just as the other press reports a jam during release.

- If expiry wins, the owner sees `Rejected` with the monitor's `Expired`
  cause. The jam survives in `Suppressed.suppressed`.
- If the jam wins, it prevents delivery. Closing the winner stops its
  monitor. Either way, nothing is sent.
- Lose a receipt instead and the second answer can tie the deadline.
  The caller gets `Timeout` in the tested schedules even though the wire
  already has the story. Look at the time spent closing the second lease.

The program explores 20 schedules with a 1 ms receipt delay, replays each
with tracing enabled and compares the outcomes. It checks every attempt
starts with no live leases, every send has exactly one, and teardown leaves
none. The invariant is **at most one publication**. A jam can prevent any
publication at all.

[Follow a candidate in diagnostics](diagnostics.md#which-failure-escaped) ·
[Control time and faults](testing.md#race-a-retry-against-a-deadline) ·
[Keep a connection alive](concurrency.md#keep-the-first-working-connection)

## When the wire is busy

The paper is already printed. The wire reports `Busy` and the press jams
while flushing. Should the editor run the job again?

The editor can hand the whole group to `retry` or insist on reading the
wire's answer first. Only the second policy needs a generator.

```ts
async function* readApprovalFirst() {
  const approval = office.fork(check)
  const edition = office.fork(print)
  // edition: Fork<Exit<never, number, { readonly _tag: 'Jam' }>>
  return { check: yield* approval, print: yield* edition }
}

return grouped ? office.forkAll({ check, print }) : readApprovalFirst()
```

If the wire refuses, the editor never reads the printer's result. The
office still owns the failed flush, even if the press has already closed.

| First event  | Read approval first        | Return `office.forkAll({ check, print })` |
| ------------ | -------------------------- | ----------------------------------------- |
| Wire refuses | Busy with the jam attached | Busy with the jam attached                |
| Press jams   | Busy with the jam attached | CleanupFailed with a Jam incident         |

The two approaches disagree about which failure leads. Both must print
once and close once. The program checks both orders, then replays each
with tracing enabled. The earlier lost-receipt incident still needs an
idempotency key. A clean release cannot tell us whether the wire published.

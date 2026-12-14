[← Nightmares](./nightmares.md) · [How scope resources close](concurrency.md#scoped-resources)

# Nightmare II: The Connection Has Tenure

A batch processor acquires one connection for its entire scope and lends it to
four bounded workers. One worker detects a live-demo incident while the other
three are still active. Closing the scope must cancel those workers, await
their nested cleanup, and only then release the shared connection.

The release callback poisons the connection. Every worker touches it during
teardown. A worker that sees poison throws this tagged cleanup defect:

```ts
type UsedAfterRelease = {
  readonly _tag: 'UsedAfterRelease'
  readonly worker: number
  readonly phase: 'teardown'
}
```

That turns an ownership-ordering regression into incident data. The primary
`LiveDemoDetected` becomes `Suppressed`, with
`Rejected<UsedAfterRelease>` entries identifying the workers that touched dead
infrastructure.

[Read the executable source.](../examples/nightmare-ii.mts)

## What Must Hold

- all four workers start before the first outcome closes the scope;
- every worker completes nested teardown;
- the shared connection is released exactly once and strictly last;
- correct ordering leaves `LiveDemoDetected` unsuppressed;
- a poisoned control produces ordered `UsedAfterRelease` cleanup defects.

## Ownership Memo

```text
OWNERSHIP MEMO
  result                 : LiveDemoDetected
  children started       : 4
  children torn down     : 4
  connection released    : yes
  release happened last  : yes
  used after release     : none

POISONED CONTROL
  poison before shutdown : yes
  result                 : Suppressed
  used after release     : workers 1, 2, 3
```

The second run deliberately poisons the connection before child shutdown. The
same worker checks that report `none` in the healthy run then identify workers
`1`, `2`, and `3`, and their teardown rejections appear beneath
`LiveDemoDetected`. The alarm has heard a fire drill.

## Acquisition Abort Window

The Node 26.14.0 output below shows how the program drives a signal-ignorant factory for `N` microtasks while
cancellation is queued at four points around completion. It runs the sweep
twice, changing only which countdown enters the microtask queue first:

```text
ACQUISITION ABORT WINDOW

  abort queued first (adversarial)
  abort  opened  released  exposed
  N-1    1       1         no
  N      1       1         no
  N+1    1       1         no
  N+2    1       1         no

  operation queued first
  abort  opened  released  exposed
  N-1    1       1         no
  N      1       1         no
  N+1    1       1         no
  N+2    1       1         yes
```

Bun 1.4.5 first exposes the resource at `N+2` with cancellation queued first,
and at `N+1` with the operation queued first. The exact offset depends on the
runtime. Both sweeps check that each opened resource is released exactly once
and that a resource opened after cancellation never reaches the generator body.

The same contracts are locked by
[src/resource-order.test.ts](../src/resource-order.test.ts), including a
deliberately poisoned control proving that `UsedAfterRelease` reaches the memo.

## Run it

```sh
node examples/nightmare-ii.mts
bun examples/nightmare-ii.mts
```

CI runs the ownership checks and the acquisition sweep on both runtimes.

---

[← Nightmares](./nightmares.md)

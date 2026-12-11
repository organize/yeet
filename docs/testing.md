# Testing and replay

The CI `test` job runs the Node suite with V8 coverage, the Bun suite, and
Nightmares I through V on each runtime. The job uploads a `test-evidence`
artifact with the coverage summary and one JSON record per fast-check property
and runtime. Run `bun run test:coverage` for current statement, branch,
function, and line percentages across production TypeScript under `src/`.
Tests and test helpers are excluded. [CI workflow](../.github/workflows/ci.yml)

## Concurrency

The [forkEach scheduling tests](../src/fork-each-schedule.test.ts) enumerate all
40 enabled event orders in the one-worker model. With two to five workers,
`fc.scheduler()` controls explicit gates before cancellation and at the start
and end of teardown. The property checks primary error selection, ordered
suppressed errors, exactly-once cleanup, and settlement after cleanup. The
suite replays the previously minimized reentrant-close failure on every run.

The [select properties](../src/select.test.ts) vary when readers become ready
and count the turns each ready reader waits. The cleanup property schedules
pending reads and iterator returns under parent cancellation and consumer exit,
including failing disposers. Their report names are `select-fairness` and
`select-cleanup`.

The [broadcast properties](../src/broadcast-fuzzer.test.ts) schedule source pulls and up to six consumers with independent stopping points. They check ordered delivery, the lag bound, and source retirement. Shutdown cases vary parent cancellation, a domain rejection, and defects in the pending read, rollback, and iterator close. They check the primary failure, defect multiplicity, and exactly-once teardown. The duplicate-rollback counterexample also runs as a pinned regression.

For a longer run, set `FC_RUNS=2500` and `FC_SEED=123` when running the property file on either runtime. A replay path or pinned regression runs one case.

## Reproduce a fast-check run

CI chooses one fresh signed 32-bit seed for Node and Bun. Each property runs
100 generated cases by default. The separate pinned regression runs from its
saved seed and shrink path. A report contains the property name, seed,
runtime, fast-check version, run and shrink counts, and the path when available.
Failures also include fast-check's counterexample and scheduler trace when
applicable. Locally, failures write to `fuzz-results/`. Set `FUZZ_REPORT_DIR`
to save successful runs as well.

Use the same revision, lockfile, and runtime. For example, replay the
reentrant-close counterexample against the generated property with:

```sh
FC_SEED=-1573119101 FC_PATH=0:0:0 node node_modules/vitest/vitest.mjs run \
  src/fork-each-schedule.test.ts -t 'preserves primary and suppressed errors'
```

For Bun, use `bun test` with the same file, filter, and environment variables.
Target the single property named in the report when supplying a path. Omit
`FC_PATH` to repeat a full seeded run.

| Report property      | Test file                      | Test name filter                        |
| -------------------- | ------------------------------ | --------------------------------------- |
| fork-each            | src/fork-each-schedule.test.ts | preserves primary and suppressed errors |
| fork-each-regression | src/fork-each-schedule.test.ts | replays the minimized                   |
| nested-iterators     | src/iterator-fuzzer.test.ts    | unwinds nested iterators                |
| ndjson               | src/stream-fuzzer.test.ts      | matches a whole-buffer                  |
| optimizer            | src/unplugin/transform.test.ts | preserves outcomes and effect order     |

The hand-written scope, resource, stream, and forkEach seed sweeps replay their
fixed ranges directly from the test files.

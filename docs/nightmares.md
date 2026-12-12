[← README](../README.md) · [Documentation](./README.md)

# Nightmares

Each Nightmare is a program you can run on Node or Bun. The audit trail matters
as much as the final value: if the result says the shift ended after one retry,
the fresh-job cursor had better still be closed.

In the first two cases a child fails while other children are working. Their
ordinary losing outcomes drop out of the result. A failure during their cleanup
is retained under `Suppressed`, alongside the error that stopped the batch.

| Case                                                                     | System under stress                                                                                                           | What must remain true                                                                                                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [I: Quarterly Synergy Reconciliation](./nightmare-i.md)                  | A malformed NDJSON expense feed fans into bounded AI and policy work while transactions, SSE streams, and cancellation unwind | One primary domain failure survives; cleanup defects remain attached; unread transport data stays unread; the final outcome survives the wire |
| [II: The Connection Has Tenure](./nightmare-ii.md)                       | Four bounded workers share an outer connection while the scope closes and cancellation races resource acquisition             | Every child finishes teardown before the connection is released; resources opened after cancellation are released and never exposed           |
| [III: The Backlog That Never Opened](#iii-the-backlog-that-never-opened) | A bounded dispatcher exhausts retries before opening a fresh-job cursor                                                       | Early exit closes the active cursor and the shift budget caps total work                                                                      |
| [IV: The Reviewer Said Stop](#iv-the-reviewer-said-stop)                 | A model streams a draft while a reviewer reads the first token                                                                | A ready stop gets a turn and both readers close before the decision returns                                                                   |
| [V. The Auditor Only Read the Header](../examples/nightmare-v.mts)       | Bounded broadcast                                                                                                             | A slow consumer bounds reads and rollback preserves the header error                                                                          |
| [VI. The Printer Lost Its Lease](../examples/nightmare-vi.mts)           | An unjoined child fails while printing                                                                                        | Losing the lease interrupts the report and survives a rollback failure                                                                        |

The Roman numerals are catalog numbers. The programs are not chapters, feature
timelines, or increasingly elaborate excuses for the previous program.

## III. The Backlog That Never Opened

A dispatcher gives retries first claim on a 100-job shift. Its inputs are
synchronous generators that open a cursor on the first pull and close it in
`finally`. `Iterator.concat(retries, freshJobs).take(100)` sets the order and
total budget. `signal.forkEach` runs up to four jobs concurrently.

The executable checks two endings. Stop after the first completion with 200
retries available and the retry cursor closes while the fresh cursor stays
unopened. Finish a shift with three retries and 97 fresh jobs get through
before the fresh cursor closes. [Read the executable](../examples/nightmare-iii.mts).

## IV. The Reviewer Said Stop

The model has budget for ten thousand tokens. The reviewer reads one and says
“stop.” Returning from the `review` arm seals the draft. The executable counts
both published and minted tokens. One may already be in flight when the
reviewer intervenes. Both readers must see cancellation and close exactly once.
[Read the executable](../examples/nightmare-iv.mts).

## V. The Auditor Only Read the Header

Three consumers share one upload. The header checker retires after one chunk. Stalling storage limits source pulls to two, and releasing it lets storage and the digest receive all 10,000 chunks in order. A second run rejects the header and fails storage rollback. [Read the executable](../examples/nightmare-v.mts).

## Run Them

```sh
node examples/nightmare-i.mts
node examples/nightmare-ii.mts
node examples/nightmare-iii.mts
node examples/nightmare-iv.mts
node examples/nightmare-v.mts
node examples/nightmare-vi.mts

bun examples/nightmare-i.mts
bun examples/nightmare-ii.mts
bun examples/nightmare-iii.mts
bun examples/nightmare-iv.mts
bun examples/nightmare-v.mts
bun examples/nightmare-vi.mts
```

All six examples are type-checked with the repository and are intentionally absent
from the published package. The npm tarball has suffered enough.

---

[← Documentation](./README.md)

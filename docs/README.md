# Documentation

[← README](../README.md)

[Roadmap](roadmap.md) · [0.10 release notes](releases/v0.10.0.md) · [Migration guide](../README.md#upgrading-from-09)

Start with the [expense policy](../README.md#quick-start). Its return type tells
the receipt printer which messages it needs. The [nightly posting job](../README.md#four-workers-one-ledger)
applies the same policy to a feed and keeps the ledger open until its last worker finishes.

| When you need to…                                                       | Read                                                                    |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Decide which checks should stop the job and which should accumulate     | [Composition helpers](composition.md)                                   |
| Keep a shared connection alive through cancellation and cleanup         | [Concurrency and resources](concurrency.md)                             |
| Find out why a scope is still waiting                                   | [Diagnostics](diagnostics.md)                                           |
| Recover from a malformed row or bound a response body                   | [Streams and bytes](streams.md)                                         |
| Parse unknown input with an existing Standard Schema                    | [Parsing and composition](composition.md#parse-with-an-existing-schema) |
| Send the complete outcome to another process and validate it on arrival | [Serialization and schemas](serialization.md)                           |
| Understand which recovery handlers can be inlined                       | [Credit recovery](optimizer.md#recovering-a-payment)                    |
| Measure scope allocation and signal retention                           | [Allocation costs](benchmarks.md#scope-and-schema-allocation-costs)     |
| Compile a hot generator into branches                                   | [Build-time optimizer](optimizer.md)                                    |
| Check an import, signature, or bundle size                              | [API reference](reference.md)                                           |
| Reproduce throughput measurements or a failing schedule                 | [Benchmarks](benchmarks.md) · [Testing and replay](testing.md)          |

For a complete program, start with [Quarterly Synergy Reconciliation](nightmare-i.md).
Its post-mortem shows the input bytes actually consumed, the rollback failure, and the JSON
envelope that reached Finance. For a full shutdown and restart, try
[The Last Ferry to Yesterday](nightmare-vii.md). The [Nightmare index](nightmares.md)
collects all eight cases.

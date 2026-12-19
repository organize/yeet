[Guide](README.md) · [Testing and replay](testing.md)

# Nightmares

Four incidents, each with a question you can answer by running the code.
Start with a race that fits on one receipt. End with a ferry full of
passengers who would quite reasonably like their money back.

| When you arrive                             | What you know                              | What you have to prove                              |
| ------------------------------------------- | ------------------------------------------ | --------------------------------------------------- |
| [Before the next sale](nightmare-museum.md) | Two desks printed ticket #1                | The same race can't issue a duplicate after the fix |
| [During a recount](nightmare-election.md)   | Three vans stopped, two sacks came back    | Which van is stuck and what stopped the convoy      |
| [At press time](nightmare-press.md)         | Two editions printed under separate leases | A retry cannot publish the same edition twice       |
| [After a restart](nightmare-ferry.md)       | Two refunds issued, one receipt filed      | Every passenger gets exactly one refund             |

## Run them

From the repository root, run `bun install`. These programs import the
local source. Each command runs on Node 26+ or with `bun` in place of
`node`. Every case checks its own answers.

### The Museum of Unique Objects

```sh
node examples/nightmare-museum.mts trace
```

Both desks report success. Look for the two reservations before the first
print. Then watch the program replay the same choices with one increment
moved across an `await`.

[Read the incident](nightmare-museum.md) · [Inspect the program](../examples/nightmare-museum.mts)

### The Office of Premature Congratulations

```sh
node examples/nightmare-election.mts Harbour
```

The mayor has a crowbar and twelve missing telegrams. Read the pending
operations before you read the final report. Which van should he open?

[Read the incident](nightmare-election.md) · [Inspect the program](../examples/nightmare-election.mts)

### The Second Evening Edition

```sh
node examples/nightmare-press.mts trace
```

Two presses promise the same job. Watch a missing receipt turn one lease
at a time into two editions. Replay it with the key the wire service needs.

[Read the incident](nightmare-press.md) · [Inspect the program](../examples/nightmare-press.mts)

### The Last Ferry to Yesterday

```sh
node examples/nightmare-ferry.mts recall/312/123
```

The cable broke after the bank credited the second passenger. Follow
that passenger through shutdown and restart. Drop the argument to run
all 108 interruptions and compare every transfer with a clean shift.

[Read the incident](nightmare-ferry.md) · [Inspect the program](../examples/nightmare-ferry.mts)

[← Nightmares](./nightmares.md) · [How selection shares turns](concurrency.md#the-reviewer-gets-a-turn)

# Nightmare IV: The Reviewer Said Stop

City Hall has commissioned a 10,000-token retraction. Legal has approved
the following text in full.

> Oops.

The model would like to add “Furthermore,” followed by 9,998 tokens.

[Read the executable source.](../examples/nightmare-iv.mts)

## The Publication Record

There are two counters in the newsroom. The model counts tokens it has
minted. The press counts words it has put in front of the public. Only the
press can wake the reviewer, and it does so **after** the first successful
write. By then the word is out, whatever the editor decides.

`signal.select({ token, review, ticker })` gives each desk one pending read
or one ready item. The editor gets a place in line as soon as the command
is ready. The model can have one more token in flight in this schedule.
It cannot keep moving the editor to the back of the queue.

That distinction is worth a line in the accounts. A draft containing one
word would also pass inspection if the model had quietly minted the other
9,999 at municipal expense. The executable allows at most two.

## An Order for the Previous Edition

The editor sends a server-sent event in three pieces. Here is the message
after the newsroom has put it back together in the stale-command run.

```text
event: editor
id: 16
data: stop
```

The press is running edition **17**. While `sse` assembles the command,
the editor's arm of the loop holds the floor. No more copy goes to press.
`ensure` checks both the event name and the edition before the desk acts
on the verb.

| Run                | What reached the street | What came back to City Hall                       |
| ------------------ | ----------------------- | ------------------------------------------------- |
| Stop, edition 17   | Oops.                   | `Right({ command: 'stop', draft: ['Oops.'] })`    |
| Stop, edition 16   | Oops.                   | `WrongEdition` with the offending ID `'16'`       |
| Blackout           | Nothing                 | `PressOffline` from the failed write              |
| Recall, edition 17 | Oops.                   | `Suppressed` with `Recall` as the primary failure |

The blackout is awkward for the reviewer. Nobody can send the first-write
notification. Cancellation has to wake that desk too, or the whole city
will be waiting for a word the press never printed.

## The Desk That Filed No Copy

The ticker spends the entire edition inside a single read. Usually it
wakes on cancellation and throws the signal's reason. That is an expected
way to end the read.

During the recall the tape snaps instead. Once the model, reviewer and
ticker have all signed out, the press tries to release the edition lock.
The lock has rusted shut.

The caller gets `Recall` for edition 17, followed by two `Rejected` entries
in `suppressed`, first **Ticker tape snapped**, then **Edition lock rusted**.
The program checks each desk closed exactly once, the lock release ran
once and nobody tried to print afterwards.

City Hall has since recalled the retraction. The publication record still
says “Oops.”

## Run it

```sh
node examples/nightmare-iv.mts
bun examples/nightmare-iv.mts
```

---

[← Nightmares](./nightmares.md)

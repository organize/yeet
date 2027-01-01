[Lab](README.md) · [Measurements](benchmarks.md)

# Lab Nightmares

| When you arrive                              | What you know                                  | What you have to prove                      |
| -------------------------------------------- | ---------------------------------------------- | ------------------------------------------- |
| [After closing time](nightmare-passport.md)  | The office closed before the printer finished  | Which reply reached the clerk after closing |
| [On the last line](nightmare-telegram.md)    | The printer stopped one letter early           | Which acknowledgement erased the telegram   |
| [At the switchboard](nightmare-ministry.md)  | Two live lines and no conversation             | Who wakes the clerk when the caller leaves  |
| [In the darkroom](nightmare-darkroom.md)     | The scope failed and the printer still printed | Which handoff authorized the rejected proof |
| [Inside the archive](nightmare-seal.md)      | Two receipts and no proof                      | Which dependency keeps the clerk waiting    |
| [On the last train](nightmare-connection.md) | The harbour has gone quiet                     | Whether the shelter is still reachable      |
| [At the map printer](nightmare-palette.md)   | Two receipts and no colours                    | Which reader still needs the original map   |

Run these programs from the repository root. See the [lab setup](README.md#reproduce).

### The Passport Office of Nowhere

```sh
node lab/nightmare-passport.mts
```

Ask for a stamp and a payment receipt. Compare the stamps issued when
the office closes during a printer flush.

[Read the incident](nightmare-passport.md) · [Inspect the program](nightmare-passport.mts)

### The Telegram That Said NO

```sh
node lab/nightmare-telegram.mts
```

The scanner wants its page back. The printer wants one letter at a time.
Replay an old acknowledgement against the last letter.

[Read the incident](nightmare-telegram.md) · [Inspect the program](nightmare-telegram.mts)

### The Ministry of Interrupted Conversations

```sh
node lab/nightmare-ministry.mts
```

Lift both receivers. Let the caller hang up. Replay the cancellation
that arrived while the recorder was flushing, then check who received
a message after closing.

[Read the incident](nightmare-ministry.md) · [Inspect the program](nightmare-ministry.mts)

### The Last Negative

```sh
node lab/rendezvous.mts --nightmare --compact
```

Reject the proof, turn the lights on and jam the press. Compare the
messages with the final exit. Move the same conversation into a child
and see which refusal reaches the parent.

[Read the incident](nightmare-darkroom.md) · [Inspect the program](rendezvous.mts)

### The Seal That Needed Its Own Proof

```sh
node lab/rendezvous.mts --nested --compact
```

Send the lab into a second conversation. Stop the archive during
cleanup and find out why a spill prevents a print under just one
owner. Then make the clerk wait for the photographer's key.

[Read the incident](nightmare-seal.md) · [Inspect the program](rendezvous.mts)

### The Last Connection

```sh
node lab/rendezvous.mts --dispatch --compact
```

Give the railway and harbour one frequency. Let both speak first,
stop the sender inside `next()` and try to end the conversation one
turn too soon. Compare the paired driver with two native iterators.

[Read the incident](nightmare-connection.md) · [Inspect the program](rendezvous.mts)

### The Map Without Colours

```sh
node lab/rendezvous.mts --palette --compact
```

Lend a map, borrow a palette slot in return and lose the connection.
Inspect the pixel recorded by the printer as it closes.

[Read the incident](nightmare-palette.md) · [Inspect the program](rendezvous.mts)

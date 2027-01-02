---
title: 'bitcaster-cli for AI agents'
description: 'Install bitcaster-cli, give it to an AI agent, read its JSON output, and keep the wallet safe.'
sidebar:
  order: 1
  label: 'bitcaster-cli for agents'
---

An AI agent that can run shell commands can use `bitcaster-cli` for you. It can read markets, check
fees, submit orders, and create markets. The CLI prints JSON, so the agent can read each result. The
agent spends the funds in the CLI wallet. Read [Keep your funds safe](#keep-your-funds-safe) before
you add funds.

## What the agent can do

The CLI is an application interface for scripts and trading AI agents. Tell the agent to run
`bitcaster-cli --help` and `bitcaster-cli <command> --help` to find the available commands and
options. The command groups include `account`, `market`, `order`, `wallet`, `score`, `mint`, `relay`, `signer`,
`config`, and `daemon`.

The CLI sends long-running wallet work to `bitcaster-daemon`. The daemon is a local process that
holds the wallet and its saved operations. The CLI starts the daemon when a command needs it. Keep
the daemon running while an order, a payment, or a market creation is in progress.
The CLI waits up to 60 seconds for the daemon to answer with matching settings.
Check `result.state` in `bitcaster-cli health`. Even with `"ok": true`, `order-hub-start-failed` means the order hub failed to start.

## Set up the CLI

Download the CLI from the [latest release](https://github.com/joemphilips/bitCaster/releases/latest).
There is an archive for Linux on x64 and an archive for macOS on Apple silicon. You need Node.js
22.15 or later. There is no Windows archive, because order submission does not work on Windows yet.

On Linux, download the archive and the checksum file. Check the archive, then extract it:

```bash
curl -fLO https://github.com/joemphilips/bitCaster/releases/latest/download/bitcaster-cli-linux-x64.tar.gz &&
  curl -fLO https://github.com/joemphilips/bitCaster/releases/latest/download/SHA256SUMS &&
  grep ' bitcaster-cli-linux-x64.tar.gz$' SHA256SUMS | sha256sum -c - &&
  tar -xzf bitcaster-cli-linux-x64.tar.gz &&
  export PATH="$PWD/bitcaster-cli-linux-x64/bin:$PATH" &&
  bitcaster-cli --help
```

The commands stop at the first failed step. If the checksum check fails, download both files
again. A new release can appear between the two downloads.

On macOS, use `bitcaster-cli-darwin-arm64` instead of `bitcaster-cli-linux-x64`, and
`shasum -a 256 -c -` instead of `sha256sum -c -`. The archive contains the CLI, the daemon, and the
oracle helper that market creation uses. To keep `bitcaster-cli` available in a new shell, add the
`bin` directory to `PATH` in your shell profile.

Optionally, check that the release workflow on the main branch of this repository built the
archive. This step needs the GitHub CLI:

```bash
gh attestation verify bitcaster-cli-linux-x64.tar.gz --repo joemphilips/bitCaster \
  --cert-identity https://github.com/joemphilips/bitCaster/.github/workflows/release-cli.yml@refs/heads/main \
  --deny-self-hosted-runners
```

Every CLI release is a beta prerelease. The release version has the form
`<major>.<minor>.<patch>-beta.<n>`, and a later release has a larger `<n>`. A later release can
change commands, output, or stored data without a compatibility promise. A newer daemon can upgrade the
stored data at its first start, and an older daemon cannot open it afterwards. Do not restore an old copy of
the data after new orders or payments: the copy does not contain them. `bitcaster-cli --version`
prints the release version and the source commit, for example `0.2.0-beta.1124+0123456789ab`.

You can also build the CLI from a clone of the public repository. You need Git and Node.js 22.15 or
later. The build needs only the `cashu-ts` submodule.

```bash
git clone https://github.com/joemphilips/bitCaster.git
cd bitCaster
git submodule update --init cashu-ts
npm ci
npm link --workspace bitcaster-cli
bitcaster-cli --help
```

`npm ci` installs the dependencies and builds the CLI. `npm link` puts `bitcaster-cli` in the global
bin directory of npm. This build does not include the oracle helper, so it cannot create markets. Use
a release archive to create markets.

The CLI defaults to a local development engine and mint. Set the bitCaster engine URL and mint
URL. `--trust-engine-url` trusts the engine URL: the daemon starts only with a trusted engine URL,
and without a terminal the CLI cannot ask you. Then create the wallet profile:

```bash
bitcaster-cli config set --engine-url https://api.bitcaster.market --trust-engine-url --mint-url https://mint.bitcaster.cash
bitcaster-cli daemon init --new-recovery-phrase-file ./recovery-phrase.txt
```

`daemon init` saves the wallet seed and a Nostr key in `~/.bitcaster`. To keep the agent's wallet
apart from other CLI wallets, add `--datadir <path>` to every command, or set
`BITCASTER_DATADIR`. Choose how `daemon init` gets the wallet seed. You cannot change this choice
later.

- `--new-recovery-phrase-file <path>` creates a new seed with a 12-word recovery phrase.
  `daemon init` writes the phrase to this new file, which only you can read. It does not print the
  phrase. The path must not exist, and it must be outside the data directory. Otherwise,
  `daemon init` stops and changes nothing. If `daemon init` cannot write and check the file, it
  tries to remove the file and stops. Its message tells you if the file can still exist. If
  `daemon init` fails after it writes the file, it keeps the file.
- `--recovery-phrase-file <path>` restores a seed from its English BIP-39 phrase. Put the phrase in
  a file that only you can read. `daemon init` then prints the `wallet recover-seed` command that
  restores the funds that the mint issued to the seed. A paid on-chain deposit that waits for ecash
  also needs its quote ID. See [Deposit bitcoin on-chain](/technical/#deposit-bitcoin-on-chain).
- Without a seed option, `daemon init` creates a random seed. This seed has no recovery phrase, and
  you cannot add a phrase later.

The phrase does not contain the Nostr key, so `daemon init` creates a new Nostr key. To use a Nostr
key that you have, also give `--nostr-secret-key-file <path>`. The file holds the key as `nsec`,
64-character hex or NIP-49 `ncryptsec`. For an `ncryptsec`, also give
`--nostr-secret-key-passphrase-file <path>` with its passphrase. Make each file readable only by you.
Give each option only once. Give only one of `--wallet-seed-hex-file`, `--recovery-phrase-file`, and
`--new-recovery-phrase-file`.

Before you add funds, write the new phrase on paper. Compare the paper with the file, word by word.
Then delete the file. Then add funds:

```bash
bitcaster-cli wallet invoice create --amount-msat 25000
```

Pay the Lightning invoice from another wallet. Then check it with
`bitcaster-cli wallet invoice show <quote-record-id>` and `bitcaster-cli wallet balance`. Amounts use
msat: 1,000 msat is 1 sat.

## Example session

Tell the agent what to do and what limits to obey. For example:

> Use bitcaster-cli. Find a market about the weather and show me its order book.
> Buy one Yes share with a price limit of 420. Show me the fees and wait for my
> approval before you submit the order.

The agent can then run these commands:

```bash
bitcaster-cli market list --search weather --limit 5
bitcaster-cli order book <condition-id>-Yes
bitcaster-cli order fee-preview --market <condition-id>-Yes --outcome Yes \
  --side Buy --price 420 --amount-msat 1000 > fees.json
bitcaster-cli order submit --market <condition-id>-Yes --outcome Yes \
  --side Buy --price 420 --amount-msat 1000 --fee-consent-file fees.json
bitcaster-cli order wait <condition-id>-Yes <order-id>
bitcaster-cli wallet positions
```

`wallet positions` sends held condition IDs to the engine only when asset monitoring is on.
With the default `assetMonitoringEnabled=false` or `--offline`, it skips the query and returns `market: null`.
An unavailable market also gives `market: null`. Otherwise, check `market.closed` and `market.result`.
The result is `active`, `pending` (closed without a result), `winner` or `loser`.
`market.claimableAmountMsat` is the winning amount in whole msat. It is zero for other results.

A market id has the form `<condition-id>-<outcome>`. In an ordinary market, `--amount-msat 1000` is
one share. `--price` sets a limit. Omit it to use the Auto limit of the server. Save the
`fee-preview` output unchanged, and use the same order values in `order submit`. Public orders are
fill-or-kill: the order fills completely or not at all. `order wait` stops at its timeout. It does
not cancel the order.

To create a market, check the fee first. Then approve that wallet debit:

```bash
bitcaster-cli market creation-quote --outcomes Yes,No
bitcaster-cli market create --creation-id <id> \
  --title "<question>" --description "<how it resolves>" \
  --outcomes Yes,No --maturity-epoch <unix-time> \
  --relay <relay-url> --max-wallet-debit-msat <msat>
```

To add an image, add `--thumbnail <file>`. The file must be a JPEG, PNG, or WebP image of at most
5 MiB. A relative path starts at the current directory.

Keep the creation id. Use it with `market creation-status` and `market creation-resume`. The first
market creation on a new engine URL asks you to confirm the URL. Without a terminal prompt, the CLI
refuses. Run that first creation yourself, or add `--trust-engine-url` after you check the URL.

## Read the JSON output

JSON is the default output, and `--json` selects it explicitly. Daemon results have the form
`{ "ok": true, "result": ... }`. On failure, the CLI writes a JSON object to standard output.
It contains `"ok": false`, `code`, and `error`.
`engine-unreachable` means the request failed. `engine-deadline` means it timed out or stopped.
`engine-response-invalid` means the CLI could not decode the response. Other failures without a
specific code use `cli-error`. The usual exit code is 1. A usage error (`cli-usage`) exits with code 2.
A validation error (`cli-input`) exits with code 3. Warnings and progress messages go to standard error.
If a funds command has extra positional arguments, the CLI stops before execution with `cli-usage` and exit code 2.
`market watch`, `market chat follow`, and `wallet watch`
print one JSON object on each line. A few setup commands, such as `daemon init`, print plain text.

`order-submission-unconfirmed` means the request may have reached the engine, so do not resend the order.
An interrupted submission stream can produce this code.
If you stop waiting with Ctrl+C, the CLI reports the same code and exits with code 130.
During recovery, the daemon only reads the order, and `order list` shows it when the daemon finds it.

`order-preparation-incomplete` means the daemon did not send the order.
During recovery, the daemon returns the reserved funds.

A result can also contain a `warnings` array. The code `conditional-keyset-final-expiry-soon` means
that a position in the wallet reaches the final expiry of its mint keyset in less than 7 days, or is
past it. After that time, the mint does not have to honor the position. Tell the agent to sell or
claim that position first. See [Final expiry warnings](/technical/#final-expiry-warnings).

## If the mint refuses an order

Before the daemon submits an order, it prepares the order funds at the mint. Some mint refusals
prove that the preparation did not complete and cannot complete later. After such a refusal, the
daemon checks the reserved funds again and ends the order attempt. Then `order submit` fails with
the code `order-attempt-released` and the mint code in `mintError`. The `error` text is, for
example, "The mint refused the order (mint code 11008). No order was submitted. The reserved funds,
less any consolidation fee already paid, are available again." If another operation spent part of
the funds, the daemon releases only the remaining funds. You can submit a new order.

After other failures, the funds stay reserved, and the daemon checks the result again. The interval
increases after each failed check, up to 15 minutes. `order recovery` shows the order operations
that the daemon still recovers, and the order attempts that a mint refusal ended. If the mint refuses
the same request five times with the same code, the daemon stops the automatic checks. The entry
then shows `"halted": true`, the mint code, and a `retryCommand`, for example
`bitcaster-cli order retry <operation-id>`. A refund also stops at once when the mint holds the
outputs of an earlier output plan of that refund, but not the outputs of its current plan. The
daemon does not use those outputs as the refund. That entry shows `"halted": true` and a
`retryCommand`, but no `mintError`. Run the `retryCommand` to send the check one more time. A
daemon restart also starts the automatic checks again. `order retry` supports `--dry-run`. While
an earlier sell in a market still prepares its funds, `order submit` refuses a new sell in that
market with the code `order-sell-preparation-pending` and reserves no funds.

When another wallet command fails because of a mint answer, the `error` text is fixed. A coded
refusal shows "mint request was refused (mint code 11001)", with the code and a short detail in
`mintError`. Another mint HTTP answer shows "mint request failed (HTTP 502)".

## Funds that a command cannot spend

During custody recovery, `score buy` returns `custody-recovery-pending`.
Use `score status --fee-consent-file <file>` with the original quote to check the delivery.
This command reads the status without starting a payment.

The daemon keeps a custody record of each proof that it can spend. A proof without this record
still counts in `wallet balance`, but no command spends it. When only such proofs could complete a
command, the command stops before any effect with the code `custody-repair-required`. The `error`
text states that custody does not record some available funds and that this command cannot spend
them. These commands can stop with this code: `wallet send`, `wallet pay quote`,
`wallet pay execute`, `market fund`, `score buy`, the Score top-up of `order submit`, `wallet split`,
and `wallet consolidate`. A command that the recorded proofs can pay does not stop.

New ecash sends and payments through the mint can use at most 128 input proofs.
The estimated custody record must also fit in 64 KiB.
`wallet-operation-too-large` means the wallet sent nothing.
Use a smaller amount. For a fixed amount, combine proofs first.
Send part of your balance as ecash to yourself. Receive it in the same wallet.

## Split and consolidate positions

`wallet split <condition-id> <amount-sats>` turns regular funds into the given amount of each
outcome collection of the market. The amount does not need to match the amounts of the input
proofs. The split is one convert at the mint, so it pays one input fee for its input proofs. The
change returns as regular funds. A retry with the same `--operation-id` resumes the saved split or
returns its result. The daemon refuses an operation id of another split, with another condition,
amount, or mint.

A split and `wallet consolidate <market-id>` read the condition at the mint before any effect. When
the mint does not know the condition, the command stops with the code `market-not-found`. When the
mint records a result for the condition, the command stops with the code `market-not-pending`. These
refusals reserve no funds.

A split also stops before any effect with these codes:

- `insufficient-funds`: the regular funds cannot pay the amount and the input fee.
  `result.requiredMsat` is the amount and the input fee. `result.availableMsat` is the regular
  funds that the split can spend. When proofs without a custody record would complete the split,
  the code is `custody-repair-required`.
- `split-input-fee-zero`: the mint charges no input fee, and the mint refuses a convert without a
  fee.
- `split-input-limit`: the split needs more than 256 input proofs. Split a smaller amount.
- `split-group-limit`: the market has more than 15 outcome collections. One convert holds at most
  16 output groups, and the change uses one of them.
- `split-output-limit`: the split needs more than 256 outputs. Split a smaller amount.

The mint can record the result after this check. Then the mint refuses the convert, and the split or
the consolidation stops with the code `market-not-pending`. The daemon then reads the state of each
input at the mint. When each input is unspent, the daemon releases the funds, and you can use them
again. Otherwise the funds stay reserved.

Use `bitcaster-cli wallet consolidate <market-id> --strategy <strategy>` for a pending market.
Use `--all` in place of the market ID to check each market ID in the wallet balance.
With `--dry-run --all`, the CLI shows one plan per condition.

- `merge` combines equal amounts of all single outcomes except one into one collection.
  Regular funds pay the input fee.
- `sweep` uses two or more collections that each exclude one outcome.
  It returns the common value as regular funds after the fee. It keeps the remaining value in positions.
- `reclaim` is the default. It uses all positions in the market to recover the common value after the fee.
  It spends no regular funds.

The CLI prints one JSON response per market ID. Check `ok`. A refusal includes `code` and `error`.
Check each response even if the exit code is 0.
`ctf-consolidation-no-gain` can return `"ok": false` with exit code 0.
With `--all`, the same applies to `market-not-pending`.
If no inputs match, `result.status` is `skipped`. Check `result.reason`.

Use `bitcaster-cli --dry-run wallet consolidate <market-id>` with a running daemon.
The daemon reads the mint. It reserves no funds and sends no conversion request.
For a plan, `result.inputAmountsMsat` and `result.outputAmountsMsat` give amounts by collection.
`*` means regular funds. `result.convertFeeMsat` gives the fee.
`result.collateralReturnedMsat` gives the regular funds you get back.
If `result.firstPageOnly` is `true`, the amounts cover only the first conversion.
If a later conversion fails, `ok` stays `true`. Check `result` for completed conversions and `error` for the failure.

`wallet consolidate-proofs` no longer exists. The option `--consolidate-proofs` of
`order fee-preview` and `order submit` is a different feature.

## Market chat

`market chat` reads, follows, sends, and moderates the chat room of a market. See
[Market chat and comments](/technical/reference/market-chat/) for the room rules.

```bash
bitcaster-cli market chat read <condition-id>
bitcaster-cli market chat follow <condition-id>
bitcaster-cli market chat send <condition-id> "<text>"
bitcaster-cli market comments <condition-id> --sort top
```

`market chat read` prints the room. `market chat follow` prints the room and then each change. Each
line has the `type` `message`, `hidden` (an operator hid the message), or `pins` (the complete pins).
Ctrl-C ends `follow` with exit code 0. `market comments --sort top` prints Top comments.

`market chat send` signs the message with the selected signer. A send needs the chat Score minimum.
Below it, the command prints the code `market-chat-score-required` with `minimumScore`, `balance`,
and `clientMessageId`. It does not buy Score. Buy the missing Score with `score quote` and `score buy`.
Then send the same text again with `--client-message-id <id>`, so that the engine adds the message
only once. After the code `market-chat-rate-limited`, wait `retryAfterSeconds` seconds, then send again
in the same way.

An operator subject moderates with these commands:

```bash
bitcaster-cli market chat hide <condition-id> <message-id>
bitcaster-cli market chat hide <condition-id> <comment-id> --comment
bitcaster-cli market chat pin <condition-id> <message-id>
bitcaster-cli market chat unpin <condition-id> <message-id>
bitcaster-cli market chat mute <subject>
bitcaster-cli market chat unmute <subject>
```

`--comment` hides a super chat. The selected signer signs each request, and the engine URL must be
trusted, as for market creation. A refused command prints `"ok": false`, the `status` and `code` of the
engine, and an `error` text, and exits with code 1. The code `market-chat-stale-mutation` means that
the last applied mutation of the same target has the same or a later signed second. Run the command
again in a later second.

## Keep your funds safe

The agent controls all funds in the CLI wallet. It can spend them on trades, fees, and Participation
Score. Score is non-refundable. Add only the amount that the agent may trade.

The agent can read the files in the CLI data directory, and they hold the wallet. Use a new wallet
for the agent. Do not import the recovery phrase of your main wallet, and do not give the phrase to
the agent. Anyone with the phrase can spend that wallet's funds.

Tell the agent to show you `order fee-preview` and `market creation-quote` results before it
submits. Put `--dry-run` before a command to check the command without acting. The `--help` of each
command states its dry-run mode, and every command has a mode. A supported command prints
`{"dryRun": true, "method", "params"}` and changes nothing. `params` does not contain secret values.
`order submit`, `market create`, and `wallet invoice create` are supported. A read-only command runs
normally. It does not change funds, orders, markets, keys, or settings. A refused command stops with
exit code 2 before it acts. `daemon init`, `daemon stop`, and `daemon restart` refuse `--dry-run`.

With `--dry-run`, the CLI does not start the daemon. A command that needs the daemon then works only
when the daemon already runs. Put `--dry-run` before any `--`, and give it no value. Otherwise, the
CLI stops with exit code 2. A dry run does not prove that the operation can succeed. Keep the data
directory until every operation has a final result.

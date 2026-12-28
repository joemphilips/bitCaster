---
title: Technical Reference
sidebar:
  order: 0
---

This section describes the public technical behavior of bitCaster.

This section is written for AI agents and client developers. It is complete and precise, and it is long on purpose. If you are a person who wants to understand bitCaster, start with [bitCaster 101](/user-guide/getting-started/overview/).

## Request body limits

Requests with a body can receive `429` before authentication when concurrent
upload capacity is full. Valid credentials do not bypass this limit. Reduce
simultaneous requests and follow the endpoint's retry and recovery rules.
This refusal uses `limitCode: "request-body-concurrency"` and `Retry-After: 1`.
The one-second delay is a retry hint, not a promise that capacity will be free.

A declared body length above the endpoint limit receives `413` before
authentication. For an admitted request, streamed bodies and bodies larger than
their declared length also receive `413` when they exceed the endpoint limit.

Protected Nostr endpoints can reject missing or malformed credentials with `401`
before reading a request body. This also applies to chunked bodies with no declared
length. A declared oversized body still receives `413` first. A correctly encoded
event must still pass signature, request-target, and body-hash validation.

## Sign the request URL

For REST requests, the signed `method` tag must match the HTTP verb exactly,
including case. For example, sign `GET`, not `get`, for a `GET` request.

For NIP-98, sign the URL that the client sends. Only the scheme and host ignore
case. The path and retained query must match exactly, including case, parameter
order, and percent encoding. For example, `+` differs from `%20`, and `%2f`
differs from `%2F`. Keep explicit ports unchanged. Malformed percent escapes
are refused.

URL comparison excludes the decoded parameter names `access_token`, `id`, and
`negotiateVersion`. These names are case-sensitive; `ID` remains signed.
Repeated parameter names are refused, including encoded or case aliases such
as `id` with `i%64` or `ID`. Do not add duplicate transport parameters.
For OrderHub Bearer or query-token authentication, sign the logical HTTP(S) hub
URL without `/negotiate`. The same signed URL supports negotiation and the
WebSocket connection. These exceptions do not permit other URL changes.

See [Authentication](/technical/protocol/authentication/) for the signing flow.

## Custom clients and automation

Use the CLI as an application interface for a custom GUI or TUI, scripts,
and trading AI agents. Commands provide JSON results for programs to consume.
For Predictions, `bitcaster-cli order book <market-id>` reads the public order book. For Futures prices, history, subscriptions and orders, see [Numeric trading](/technical/reference/numeric-trading/).
Set and trust the engine URL with
`bitcaster-cli config set --engine-url <url> --trust-engine-url`.
See [CLI settings](#cli-settings) for the environment variables and options.
The daemon writes the wallet backup of its profile. Set the backup environment with
`bitcaster-cli config set --recovery-index-realm <realm>`.
`bitcaster-cli wallet backup status` returns the state of the daemon writer as JSON:
`realm`, `status`, and a `reason` for `pending` or `blocked`.
See [Wallet backup of the CLI](/technical/reference/wallet-recovery/#wallet-backup-of-the-cli).
Use `bitcaster-cli market comments <condition-id>` to read public comments as JSON.
This read does not need a wallet.

Use `bitcaster-cli market history <condition-id> --timeframe 7d` to read price history.
It returns the latest applied history at once.
The comments command accepts `--minimum-event-order <event-order>` and `--refresh`.
Pass the source position unchanged. It is opaque.
Use `--refresh` to capture the current source head for the read.
The JSON result retains `snapshotEventOrder`.
The history result also retains the server time `asOf`.
These reads do not require a wallet, signer, or daemon.

```bash
bitcaster-cli market comments <condition-id> --minimum-event-order <event-order>
bitcaster-cli market history <condition-id> --timeframe 7d
```

Put the global `--dry-run` option before a command to check it without acting:

```bash
bitcaster-cli --dry-run market fund begin <condition-id> --amount-msat 8000 --max-wallet-debit-msat 8002
```

Each command's `--help` states its dry-run mode.
A supported command prints `{"dryRun": true, "method": ..., "params": ...}`.
`method` names the intended operation. `params` holds its request without secret values.
It does not move funds or change orders, markets, keys, or settings.
A read-only command runs normally.
It does not change funds, orders, markets, keys, or settings.
With `--dry-run`, the daemon must already run, because a dry run never starts it.
A refused command stops with exit code 2 before it acts.
`daemon init`, `daemon stop`, and `daemon restart` refuse `--dry-run`.
Put `--dry-run` before any `--` and give it no value.
Otherwise, the CLI stops with exit code 2.
A dry run does not prove that the operation can succeed.

Use `bitcaster-cli --help` and each command's `--help` to check current support.
The CLI provides the operations of the web app.
Full application capability parity is the design goal.
It does not require the CLI to reproduce browser rendering or browser storage.
CLI clients use the same public authorization and settlement rules.

### CLI settings

Each CLI setting has a key in the `daemon` object of `config.json`, an
environment variable, and a global option:

| Key                                    | Environment variable                                 | Option                                       | Value                                                                         | Default                 |
| -------------------------------------- | ---------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------- |
| `engineUrl`                            | `BITCASTER_ENGINE_URL`                               | `--engine-url`                               | https or loopback http URL                                                    | `http://localhost:5000` |
| `mintUrl`                              | `BITCASTER_MINT_URL`                                 | `--mint-url`                                 | https or loopback http URL                                                    | `http://localhost:8085` |
| `bitcoinNetwork`                       | `BITCASTER_BITCOIN_NETWORK`                          | `--bitcoin-network`                          | `bitcoin`, `testnet`, `signet`, or `regtest`                                  | `bitcoin`               |
| `assetMonitoringEnabled`               | `BITCASTER_ASSET_MONITORING_ENABLED`                 | `--asset-monitoring-enabled`                 | `true` or `false`                                                             | `false`                 |
| `autoRetireResolvedConditionInventory` | `BITCASTER_AUTO_RETIRE_RESOLVED_CONDITION_INVENTORY` | `--auto-retire-resolved-condition-inventory` | `true` or `false`                                                             | `true`                  |
| `recoveryIndexRealm`                   | `BITCASTER_RECOVERY_INDEX_REALM`                     | `--recovery-index-realm`                     | `bitcaster-production`, `bitcaster-staging`, `bitcaster-local`, or `disabled` | `bitcaster-production`  |

The CLI uses the value of the highest layer that sets it. The layers, from
lowest to highest, are the built-in default, `config.json`, the environment
variable, and the option. For example, `BITCASTER_ENGINE_URL` replaces
`engineUrl` of `config.json`, and `--engine-url` replaces both.
An invalid value in a layer stops the command. The error names the setting and
the layer. The engine URL checks apply to the URL of each layer. For example,
market creation needs an https or loopback engine URL that you trust.
An engine or mint URL can contain only printable ASCII characters. It cannot
contain a space or a user name and password before the host.

During token import, the daemon rejects redirects and nonpublic mint addresses for keyset lookups.
It allows loopback addresses only if the configured mint uses a loopback HTTP URL.

`bitcaster-cli config set` writes only `config.json`. Give it the setting
options, for example `bitcaster-cli config set --engine-url <url>`.
`config set --asset-monitoring enabled` or `disabled` also sets
`assetMonitoringEnabled`. `bitcaster-cli config get <key>` shows the effective
value and its source: `default`, `file`, `environment`, or `option`.
`bitcaster-cli config list` shows all settings.

Only `--datadir` or `BITCASTER_DATADIR` selects the data directory, because the
directory holds `config.json`. The option replaces the environment variable.
The default is `~/.bitcaster`.
`daemon init` and `wallet recover-seed` use only `config.json` and the defaults.

A daemon that the CLI starts uses the environment and option settings of that
CLI. A running daemon refuses each command of a CLI that has other environment
or option settings. The error code is `daemon-settings-mismatch`. The error
names each setting that differs, by its option and environment variable, but
not its value. Then run `bitcaster-cli daemon restart` with the settings that
you want.

The daemon signs its requests to the engine, for example its orders and its
wallet backup writes. So it starts only with a trusted engine URL: the default
URL, or a URL in `cli.trustedEngineUrls` of `config.json`. Before the CLI starts or
restarts the daemon, it checks the engine URL of the daemon, from any layer.
For another URL, the CLI asks you to trust it. Add the global option
`--trust-engine-url` to trust it without the question. The CLI then saves the
URL in `cli.trustedEngineUrls` and writes the saved URL to standard error. Without a
terminal, the CLI does not ask. It stops with exit code 3, and the error names
the URL. To set and trust a URL in one command, use
`bitcaster-cli config set --engine-url <url> --trust-engine-url`. With
`config set`, the option trusts only the URL that the command writes, so it
needs `--engine-url`. If `BITCASTER_ENGINE_URL` replaces that URL, the next
daemon start checks the URL of the environment variable.
The daemon also refuses to start with an engine URL that is not trusted.

### Select and import a native wallet profile

Use `--datadir` to select a native wallet profile for each command.
Import into a fresh directory, not over an existing wallet:

```bash
bitcaster-cli --datadir ./wallet-new daemon init --wallet-seed-hex-file ./wallet-seed.hex --nostr-secret-key-file ./nostr-secret-key.txt
bitcaster-cli --datadir ./wallet-new signer show
bitcaster-cli --datadir ./wallet-old signer show
```

The seed file contains 64 bytes as 128 lowercase hex characters.
The signer file contains 32 bytes as 64 lowercase hex characters.
Use bounded, owner-only regular files. Do not use symbolic links or command-line secrets.
Private-file commands require POSIX owner and permission checks.
Keep the old profile and its unfinished operations.
Selecting a directory does not move funds or replace another profile.
`daemon init` imports keys. It does not recover funds from the mint.

To recover deterministic proofs, stop the selected profile's daemon first:

```bash
bitcaster-cli --datadir ./wallet-new wallet recover-seed --recovery-phrase-file ./recovery-phrase.txt --recovery-id recovery-001 --mint https://mint.example --unit msat --acknowledge-seed-disclosure
```

For seed recovery, supply exactly one of `--recovery-phrase-file` or
`--wallet-seed-hex-file`. Keep either owner-only file private.
Add `--all-conditions` to restore market positions too. The command then
checks each market of the public catalogue at the mint. A market that fails
does not stop the command: the output lists it with its recovery ID and the
failed step, and `failed` counts such markets. The command then exits with a
nonzero status. Run the command again with the same recovery ID. `daemon init` with an imported seed prints this command.

Use the profile's configured mint and the same recovery ID for later invocations.
The acknowledgment permits disclosure of deterministic proof candidates to the mint.
Recovery can refuse active or unfinished wallet work. It is not an in-place replacement.
A completed scan does not guarantee that every lost token was recovered.

### Manage the Nostr signer and read its profile

The login signer is separate from the wallet seed and payment receive identity.
Use public status to get its current revision:

```bash
bitcaster-cli signer show
bitcaster-cli signer disconnect --expected-revision <revision>
bitcaster-cli signer connect --expected-revision <revision>
bitcaster-cli signer export --output-file ./new-nostr-backup.txt
bitcaster-cli signer profile
bitcaster-cli signer profile --oracle <hex-or-npub>
```

Do not put private keys or passwords in command arguments.
Export writes private `nsec` to a new owner-only file. It never overwrites a file.
Normal output contains public status, not the private key.
Stop the daemon before you connect or disconnect the signer. Use the revision from `signer show`.
Each profile keeps one signer and one wallet seed. Use a different `--datadir` for another account.

`signer show` works offline. Configure a relay before you read a profile.
Use `signer profile` without flags to read the connected signer's public profile.
The CLI reads the profile from the selected relays on each request.
There is no separate `signer refresh` command.
No profile found is a valid result. A profile name is not proof of identity.

Use `signer profile --oracle <hex-or-npub>` to read an oracle's public profile from the selected relays.
Specify the oracle public key as 64 hexadecimal characters or an `npub`.
This option is read-only. The CLI rejects edit flags with `--oracle`.

Use optional profile flags to edit public kind-0 metadata:

```bash
bitcaster-cli signer profile --name "Alice" --about "About Alice" --picture "https://example.com/alice.png"
bitcaster-cli signer profile --display-name "Alice A."
bitcaster-cli signer profile --about ""
```

Only supplied fields change. An empty string clears a field. `--name` sets the
canonical `name`, and `--display-name` sets `display_name`. Unrelated metadata,
including the other name field, stays unchanged. Profile edits do not require
the daemon to stop. All selected relay reads must complete before signing.
An unusable latest profile or an incomplete read refuses the edit.
Output distinguishes relay acceptance, rejection, and missing acknowledgement.
Missing acknowledgement does not prove that a relay rejected the event.
After acceptance, the client retains the signed public profile for later edits.
It reports local retention failure separately from publication. A successful
durable save protects the next edit from older relay replies, including after
reload. It cannot prevent concurrent changes from another client.
Profile-edit `--dry-run` validates the supplied fields without network access,
secret unlock, or publication.

`--dry-run` prints the intended signer action without changing the signer or exporting a key.

### Save mint and relay settings

```bash
bitcaster-cli mint list
bitcaster-cli mint add https://mint.example
bitcaster-cli mint select https://mint.example
bitcaster-cli mint remove https://other-mint.example
bitcaster-cli relay list
bitcaster-cli relay add wss://relay.example
bitcaster-cli relay remove wss://relay.example
```

Mint add also selects the mint. Add and select check support for the msat unit.
Removing the last saved mint is refused.
Saving a mint URL does not establish support for trading on that mint.
First-release trading uses the supported bitCaster mint.
These commands change saved settings, not stored funds or recovery destinations.
They restart a daemon started by the CLI when it is running.
Otherwise, restart the daemon yourself to apply the saved settings.
Use `--expected-revision` from the settings result to refuse a stale edit.
`--dry-run` validates and prints the edit without saving it or restarting the daemon.

An explicit relay list of `[]` is an offline opt-out from Nostr relay traffic.
It does not select fallback public relays. It does not disable mint or engine traffic.
Public profile refresh and relay receipt delivery need configured relays.

### Manage bookmarks, follows and notices

```bash
bitcaster-cli market liked
bitcaster-cli market like <condition-id>
bitcaster-cli market unlike <condition-id>
bitcaster-cli account follows
bitcaster-cli account follow <pubkey>
bitcaster-cli account unfollow <pubkey>
bitcaster-cli account settings
bitcaster-cli account settings set creationNotices off
bitcaster-cli account notices
```

These commands use the selected signer's account on the matching engine.
Use a condition ID for a bookmark. For a follow, the CLI accepts an npub or a 64-digit hex public key.
`account follow` and `account unfollow` publish the signed kind 3 contact list to the configured relays and the account's NIP-65 write relays.
When a relay confirms publication, the CLI returns `ok: true`, `result.pubkey` and `result.following`.
`result.following` is `true` for a follow and `false` for an unfollow.
If the engine cannot import the list, `result` also contains `engineSyncPending: true` and `code`.
Market creation notices use the last imported list until the import succeeds.
For example, `account-list-full` means the list exceeds the 5,000-account notice limit, and `account-contact-list-future` means the timestamp is more than 10 minutes ahead.
For a network failure the code is `contact-list-transport`. A refusal without a code gives `contact-list-import-refused`. Other import failures give `contact-list-import-failed`.
Contact list errors use `contact-list-no-answer`, `contact-list-too-large`, `contact-list-invalid`, `contact-list-missing`, `contact-list-stale` or `contact-list-unconfirmed`.
`liked` keeps the complete saved ID list even when market metadata is unavailable.
Use `account settings set <name> <state>` with `on` or `off`.
For changes, `--dry-run` prints the intended action without editing or making network requests.
See the [account API](#account-api) for setting names and notice limits.
Bookmarks and preferences are not a backup of wallet proofs or unfinished payments.

### Read holdings and portfolio estimates

Use the configured native wallet to read local holdings and optional value estimates:

```bash
bitcaster-cli wallet positions
bitcaster-cli wallet portfolio --timeframe 1W --page-size 100
bitcaster-cli wallet assets --cursor <nextCursor> --page-size 100
```

`wallet positions` reads the wallet's conditional-token holdings.
Asset monitoring is off by default. When it is off or you use `--offline`, the daemon skips the engine query.
Each row then has `market: null`. A failed lookup also gives `market: null`.
With monitoring on, the query sends held condition IDs to the engine.
`market.closed` shows whether trading has stopped. `market.result` gives the position status.
`market.claimableAmountMsat` gives the claimable amount in whole msat.

`wallet portfolio` returns `localHoldings` and a separate `monitoring` result.
Monitoring can be `available`, `disabled`, or `unavailable`.
Disabled or unavailable monitoring does not mean that your local balance is zero.
Available estimates do not authorize spending or guarantee sale proceeds.

The portfolio response contains the first asset page.
Pass its `nextCursor` to `wallet assets` for later pages.
Keep the cursor unchanged. Stop when `nextCursor` is `null`.
Fields ending in `Sats` use sats. Fields ending in `Msat` use msat.
Convert units before combining amounts. 1,000 msat is 1 sat.

### Final expiry warnings

A conditional keyset can have a NUT-02 `final_expiry`. After that time, the
mint does not have to honor the proofs of the keyset. The wallet holds a
keyset when it has an unspent proof of it, also a proof that an open order or
a pending refund locks. When a held keyset reaches its `final_expiry` in less
than 7 days, or is past it, these results contain a `warnings` array:
`health`, `daemon status`, `wallet balance`, `wallet positions`,
`wallet portfolio`, and `order submit`.

```json
{
  "ok": true,
  "result": {},
  "warnings": [
    {
      "code": "conditional-keyset-final-expiry-soon",
      "conditionId": "<condition-id>",
      "keysetId": "<keyset-id>",
      "finalExpiryAt": "2026-11-30T00:00:00.000Z"
    }
  ]
}
```

`code` is stable. `finalExpiryAt` is an ISO 8601 UTC time. A warning holds no
amount and no proof secret. The CLI also writes one line to standard error for
each warning. A result without a warning has no `warnings` field. A result
shows at most 32 warnings, the earliest first.

The CLI uses only the wallet data for these warnings. It sends no mint or
engine request. An order on a condition records the `final_expiry` of each
keyset of that condition. An operation that uses only one keyset, for example
a token receive or an order refund, also records it. The CLI also warns you
about keysets from a complete-set split. Sell or claim the position
before `finalExpiryAt`.

### Read Wallet Activity

Read retained display history for the selected wallet:

```bash
bitcaster-cli wallet activity --page-size 25
bitcaster-cli wallet activity --cursor <nextCursor> --page-size 25
```

This local read works offline. It does not contact the mint, engine, or relays.
The default page size is 25. The maximum is 50.
Pass `nextCursor` unchanged. Stop when it is `null`.
The cursor belongs to this wallet and profile. Another profile cannot use it.
Pages follow insertion order, newest first. The first page fixes page membership.
Start again without a cursor to include later entries.
An existing entry's status can change during paging.

The JSON response has this shape:

```json
{
  "ok": true,
  "result": {
    "items": [
      {
        "id": "example-deposit-id",
        "walletId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "type": "deposit",
        "amountSubunits": 1234,
        "baseAsset": "sat",
        "date": "2026-10-06T00:00:00.000Z",
        "status": "completed",
        "txId": null,
        "lightningInvoice": null
      }
    ],
    "nextCursor": null,
    "hasMore": false
  }
}
```

`amountSubunits` is an integer in msats, including when `baseAsset` is `sat`.
The example amount is 1.234 sats. `id` is a stable display identity.
Types include `deposit`, `withdrawal`, `Buy`, `Sell`, and `payout_claimed`.
Statuses are `pending`, `completed`, and `Failed`; casing is significant.
`txId` and `lightningInvoice` are `null` when unavailable.
Applicable optional fields include `marketId`, `marketTitle`, `positionId`,
`failureReason`, and `tradeDetails`. Do not infer missing values.
Confirmed trade details include `orderId` when known, `fillId`, `outcomeId`,
`tokenSide`, `faceAmountSubunits`, and `divisibility`.

Completed deposits and Claims use verified credited amounts.
A completed Lightning withdrawal shows its paid principal, excluding fees.
An outgoing Cashu token stays pending until all its proofs are spent or a
reclaim completes.
If you reclaim the whole token, its withdrawal becomes `Failed` with zero
principal and the reason `Cancelled; funds reclaimed`.
After a partial reclaim, the completed amount is only the principal the
recipient spent. Reclaim fees do not increase that amount. Reclaiming your own
funds does not create a deposit entry. Bot funding and Score transfers are
excluded from these withdrawal rows.
Activity records each credited Score purchase as a separate `score_purchase` entry with status `completed`.
Recovery reuses the same source identity. A retry does not add another entry.

`Claim payout recovered` reports only newly credited payout proofs.
Its `claimRecovery` object contains `kind: "retained-claim-payout"`,
`originalOperationId`, `originalStatus: "Failed"`, and
`originalFailureCode: 13015`. The completed status describes recovery.
The original Claim remains failed. Already retained or spent proofs do not
create another credit entry. The verified historical payout can therefore be
larger than the recovered-credit amount.
When a source has no payment timestamp, `date` is the first local observation
of its completion. It is not proof of the time the mint processed it.

A custom GUI or TUI can call `wallet activity --page-size 25`, render
`result.items` keyed by `id`, and pass `nextCursor` when the user requests more.
Refresh from the first page to show new activity.
Use `--wallet-id <wallet-id>` to require the selected wallet explicitly.
The native feed has no 500-row browser-cache limit.
Activity does not authorize spending or provide a complete lifetime audit.
Use wallet balance and operation commands to check funds and recovery status.

### Sync encrypted Activity with relays

```bash
bitcaster-cli wallet activity-sync
bitcaster-cli wallet activity-sync --limit 50 --publish
```

The default command imports Activity for the selected wallet.
It uses the enabled Nostr signer and configured relays.
Use `--wallet-id <wallet-id>` to require that wallet explicitly.
The local `wallet activity` command does not contact relays.

Publication requires `--publish`. The command merges a local window with the
observed remote snapshots. `--limit` selects 1–500 local rows; the default is 100. Local retained history is not truncated. Each remote envelope has at most
500 rows. The command supports at most 16 configured relays.

Publication preserves observed other-wallet and legacy rows, or refuses the
snapshot. Unknown fields, incomplete relay reads, a changed remote event, a
remote timestamp that is not older, or an oversized merged snapshot can prevent
publication. The encrypted event contains at most 65,535 bytes of plaintext.
The command does not discard other-wallet rows to fit that limit.

Read `importedRows`, `queryComplete`, and `window` separately from `publication`.
An import can succeed when publication is refused or fails.
`window.localTruncated` describes the selected window, not deleted local data.
`publication.status` is `not-requested`, `refused`, `acknowledged`, `partial`,
or `failed`. `publication.reason` explains a refusal.
`publication.acknowledgedRelayCount` counts relay acknowledgements.
An acknowledgement does not prove durable storage or complete history.

Another client can replace the event between the final read and publication,
or afterward. `publication.remainingReadPublishRace` reports this limitation
when publication is attempted. `completeHistory` is always false.
This encrypted display history does not back up spending proofs or authorize
funds recovery.

### Watch live market and wallet values

Start the configured daemon, then run one of these commands:

```bash
bitcaster-cli market watch <condition-id> <another-condition-id>
bitcaster-cli market watch --liked
bitcaster-cli wallet watch
```

`market watch` accepts up to 200 distinct condition IDs, not outcome-route IDs.
It returns `market.snapshot` events with the market and its outcome order books.
`--liked` reads the account bookmarks from the engine when the watch starts.
It does not change the watched set after a bookmark edit. Restart the watch to apply edits.
Do not combine `--liked` with explicit IDs. If the account has more than 200 bookmarks,
the watch takes the newest 200. `market.liked.selection` includes `bookmarkCount` and a `warning` in this case.
An empty saved set reports `market.liked.selection` with `state: "empty"` and ends.
An observed open-to-closed transition reports `market.closed`.
This is an observed transition, not a complete closure log or proof of redemption.
Market watching needs a connected signer. Local wallet watching remains available
with a disconnected signer when asset monitoring is disabled.
`wallet watch` returns `wallet.snapshot` events for the selected wallet.
Each wallet snapshot keeps local holdings separate from optional portfolio estimates.
When monitoring is disabled, the wallet watch sends no portfolio or price-subscription requests.
When monitoring is unavailable, it still reports local holding changes.
Valuation subscriptions have a 200-condition limit. An overflow makes estimates
unavailable; it does not remove holdings or report a partial portfolio as current.

Each output line is one JSON object. Events have `type: "event"`, an `event`
name, and `data`. Some events also include an opaque `sourceRevision`.
Connection events use `market.connection` or `wallet.connection` and report
`connected` or `reconnecting`. They describe the connection, not settlement completion.
Use a new snapshot after a reconnect. Do not continue to treat an old price as current.
Updates can be combined into one snapshot. The stream is not a complete trade log.

Press Ctrl+C to stop watching. This does not cancel orders or wallet operations.
A `type: "error"` line ends the command with exit code 1.
A `type: "complete"` line marks the end of a stream, not a completed payment.
Watch output excludes proof secrets, but it can contain private wallet metadata.
Protect saved output as you protect other wallet records.

### Deposit bitcoin on-chain

Set `--bitcoin-network` to the network of the mint. The daemon rejects an
address for a different network. Use the same setting for all commands.

```bash
bitcaster wallet onchain deposit --amount <sat>
bitcaster wallet onchain show <quoteRecordId>
```

`deposit` checks the amount in whole sats against the mint limits.
It returns an `address` and does not send bitcoin.
Save `quoteRecordId` and `quoteId`. Send bitcoin to the address before `expiryUnixSeconds`, if set.
See [on-chain payments](/technical/reference/payments/#on-chain-payments) for confirmation and credit.

Keep the daemon running to check the quote.
`show` reads the local record by `quoteRecordId`.
Then it asks the configured mint for the quote one time, with a limit of 5 seconds.
If the mint reports detected outputs, `show` adds `payments`.
Each entry has `outpoint`, `amountMsat`, `confirmations` (0 = not confirmed yet) and `eligible`.
`payments` is for display only.
It is absent when the read fails or the mint reports no payments.
Without `--json`, `show` also writes one line for each payment to stderr.
`amountPaid` and `amountIssued` are in msat. A `status` of `issued` means that
the mint issued ecash for the full recorded payment.
`pending` means that the deposit is incomplete. An unpaid quote can show
`unpaid` or `expired`. If the mint does not recognize the quote, the status is `unknown`.

To check the mint and request any remaining ecash, use the mint's `quoteId`.

```bash
bitcaster wallet onchain recover --quote <quoteId> [--counter-start <n>]
```

If the local record is missing, the daemon searches up to 1,000 NUT-20 quote
keys from the same wallet seed. `--counter-start` sets the first counter (default `0`).
If counters 0 to 999 give no match, try `--counter-start 1000`.

### Withdraw bitcoin on-chain

```bash
bitcaster wallet onchain withdraw --address <address or BIP21> --amount <sat> [--fee <index>]
bitcaster wallet pay status <operationId>
```

Use a Bitcoin address or a BIP21 `bitcoin:` URI. The daemon rejects an address that does not match `--bitcoin-network`.
Specify a positive amount in whole sats. If the URI includes an amount, the two amounts must match.

If the mint offers only one fee option, the CLI selects it automatically.
If the mint offers more than one option, you must specify `--fee`.
If you omit `--fee` in this case, the CLI writes `result.feeOptions` to `stdout` and stops before payment.
Run `withdraw` again with one of the listed `feeIndex` values for `--fee`.
Before payment, the CLI writes `feeOptions`, `feeIndex`, `feeReserveMsat`, `totalWalletDebitMsat`, and `operationId` to `stderr`.

Save `operationId`. Use `wallet pay status` to read the local record.
While `state` is `pending`, the wallet keeps the ecash in reserve. Do not repeat the withdrawal.
After a restart, the daemon checks the same melt quote automatically.
After broadcast, the status can include `outpoint`. It gives the transaction ID and the output index (`txid:vout`).
Only `paid` confirms payment. `unpaid` means that the payment did not occur. The wallet released the unspent inputs and removed any spent inputs.

### Receive payment requests

Use `wallet request create` to save an amountless msat request for the configured mint.
Share the returned `encoded` value. The receive identity belongs to the wallet seed,
not the login signer. Request commands remain available with a disconnected signer.
Keep configured relays and the daemon available for relay delivery.
Read `wallet request status <request-id>` or `wallet request watch <request-id>`.
Only `credited` confirms wallet credit. `pending` does not. `failed` is final.
Use `wallet request recover <request-id>` for the same incomplete receipt.
Stopping the watch does not cancel the request or receiver.
See [Deposits, withdrawals, and mint fees](/technical/reference/payments/) for the receive workflow.
To pay a request, use [`wallet request pay`](/technical/reference/payments/#pay-a-cashu-request).

### Order estimates without a wallet

Use the public market ID from the catalogue in these commands:

```bash
bitcaster-cli order capacity --market <market-id> --side Buy
bitcaster-cli order preview --market <market-id> --side Buy --amount-msat 1000
```

`--amount-msat` is the order's face value, not a payment budget.
Add `--token-side Complement` for the selected outcome's No position.
Use `--side Sell` for a sale estimate.
Add `--price` for an explicit limit in the market's price units.
Without `--price`, the server supplies the Auto limit.
The CLI captures that limit before it requests the exact order estimate.
It does not widen the limit if the order book changes.

Preview output contains `request` and `preview`.
The CLI writes any [order size hint](/technical/reference/orders/#order-rules)
to standard error. The JSON on standard output stays the same.
The request uses the public field `faceAmountSubunits`, measured in msat.
If Auto has no available limit, `preview` is `null`.
The `capacity` field preserves the server's availability response.
Capacity output is the public capacity response.
These estimates do not reserve liquidity or include wallet preparation fees.
They do not prove that the wallet has enough funds or shares.

### Approve fees and submit an order

The public book estimate does not inspect your wallet. Use `order fee-preview`
to include wallet preparation and optional proof-consolidation fees.
This command needs a configured native wallet. It does not spend funds.

```bash
bitcaster-cli order fee-preview --market <market-id> --outcome <outcome-id> --side Buy --price 420 --amount-msat 1000 > fees.json
```

Check that `ok` is `true`. Inspect `result.request` and `result.feeFacts`.
The request retains the accepted trade-value bound separately from fees.
Buy uses `maxQuotePaymentSubunits`; Sell uses `minQuotePaymentSubunits`.
The opposite bound is `null`. Amounts use msat.
To set an explicit bound, use `--max-quote-payment-msat` for Buy or
`--min-quote-payment-msat` for Sell in both fee preview and submission.
Use a non-negative safe integer. Do not pass the opposite side's flag.
Each fee names its asset. Do not add fees in different assets as if they were
all regular cash. Save the successful JSON output unchanged.
To approve that request and those fees, pass the file with the same order:

```bash
bitcaster-cli order submit --market <market-id> --outcome <outcome-id> --side Buy --price 420 --amount-msat 1000 --fee-consent-file fees.json
```

The price and amount are examples, not recommended trading values.
The wallet refuses a changed request or fee plan. It does not approve higher
fees for you. If refused, inspect a new preview before approving it.
An explicit `--price` remains your limit. Without it, Auto resolves a limit
for the preview. A later change can require a new approval.
The preview is not a liquidity reservation. Submission can still be refused.
The per-fill price limit does not protect the quoted total by itself.
The accepted total bound permits an equal or better total. A worse total refuses
the complete FOK order. Fees remain separate from this bound.

If the wallet cannot pay a Buy, fee preview and submission return
`code: "insufficient-funds"`. The wallet reserves nothing and sends no order.
`result.requiredMsat` is the amount that the order needs, including fees.
`result.availableMsat` is the amount that the wallet can use for it.

Add `--comment` and `--market-url` together to attach a signed trade comment.
Use the exact web market URL, without a query or fragment.
The comment is attached to the order. It is not a separate comment publication.
`--dry-run` prints the request without contacting the daemon or spending funds.
It does not prove that the order can execute or that the wallet can prepare it.

If submission reports an uncertain result, retain the returned identifiers.
Check status or recovery before starting another order.
A failed order does not imply that earlier wallet preparation was undone.

### Fund a market

Read the confirmed funding total without a wallet:

```bash
bitcaster-cli market funding <condition-id>
```

`ammBotBudgetSubunits` is the confirmed funding amount in msat.
It is not the bot's remaining cash or the size of an executable trade.
`fundingRevision` is an opaque string or `null`. Do not parse it as a number.
This response does not confirm that new orders from the bot are available.

Use the configured native wallet to preview and make a funding payment:

```bash
bitcaster-cli market funding-quote <condition-id> --amount-msat 8000
bitcaster-cli market fund begin <condition-id> --amount-msat 8000 --max-wallet-debit-msat 8002
```

These amounts are examples in msat: 8,000 msat is 8 sats.
The quote does not reserve funds or send a payment.
`grossFundingMsat` is the amount sent before the recipient's receive fee.
`totalWalletDebitMsat` includes the wallet's preparation fee.
`netFundingMsat` subtracts the estimated recipient receive fee from gross funding.
Choose the maximum wallet debit after checking the quote.
The wallet checks that limit again before it prepares a new payment.
Each `begin` command requests a new payment. Funding is a subsidy, not a deposit
that gives you a right to withdraw the bot's funds.

Check `result.delivery.state`, not only `ok`.
`pending` and `received` do not confirm a funding credit. `credited` does.
If the state is `rejected`, run `wallet reclaim <transfer-id>` with the rejected payment's ID.
`reclaim-quote` shows the amount to return after the mint fee.
Repeat the command with `--fee-msat <fee>` to approve that exact fee.

If the result is pending or uncertain, resume the same transfer:

```bash
bitcaster-cli market fund resume <condition-id> <transfer-id>
```

Use the returned transfer ID or the attempt ID from an uncertain result.
An uncertain result also includes `resumeCommand`.
Do not start another payment to retry the first payment.
`market funding-head <condition-id>` returns the current local transfer in
`result.head`, or `null` when the wallet has no funding transfer for that market.
This local record is not the public funding total.

### Cash out a share of the bot's fees

List your [share of the bot's fees](/technical/reference/market-funding/#share-of-the-bots-fees)
in each market that you funded, and cash one out:

```bash
bitcaster-cli market funder-share list
bitcaster-cli market funder-share cash-out <condition-id>
```

`result.shares` has the `state` and `amountMsat` of each share. Only a `payable`
share can be cashed out. `result.unfinished` lists the payments that this wallet
started and did not finish. If the engine gives no answer, `ok` is `false` and
`result.unfinished` is still there.

Check `result.state` of the cash-out, not only `ok`:

- `paid`: the wallet has the ecash.
- `pending`: the result is not certain. Run the same command again. It continues
  the same payment. Also do this after an error.
- `not-payable`: the share is not payable. No payment is open.
- `paid-elsewhere`: the engine paid the share to another wallet of this account.

### Wait for an order result

```bash
bitcaster-cli order wait <market-id> <order-id> --timeout-ms 30000
```

The default wait is 30 seconds. The maximum is five minutes.
The result includes the latest engine and local order states.
`wait.status: "terminal"` means that the engine order has ended and has no
active settlement group. Check the engine status to distinguish a fill from
a refusal or failure. This result does not confirm wallet recovery.
`wait.status: "timed_out"` returns a nonzero exit code.
A timeout stops observation. It does not cancel the order or undo preparation.
Use the same order ID to check again.
For a `failed` order, `bitcaster-cli order settlement-failure <market-id> <order-id>`
returns the reason when an output was already used, or `null`.
`bitcaster-cli score history` returns the recent Participation Score changes.

### Claim a resolved position

Use the configured native wallet to redeem one selected position after resolution:

```bash
bitcaster-cli wallet claim <condition-id> Alpha
bitcaster-cli wallet operations --kind ctf-redeem
```

Use the exact `outcomeCollection` from the stored position.
`Alpha` is an example label. Preserve the label's exact case.
Quote a collection that contains `|`, such as `'Beta|Gamma'`.
The command selects only that condition and outcome collection.
It does not redeem sibling positions or retire the whole condition.

Check each entry in `result.legs`, not only `ok`.
Each entry contains `operationId`, `keysetId`, `state`, and `payoutAmountSubunits`.
The states are `completed`, `losing`, and `pending`.
For a completed leg, `payoutAmountSubunits` is the net regular-cash payout in msat.
Mint fees reduce the payout. A fee can make a claim uneconomic and cause refusal.
The position's face value is not a guaranteed payout.
A `losing` result retains the holding and its proof history.
This claim command does not remove a losing holding.

The command reads the result from the mint, or else from the oracle attestation
on the configured Nostr relays. It does not need the engine.
When no result is readable yet, the command refuses with the code
`position-claim-result-unavailable` and saves nothing.
Run it again after the oracle publishes the result.

For a pending result or a lost response, repeat the same claim command.
You can also use `bitcaster-cli wallet recover` to resume prepared claims.
Recovery uses the stored operation instead of preparing a second redemption.
Use the returned operation IDs to check `wallet operations --kind ctf-redeem`.
This status output excludes proof bodies, secrets, and attestation witnesses.

### Remove a verified losing holding

First use `wallet claim` for the exact condition and outcome collection.
Remove needs the stored, verified losing mint result for each selected proof.
A text error, an uncertain result, or an uneconomic claim does not permit removal.
Use the exact collection and label case described above.

Create a private preview file, then inspect the complete JSON output:

```bash
preview_file=$(mktemp)
bitcaster-cli wallet remove-preview <condition-id> Alpha > "$preview_file"
```

Check that `ok` is `true`. Inspect `result.conditionId`, `result.outcomeCollection`,
`result.mintUrl`, and `result.targets`. Keep the complete output unchanged,
including the outer `ok` and `result` fields. The file contains no proof secrets,
but it contains private wallet metadata. Keep it private.
`--preview-file` requires a bounded regular file with no group or other access.
It refuses symbolic links. This file check is not supported on Windows.

To acknowledge the loss and retire only this exact batch:

```bash
bitcaster-cli wallet remove --preview-file "$preview_file" --acknowledge-loss
```

The preview binds the wallet profile, mint, position, and exact proofs.
A batch contains at most 256 proofs. Byte limits can make it smaller.
The wallet refuses pending or reserved proofs and changed or uncertain targets.
It refuses the complete batch before changing any target.
It does not select replacement proofs from a changed holding.

Check `result.state`, `result.retiredProofCount`, and `result.moreProofsRemain`.
`state: "completed"` confirms removal of the acknowledged batch.
Other proofs remain visible. If `moreProofsRemain` is `true`, create a fresh
preview and acknowledge it separately for each later batch.
Removal excludes retired proofs from active positions and proof selection.
The wallet keeps raw proof bodies and operation history locally.
Reimport does not restore a retired proof to active use.
Removal does not require a backup or a network request.
Monitoring is optional and asynchronous. Privacy mode sends no monitoring request.
Both commands accept `--dry-run` to print their daemon request without execution.
For `remove`, this option still validates the preview file.

## Public contracts

`GET /api/v1/market-tags` counts tags on listed open markets by default.
Use `bitcaster-cli market tags` with optional `--prefix` and `--state <Open|All>`.
Use `--state All` to include listed closed markets.
The server returns `400` for an invalid prefix or limit and `429` for too many requests.
It returns `503` if the catalogue is unavailable and `504` if the request times out.

`GET /api/v1/markets/{conditionId}/comments` returns each comment with a
required `trade` field. The field is `null` when the exact confirmed fill
coordinate is unavailable. Otherwise, it contains `fillId`, `outcomeId`,
`executedAt`, `price`, and `priceDenominator`. The coordinate uses the
primitive outcome price and time from public trade history. The comment's
signed `createdAt` stays separate.

When known, `trade.authorTrade` describes the comment author's order intent.
It contains `side` (`Buy` or `Sell`), `outcomeId` (the selected outcome), and
`tokenSide` (`Outcome` or `Complement`). Use these fields for the trade sentence.
They do not replace the primitive price coordinate in `trade.outcomeId` and
`trade.price`. The two participants in one fill can have different order intents.
An absent or `null` `authorTrade` means that the intent is unknown. Do not infer
a buy action or selected token from the price coordinate.

`trade.faceAmountSubunits` gives the size of that linked confirmed fill.
It is not the complete order size or the user's payment. A `null` value means
that the size is unknown. The endpoint retains up to 500 comments.
It is not a complete comment archive.
`tradeValueSubunits` gives the trade value of the order of the comment, in msat.
`sort=top` returns Top comments, ranked by that value. A comment that an
operator hid leaves every read. See
[Market chat and comments](/technical/reference/market-chat/) for these
fields and for the chat operations.
An oracle resolution explanation is separate from paid trade comments.
It does not supply a confirmed fill coordinate. See
[reporting results](/technical/reference/resolution/).

### Account API

Sign every request under `/api/v1/account/` with [NIP-98](/technical/protocol/authentication/).
The VAPID public key request needs no signature.

| Public request | Response |
| --- | --- |
| `GET /api/v1/web-push/vapid-public-key` | `publicKey`, the uncompressed P-256 key in unpadded base64url. |

#### Bookmarks, follows and settings

Use 1 to 128 hexadecimal digits for each bookmark `conditionId`, including backfill entries.
An invalid path value or body returns `400` (`account-invalid-request`). Nothing changes.
A bookmark `PUT` for an unregistered market can return `404` (`account-market-not-found`), including for automatic bookmarks.
Bookmark and follow changes are idempotent. Send an empty body for bookmark `PUT` and `DELETE` requests.

| Signed request | Effect |
| --- | --- |
| `GET /api/v1/account/bookmarks` | Returns up to 1,000 `conditionIds`, newest first. |
| `PUT /api/v1/account/bookmarks/{conditionId}` | Adds a registered market. An unknown market gives `404`. |
| `DELETE /api/v1/account/bookmarks/{conditionId}` | Removes the bookmark. |
| `PUT /api/v1/account/bookmarks/{conditionId}/automatic` | Send after each accepted order. Adds the market only if `autoBookmark` is on. |
| `POST /api/v1/account/bookmark-backfill` | Send 1 to 1,000 held market IDs in `conditionIds`, newest position first. |
| `GET /api/v1/account/follows`                           | Returns up to 5,000 `pubkeys`, plus `createdAt` and `eventId`. Both fields are null before the first import.                                                                              |
| `PUT /api/v1/account/follows`                           | Set `contactList` to the authenticated signer’s signed kind 3 event. The limit is 512 KiB and 10 minutes ahead. Only a newer event replaces the list. The lowest ID wins a timestamp tie. |
| `GET /api/v1/account/settings` | Returns `autoBookmark`, `resolutionNotices` and `creationNotices`. |
| `PUT /api/v1/account/settings/{setting}` | Use one of those names. Send `{"enabled":true}` or `{"enabled":false}`. |

The backfill adds registered markets up to the bookmark limit. It skips existing and removed bookmarks.
It changes nothing if it already ran for this account or if `autoBookmark` is off.
Each follow import counts as one change and returns `200` with the current list. Other changes return `204` on success.
If the contact list timestamp is more than 10 minutes ahead, the server returns `400` (`account-contact-list-future`).
The server returns `409` (`account-list-full`) above the bookmark limit or above 5,000 distinct valid `p` keys excluding the signer.

#### Push registrations and recent notices

Use the VAPID public key as the subscription's `applicationServerKey`.
If the key changes, subscribe again. Register the new subscription with the old ID in `replacesRegistrationId`.

| Signed request | Effect |
| --- | --- |
| `POST /api/v1/account/push-registrations` | Send `endpoint`, `p256dh` and `auth` from the browser subscription. Returns `registrationId` (UUID), `pushServiceHost` and `registeredAt`. |
| `GET /api/v1/account/push-registrations` | Returns active `registrations` with those three response fields, oldest first. |
| `DELETE /api/v1/account/push-registrations/{registrationId}` | Ends only the matching active registration. An inactive ID changes nothing. |
| `DELETE /api/v1/account/push-registrations` | Ends all registrations of this account older than the signed `created_at`. |
| `GET /api/v1/account/notices` | Returns up to 100 `notices` from the last 30 days, newest first, without paging. Set `numeric` to `exclude` (default), `include` or `only`. Notices of numeric markets have the kind `ended` or `successor` and carry `feed` and `slot`. `ended` also carries `reason`: `knock-out`, `end-date`, `outage` or null. |

Use the canonical HTTPS URL of a supported push service on port 443 without user information.
Encode the uncompressed P-256 key (`p256dh`) and the 16-byte secret (`auth`) in unpadded base64url.
The same endpoint and keys for the same account return the active registration.
Registering the endpoint for another account ends its previous registration.
An account can have 10 active registrations. The next registration ends the oldest.
A push service response of `404` or `410` ends the registration for that endpoint.

Read notices at startup and when the app becomes visible. The engine uses the current bookmarks,
follows and notice settings. Each notice has `noticeId`, `kind`, `conditionId` and `occurredAt`.
`creatorPubkey` identifies the creator for `created` and is null for `resolved`.
Use `noticeId` (`{conditionId}-resolved` or `{conditionId}-created`) to identify duplicates across
this read and [Web Push](/technical/reference/web-app/#bookmarks-follows-and-web-push).
A Web Push payload uses `noticeId`, `kind` and a `conditionId` of 64 lowercase hexadecimal digits.
Web Push always includes `title` and either `outcome` for `resolved` or `creatorName` for `created`.

#### Conflicts and request limits

For a setting or registration change, use a NIP-98 `created_at` later than the last change to the same target.
The timestamp has one-second precision. A stale change returns `409` (`account-stale-change`).
The default limits per account are 60 reads per minute, 30 bookmark, follow and setting changes
combined per minute and 10 registration changes per hour. Each caller address also has a limit of
120 changes and 60 public reads per minute. Refused attempts count. On `429`, wait for `Retry-After`.
The notices and VAPID key endpoints can return `503` when unavailable.

### Public Nostr profiles

The three profile operations below need no authentication. Treat profile data as untrusted.
For 429 or 503, wait for `Retry-After` before you retry.

- `GET /api/v1/nostr-profiles?pubkeys=…` (`getNostrProfiles`) takes 1 to 50 comma-separated keys.
  Use 64 lowercase hex characters per key. The `profiles` array keeps request order.
  Each entry has `pubkey`, `name` and `picture`. Clean the name before display.
  Show a neutral placeholder during the read. Use a short npub and a default icon for null fields.
- `GET /api/v1/nostr-profiles/{pubkey}/picture?v=…` (`getNostrProfilePicture`) returns WebP up to 256 × 256 px.
  Use the returned `picture` URL unchanged as an image. Show the default icon if the image fails to load.
- `POST /api/v1/nostr-profiles` (`pushNostrProfile`) can shorten the 30-minute update delay.
  After relay acceptance, send the signed kind-0 event in NIP-01 JSON (at most 128 KiB).
  Each valid event gets 204. Only a newer event replaces the current one.

### Profile picture upload

Send one PNG, JPEG or WebP image (up to 5 MiB) to `POST /api/v1/nostr-media` (`uploadNostrMedia`).
The server checks the file signature and selects the Blossom server.
Sign both events with the same account key.

- Use NIP-98 with the SHA-256 of the exact bytes in the `payload` tag.
- Set `X-Blossom-Authorization` to `Nostr`, a space and the base64url-encoded signed BUD-02 event JSON.
  Use kind 24242, `t=upload`, the lowercase SHA-256 hex in `x` and a future `expiration` at most one hour ahead (Unix seconds).

On 200, check `url` (HTTPS without credentials, query or fragment), `sha256`, `size` (bytes), `type` and `uploaded` (Unix seconds).
The path is `/<sha256>` or `/<sha256>.<ext>`. The extension must match the image type (`png`, `jpg`, `jpeg` or `webp`).
Publish the URL as the kind-0 `picture`, then push the event as above.
The server returns `400` (`invalid-nostr-media`) for invalid media and `401` for failed login.
It returns `403` (`nostr-media-unauthorized`) for invalid upload authorization and `413` for excess size.
Each account can send 10 uploads per hour. Caller address and service limits also apply.
On `429` (`nostr-media-rate-limited`), wait for `Retry-After`.
The server returns `502` (`nostr-media-upstream-failed`) if the upload fails or the descriptor is invalid.

### Market subscriptions

Invoke `JoinMarket` on the public market hub with an exact registered market ID
from the API. Authentication is not required. Each connection can hold up to
200 market subscriptions. This limit is separate from the portfolio subscription
limit. The connection also has a budget of 200 `JoinMarket` attempts per
ten-second window. Duplicate, invalid, and unknown market IDs consume this budget.

A successful duplicate join sends a current snapshot without adding another
subscription. A refused join does not confirm a subscription. Do not use an
immediate retry loop. Use `LeaveMarket` to release subscriptions that are no
longer needed. After reconnecting, send `JoinMarket` for the IDs still needed.

### Refresh comments and price history

`GET /api/v1/markets/{conditionId}/price-history` returns the latest applied
history at once. It does not accept a source position and does not wait for
newer trades. The server sends `ConfirmedTradeRecorded` after the history
includes the trade. That wait has a time limit. When the limit passes, the
server sends the notification anyway. Read the history again after each
notification and after a reconnect.

The comments endpoint accepts `minimumEventOrder` and `refresh=true`.
Pass an event position unchanged in `minimumEventOrder`.
Use `refresh=true` after a reconnect. The server captures the current source
position once. It waits for that position before returning the snapshot.
It does not wait for all future events.

Both responses include `snapshotEventOrder`. It is the applied source position
proven for that snapshot. The field is nullable. A `null` comment snapshot
supplies no position for a later `minimumEventOrder` request. Use
`refresh=true` instead.
Treat event positions as opaque values. Do not parse or compare them on the client.
A comment read returns `503` if it cannot prove the required position within
its deadline. A price-history read returns `503` only when the history is not
available. This occurs while the server builds or restarts the history, or
after a server fault.
Keep the previous display and show that its refresh is unavailable.
Do not treat this response as an empty list or zero prices.

Price history also includes `asOf`, the server's evaluation time.
Use that time for the selected history window. Replace the complete selected
timeframe after a refresh. Do not merge old samples into the new response.
An outcome without a confirmed price remains unpriced.
For a selected date, use the last retained confirmed price at or before that date.
Do not create a price before the first confirmed trade.
A missing sample for another outcome does not create a new price or remove an
existing categorical price step.

The SignalR message `MarketCommentsChanged { conditionId, eventOrder }`
means that the public comment source changed. `ConfirmedTradeRecorded`
also supplies a source position in `latestConfirmedTrade.eventOrder`.
`MarketCommentsChanged` does not guarantee that the comment snapshot is ready.
Use either position in the next bounded comment read.
`ConfirmedTradeRecorded` usually arrives after the price history includes the
trade. If the server's wait reaches its time limit, the notification can arrive
first. The history can then omit the trade until a later read.
Delivery is best effort. Refresh after a reconnect even
when the last trade price did not change.

Start initial and ordinary event-triggered reads immediately. If a read fails,
keep any comment source minimum and retry with capped backoff and jitter until a
current snapshot is applied. Do not wait for another event. Keep the displayed
snapshot during repair. Stop retries when the route changes or the read succeeds.
These retries do not poll a healthy display.

An accepted single-order submission response does not wait for display notifications. Notifications
can arrive before or after the HTTP response. Use the order status and confirmed
settlement state to track progress. A display update does not prove settlement.
If the response is lost, check the original order before submitting another order.

Both hubs can send `ResyncRequired` when display updates need repair. On the
market hub, `{ token, conditionId }` refreshes the subscribed condition.
A `null` condition means all currently subscribed conditions. On the authenticated
order hub, `{ token }` refreshes the current user's pending order status.
After a market funding credit, the order hub also sends `ResyncRequired` to
the delivery owner so the client reads the pending delivery status.
The token is 32 lowercase hexadecimal characters. Treat it as an opaque refresh
identifier, not an event position. A condition ID is 64 lowercase hexadecimal
characters. Reject malformed controls.

Keep the existing display while refreshing. Refresh the current order books,
price history, comments, and affected Portfolio values from their normal APIs.
Use `refresh=true` for comments when no source position is available.
Price history needs no option.
Complete repair only after the required reads succeed and apply to the current
route or wallet. Retry failed repair with bounded backoff and jitter, even when
no later message arrives. Coalesce duplicate requests and retain one follow-up
when another control arrives during repair. Cancel old route or wallet work.
Do not poll after successful repair. Keep the reconnect refresh path.
These controls carry no balance, spending authority, or custody state.

`GET /api/v1/markets/{conditionId}/registration` returns public registration
facts for one condition. Use it to check a market-creation result when the
create response may have been lost. A `404` means no registration exists;
other errors must not be treated as absence. See
[Market Catalogue API](/technical/protocol/market-catalogue/) for the fields
and client checks.

For outcome identity and optional outcome display metadata in market creation
and catalogue responses, see [Market Catalogue API](/technical/protocol/market-catalogue/).

See [Public FOK preview](/technical/architecture/trading-model/#public-fok-preview)
for read-only trade estimates, executable capacity, and separate fee calculation.

The first-release server accepts only public FOK orders. The GUI and CLI submit
FOK orders. Each public attempt uses one one-shot capability. Numeric FOK orders use an oracle reading. Other FOK orders use the book
state at admission. It commits the full requested quantity or cancels the
complete request. Public FAK, GTC, GTD, continuation, and residual
reauthorization are not available.

## Settlement groups

Orders use `PAY_TO_UNLOCK` capabilities. Order admission makes no mint network
call. The engine groups one or more fills into an atomic settlement group and
submits one multi-party mint conversion for that group.

`fillId` identifies one real fill. `groupId` identifies one atomic settlement
group. A confirmed group returns exact mint result entries. Clients persist and
recover their submitted operations and confirmed results. An acknowledged FOK
operation stores its operation facts and result. These records survive a server
restart. An intentional reuse of the same client order ID with the same
operation facts returns the stored result. Changed facts return a conflict.

The engine receives only the exact input proofs and public output manifest that
the wallet authorizes for an order. It does not receive the wallet seed, output
blinding factors, refund key, or general proof inventory. See
[NUT-CTF Range Settlement](/technical/protocol/atomic-swap/) for the protocol
details.

## Portfolio monitoring API

The authenticated `GET /api/v1/portfolio` endpoint returns display-only data
for the first portfolio render. The response includes the selected wallet summary,
the first asset page, and the selected value history. It does not prove custody
or authorize spending.

Each authenticated account and `walletId` pair has an independent monitoring
interval. Clients with the same Nostr key and different wallet seeds can report
and read their own portfolios. One wallet's reports do not deactivate the other
wallet. This does not permit concurrent spending from clients with the same
wallet seed.

Submit complete holdings snapshots to `POST /api/v1/asset-monitoring/reports`.
The first report must set `startsNewInterval: true`. A later new interval affects
only that account-wallet pair. An exact retry of the latest report does not
start another interval. A pair without an accepted report has an empty, stale
summary with no `asOf` value. It does not inherit another wallet's holdings.

Report conflicts return `409` with a `ProblemDetails.code` value.
`asset-monitoring-baseline-required` means that the pair needs its first report.
The client may retry with `startsNewInterval: true` only when it has no pending
submitted order. `asset-monitoring-report-conflict` means that the report
conflicts with the latest accepted report. Do not automatically start a new
interval for this code or an unknown conflict code.

Each monitored asset uses `cashuUnit: "msat"` and `displayBaseAsset: "sat"`.
Amounts stay in msat on the wire. Convert them to sats only for display.
An unsupported unit makes the complete wallet report invalid. Do not omit that
holding and submit a partial replacement report.

Use the returned asset cursor with `GET /api/v1/asset-monitoring/assets` to
read later pages. Do not call the portfolio endpoint for continuation pages.
Private responses use `Cache-Control: no-store`. The API returns `400` for an
invalid query, `429` when the history-read limit is full, and `503` when the
monitoring reader is unavailable. Cursors belong to the selected account,
wallet, and interval. Starting a new interval for one wallet does not invalidate
another wallet's cursors.

For Portfolio and history reads, a `429` response includes a `Retry-After` header
and a `limitCode` field. Wait the number of seconds in `Retry-After` before you retry.
`asset-monitoring-history-rate-window` means you reached the request limit.
`asset-monitoring-history-concurrency` means too many reads are active.

After a confirmed settlement, an owner-filtered
`SettlementGroupStateChanged` update can refresh the active portfolio. This
best-effort display update does not prove custody or authorize spending.

For Futures, use `JoinNumericMarket`. For price and closure updates in Predictions, invoke `SetPortfolioValuationSubscriptions`
on the market hub with the desired condition IDs. This replaces the set for
that connection. It accepts at most 200 entries, including duplicates.
Use exact condition IDs from the API. An empty array removes the subscriptions.
Send the set again after reconnecting.

These subscriptions receive `ConfirmedTradeRecorded` and
`MarketStatusChanged`, without order-book snapshots or depth updates.
Refresh the Portfolio response after subscribing, reconnecting, or receiving
a relevant notification. Coalesce refreshes and respect `429` responses.
A notification does not guarantee that the next Portfolio read includes it.

## Deployment identity

`GET /api/deployment-identity` returns the running API package identity.
`GET /deployment-identity` returns the running frontend server package identity.
Both endpoints are public and require no authentication.

A successful response has exactly three fields: `schemaVersion` is `1`,
`component` is `api` or `frontend` for the corresponding endpoint, and `buildId`
is an opaque string of 64 lowercase hexadecimal characters. The server captures
this identity once at startup. Replacing a file does not change a running
process's response.

Both success and failure responses use `Cache-Control: no-store`. If the package
identity is missing or invalid, the endpoint returns HTTP `503` with
`{"error":"deployment-identity-unavailable"}`. Other server functions can still
start without this identity.

Use both responses to compare the running packages with an expected deployment.
This identity does not authorize an operation or prove cryptographic integrity.
A response does not prove that every server instance uses the same package.

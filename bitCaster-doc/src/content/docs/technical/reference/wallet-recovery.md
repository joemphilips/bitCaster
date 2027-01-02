---
title: 'Wallet backup and recovery'
description: 'What the recovery phrase restores, what the encrypted wallet backup holds, and CLI emergency recovery.'
sidebar:
  order: 4
  label: 'Wallet recovery'
---

Keep your recovery phrase offline and safe. Keep the wallet's local
data while a trade, payment, or refund is unresolved. The wallet backup helps a
new browser find your funds and positions. It does not replace the phrase or
every local record.

:::note
The wallet backup is always on. It is an encrypted list of the keysets that
the wallet used: one keyset for each asset and market outcome. The matching
engine stores it. Only your recovery phrase can read it. It holds no ecash,
no amounts, and no spending keys. There is no setting that turns it off. The
backup needs no sign-in.
:::

## Backup dialogs

If you select **Manage my keys myself** for a new account, the app shows
**Save your Nostr key** first, then **Save your seed phrase**.
The app also shows the dialog for each key or phrase that it generates in the
account dialog.
Each dialog has a copy control, **I saved it**, and **Later**. **I saved it**
sets the backup state of that secret to confirmed, as the confirmation in
Settings does. **Later**, or a close of the dialog, keeps the "needs backup"
state. After either choice, this browser does not show the dialog of that
secret again. A confirmation does not prove that you made an external backup.

On the **Security** page of Settings, view or copy the secret first. Select **I wrote it down** to confirm a written backup.
Closing without confirmation leaves the backup state unchanged.

The app shows no other backup reminder. Top-up and deposit screens show none.
The **Security** page of Settings shows a warning while the recovery phrase is in the
"needs backup" state. Logout warns if the key or phrase has no backup. An
imported or restored secret gets no dialog. A new key or a new wallet gets its
own dialog. A key or a recovery phrase that already exists when this version
of the app first loads gets its dialog once, if its backup state is not
confirmed.

## Back up your Nostr key separately

Your Nostr private key (`nsec`) is separate from your wallet recovery phrase.
The phrase does not restore this key.

Keep the original backup of an imported key. You can also save an imported
`nsec` with a passkey.

If you use a NIP-07 external signer, back up the key in that signer.
bitCaster cannot display its private key.

## Passkey backup

Keep your recovery phrase (seed phrase in the app) and Nostr private key
in writing. The automatic wallet backup lists keysets. A passkey backup
is optional. Each passkey protects one complete backup with its own encryption
key. Sign in before you make a backup. Each backup contains the phrase and the paired Nostr public key.
It includes the private key only for a local signer. A NIP-07 extension keeps its private key.

The app encrypts the copy before it sends it to bitCaster. Your passkey
opens the copy. bitCaster cannot read it, but can lose it.
The passkey does not lock the app. The browser keeps the local secrets
in plain text. It discards the encryption key after each action.
A person who controls your passkey account or your unlocked device can
restore the copy and spend your funds.

### Save a backup

You need a wallet, user verification, and the WebAuthn `prf` extension.
Only one tab can start passkey setup at a time. Finish any pending setup first.
Select **Also save with passkey** in either backup dialog.
You can also select **Back up with passkey** on the **Security** page of Settings.
Normally, the app creates the passkey and saves the backup in one step.
It reads the backup, decrypts it, and checks the contents before it shows
**Saved with passkey**. This does not confirm your written backup.

If setup is incomplete, the app shows **Finish your passkey backup**.
In Settings, only the **Security** page and its **Passkeys** page show it. The other pages stay usable.
If the app has not saved the backup, select **Save backup** and use the
same passkey. If the app could not verify the backup, select **Check again**.
The app checks for an existing copy before it tries to save again.

Setup stays incomplete after a reload. You cannot log out
until you finish setup or select **Cancel setup**. If a warning appears,
select **Cancel setup** again to stop. This does not delete an existing backup.

### Manage passkeys

In Settings, **Security** → **Passkeys** lists only the passkeys that this browser recorded
for the current account. For a device-bound passkey, the app shows
**This passkey works only on this device**.

Select **Test restore** and use a passkey. The app decrypts the backup.
It checks that the recovery phrase and any local Nostr key match the current account.
The test shows the result and changes nothing.

Select **Back up with passkey** to make a separate backup with another passkey.
To delete only one backup, select **Remove** and use the matching passkey.
Do this before you delete the passkey from your provider.

### Restore with a passkey

In a new browser, select **Restore with passkey** in the
[account dialog](/technical/reference/web-app/#log-in) if your browser supports passkeys.
Use the passkey for that backup. On another device, you can use a passkey
that your provider synchronized to that device. Check the creation time
and wallet ID in the preview. Check the short public key (`npub`). Select **Restore** only if the
details agree with your records.

The app restores only missing secrets. If a key or phrase in the backup
differs from its value on the device, the app refuses the entire restore.
The paired public key and any active signer must match the backup, including for NIP-07.
A NIP-07 extension counts as an active signer only if it supplied its key during this page load.
At confirmation, that extension must return the same key again.

When the app restores the phrase, it starts the same
[wallet recovery](#open-your-wallet-in-a-new-browser) as when you enter
the phrase yourself. The app also checks the automatic wallet backup.
Each secret that the app restores with a passkey gets the "needs backup"
state without a new backup dialog.

If you cannot use the passkey, select **Restore with recovery phrase** in a new browser.
Use your written phrase and your separate Nostr key backup.
The app marks the phrase as confirmed when you finish setup.

### Passkey messages

The code below a failure message identifies the action and the type of failure.
**Cancel setup** uses the action `discard`.
The code can end with the name of a browser error.

For example, `PK-restore-no-backup` means that the app found no backup
for this passkey. Check that you chose the correct passkey.

| Part of the code                   | Message                                                                                            |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `no-backup`                        | No bitCaster backup for this passkey.                                                              |
| `invalid-snapshot`                 | This backup is not available. Use your written seed phrase and key.                                |
| `snapshot-version`                 | The backup version does not match the stored version.                                              |
| `unverified`                       | We could not verify your backup.                                                                   |
| `test-device-secret`               | This backup does not match your current account.                                                   |
| `restore-device-secret`            | This device has another key or seed phrase. Use a new browser profile.                             |
| `closed`                           | The passkey prompt closed.                                                                         |
| `confirm-closed` (additional help) | Try again or cancel setup and use another provider.                                                |
| `already-saved`                    | This passkey provider already holds a bitCaster passkey for this account. Choose another provider. |
| `not-supported`                    | Passkeys are not available in this browser.                                                        |
| `no-prf`                           | This passkey provider cannot protect a backup. Use another provider.                               |
| `no-uv`                            | This passkey did not verify you.                                                                   |
| `confirm-other-credential`         | Use the passkey that you just made.                                                                |
| `remove-other-credential`          | Use the passkey that you want to remove.                                                           |
| `configuration`                    | Passkeys do not work on this address.                                                              |
| `provider-error`                   | The passkey provider failed.                                                                       |
| `changed`                          | Your key or wallet changed. Try again.                                                             |
| `conflict`                         | Your backup changed on another device. Try again.                                                  |
| `limit`                            | Try again after _time_.                                                                            |
| `limit`                            | Try again later.                                                                                   |
| `clock`                            | Check the clock of this device.                                                                    |
| `unauthenticated`                  | The backup server refused this request.                                                            |
| `network`                          | No connection. Try again.                                                                          |
| `engine`                           | The backup server failed. Try again later.                                                         |
| `internal`                         | Something went wrong.                                                                              |
| `internal`                         | This browser cannot safely lock your key and wallet. Use a browser that supports locking.          |
| `internal`                         | Another tab is changing your key or wallet. Try again.                                             |
| `internal`                         | This browser cannot store your key and wallet. Allow site storage, then reload.                    |

## What you must keep

The matching engine can be unavailable or refuse a backup upload. Trading
continues, and the app tries the upload again later. Your ecash records, called
proofs, stay only in local storage: the backup holds no proofs. A failed upload
removes nothing from the browser.

CLI recovery from your phrase scans deterministic regular `msat` proofs by
default. This includes new ordinary refund outputs after the mint signs them,
within the selected scan range. It does not reconstruct the refund's operation
history. Older refunds can still require their saved local records.
Condition-specific recovery requires the supported discovery route described
below. The web app restores market positions in a new browser automatically
(see "Open your wallet in a new browser").
Keep the local wallet database until every active operation has a confirmed
final result. Seed recovery does not replace saved retry records for unfinished
operations.
Do not clear browser storage to resolve an uncertain payment or trade.

## Open your wallet in a new browser

**Restore with recovery phrase** accepts a 12-word or 24-word phrase.
Choose **Log in with my Nostr key** to use your original key or its browser extension.
If you lost the key, use a new browser profile. Choose **I lost my key**.
You must acknowledge that a new key cannot restore your prepaid fee balance or creator identity.
**Create a new Nostr identity for this wallet** then generates a new key.

After the app saves the pair, it automatically recovers funds and positions
from the mint. Recovery can continue without a connected signer. The app
reads the wallet backup and restores the keysets that the backup lists, the
regular keysets of the mint, and the markets that asset monitoring or your
activity log names. It never checks every market of the mint.

Each time the app opens a wallet, it checks the wallet. While the app checks
or recovers the wallet, one status row shows above the Positions, Funds, and
Activity tabs of My page, and on the Sell tab. The row shows one of these
states:

- **Checking wallet…**: the app checks the wallet.
- **Recovering wallet…**: the app recovers funds or positions, or completes a
  wallet operation.
- **Waiting for the mint…**: the mint reports some funds as pending, or the
  recovery waits for a wallet operation that the mint has not finished.
- **Recovery resumes at** and a time: the recovery waits until that time. The
  row shows the date too when the time is not today.

The row disappears when the check finishes. My page shows **No funds** or
**No active positions** only after the check finishes. Until then, balances
that the app already knows stay visible. Funds that the app did not read from
the wallet in this browser show in gray. The balance in the header of a wide
window and **Balance** on My page show **—** while the holdings are unknown.

After an error, the recovery waits and then tries again. If the recovery fails
again and again, the row shows **Wallet recovery failed.** and **Retry**. If
the app cannot read the wallet data in this browser, the row shows **Wallet
data could not be read.** and **Reload**. If the row shows
**The wallet is not open.**, select **Reload**.

A browser starts at most 4 such restores in 24 hours. When it reaches this
limit, the next restore waits until the oldest of the 4 is 24 hours old.
The status row shows **Recovery resumes at** and the time while it waits. A
restore that continues after an error, and **Retry**, do not count as a new
restore.

Let your trades finish before you move to a new browser. An order in progress
locks funds that only the old browser can complete or refund. After the order
finishes, the new browser restores its result.

Use one browser at a time. When the app finds outputs that another browser
signed with this wallet, it shows **This wallet was used in another browser.
Use one browser at a time.**

The restore tells the mint which outputs belong to this recovery phrase. The
mint can link these outputs and can learn which markets the wallet traded. The
mint does not receive your Nostr identity or your matching-engine account.

When the restore is done, My page shows the line **Missing funds? Use
`bitcaster wallet recover-seed --gap-limit 3000`.** The restore of one keyset
stops after 300 unused outputs in a row, for example after many orders that did
not fill. The CLI command with a larger `--gap-limit` finds funds after such a
run. Close the line when you do not need it.

Without a wallet backup, for example when the old browser never wrote one, the
restore cannot find the markets that only the backup lists. The same applies
while the matching engine is unavailable. Then My page also shows **Some
positions may be missing. Use `bitcaster wallet recover-seed --all-conditions`.**
This line stays while the restore is partial. My page does not show
**No funds** or **No active positions** as final. After an
unavailable matching engine, **Retry** reads the backup again, and so does the
next opening of the wallet.

One restore checks at most 150,000 outputs at the mint. When a restore reaches
this limit, it stops and shows the same partial result. **Retry** continues
where it stopped.

A browser that already held its wallet before this version of the app does
not run this restore. It keeps its records and writes the wallet backup of the
keysets that it uses.

### Check for use in another browser

Before each buy or sell, the app asks the mint whether another browser already
signed an output that the order plans to use. If it did, the app skips past
those outputs, plans the order again, and checks it again. Only then does it
submit the order. If the mint does not answer the check, the app submits no
order and asks you to try again. The check sends the outputs of the order to
the mint. It also sends the outputs at the positions that the locked order
funds use. These outputs are not signed yet.

A deposit, a withdrawal, a payment, a received token, and a cash-out get the same
check before the app saves them. If the mint does not answer, the app saves
nothing and shows no invoice.

The app does not check the mint on a schedule. It checks a keyset (the mint
keys of one asset) that it uses only when one of these checks finds
outputs that another browser signed, or when the mint refuses outputs that
another browser already used. Then the app skips past the outputs that the
other browser signed after its own last output, and adds those funds and
positions to this browser.

When one of these checks finds outputs of another browser, or the mint
refuses outputs that another browser already used, the app shows **This wallet
was used in another browser. Use one browser at a time.** After the mint
refuses an order because another browser used the same outputs or funds, the
app also reads the wallet backup again.

If the app cannot add the outputs that it found, it tries again later. If it
fails again and again, the status row shows **Wallet recovery failed.** and
**Retry**. The funds
stay at the mint. Funds that the mint reports as pending wait until the other
browser finishes. An order that needs them shows **Some funds of this wallet are
still pending at the mint. No order was placed. Try again later.**

Two browsers that trade with one wallet at the same time can still use the
same output. The mint then refuses the settlement that holds the order. When
bitCaster can show that an output of your order was already used by another
operation of your wallet, it removes your order from that settlement. The
other orders can still settle. **Trade progress** marks **Settle** as **Failed**.
The reason stays until you dismiss the failure. A Participation Score penalty is
charged once for that settlement: 100 Score, or the Score deposit of a Futures order. Your funds are not lost.
**Refund pending** shows the locked amount and the earliest refund time if known.
After the refund, the panel shows **Refunded, less fees**.
The wallet recovers them automatically while the app is open. Your order can
also fail when another output in the same settlement was already used. Then
no penalty is charged for your order.

## What the web app stores

The web app has two independent wallet features. It enables both by default.

- The wallet backup lists the keysets that the wallet used. It is always on.
- Display-only asset monitoring shows your portfolio. You can turn it off.

The live wallet database remains in your browser. The backup helps when the
browser removes stored data or you open the wallet in a new browser.

## Wallet backup

Only keys derived from your recovery phrase can read or change the
backup. The app writes it when the wallet first uses a new keyset, for example
in a new market. A trade in a market that the backup already lists writes
nothing, and a failed order writes nothing. A trade never waits for the backup.
When the matching engine is unavailable, the app tries again later.

At each read and each write, the matching engine sees a request key that
belongs to your recovery phrase, the time, and network metadata such as your IP
address. So it can see when you open the wallet. It also sees the approximate
size of the backup. It does not see mint URLs, markets, outputs, amounts, or
spending keys. The backup cannot spend your funds. Encryption protects your
funds. It does not make wallet activity anonymous from the matching engine.

If the app cannot read the backup, or the backup is full, the app shows a
persistent message and does not change the backup. Trading continues. If the
backup uses a newer format, update the app.

To delete the backup, use the CLI command `wallet backup delete`. It needs the
recovery phrase. A browser that still holds the phrase writes the backup again
at its next upload.

The mint receives neither your matching-engine identity nor asset-monitoring
data. The mint only receives the Cashu requests that are required for wallet
operations.

## Display-only asset monitoring

Asset monitoring does not store proofs for you and does not give the matching
engine authority to spend. It is display-only. Its primary purpose is a
best-effort display of your current and historical portfolio in base units. It
uses user-approved asset, amount, condition, and activity metadata.

The history chart shows changes in estimated portfolio value. These changes
can include cash flows. They do not measure profit or investment return.

The **Funds** tab of My page reads regular funds from the wallet in this browser,
not from asset monitoring. It groups them by mint and asset and shows money in
sats. Different mints remain separate. Funds that an unfinished trade or
payment reserves do not appear. The tab updates as soon as a deposit, trade,
or payment changes the wallet. If the app cannot read the local wallet yet,
the tab can show the funds that asset monitoring reports. These amounts show
in gray.

## Web app restore order

The app saves the wallet and its paired Nostr public key before it starts recovery.
When the web app needs proofs for one asset, it uses the proofs in local
browser storage. The wallet backup holds no proofs.

The web app never checks every market of the mint. Broad recovery is
available only through the CLI command
`bitcaster wallet recover-seed --all-conditions`.

Wallet recovery supports monetary tokens with unit `msat` only. The web app
shows their value in sats: 1,000 msat equals 1 sat. Recovery does not convert
tokens with unit `sat`.

Counter-zero discovery is only a selection step. It selects non-expired CTF
keysets before a full recovery. It is not full recovery by itself.

## One account per browser profile

Only the paired Nostr key can reconnect to this wallet. If the signer
disconnects, you can still check your balance, back up the phrase, deposit and withdraw.

If an older version saved only the wallet, you can still deposit and withdraw
without login.
An action that needs a signature offers **Log in with my Nostr key** or
**Create a new Nostr identity for this wallet**. The identity stays with the wallet until logout.
If only the key remains, choose **Restore Wallet** or **Create New Wallet**.

On My page, **Restore Wallet** can replace only an unused phrase that this browser generated.
You must confirm the replacement. The app keeps the Nostr key.
A zero balance is insufficient. The wallet must have no reserved counters,
snapshot attempts, passkeys, unfinished passkey setup or pending work.

If account records conflict or the wallet cannot open at startup, the app shows
**Account recovery required**. You can back up each secret still in this browser.
If the wallet opens, you can also see the balance and select **Withdraw**.
You cannot set up an account or sign requests here. **Log out** is the only way to leave this screen.

## Use the same wallet in another browser

To use the same account, restore the wallet with the same phrase. Log in with the original Nostr key.
Use one browser at a time for wallet actions. Another open browser can still
run background work. The backup does not keep the outputs of two browsers in
step. The app checks each order and each other wallet action with the mint first, so
a move to another browser does not lose funds.

When this browser reads the wallet backup and finds a keyset that another
browser listed and that this browser never used, it restores that keyset.

Removing a resolved losing position is local to this browser. A later restore
of the wallet in another browser can show the position again. It has no value,
and you can remove it again.

## Log out

Select **Log out** in Settings or in the user menu of a wide window. One dialog shows the risks. You decide.

- If the key or the seed phrase has no written copy or verified passkey backup, the button is **Log out without a backup (dangerous)**.
- If orders or payments are unfinished, you could lose their funds. This includes an on-chain address that can still receive a payment.
- If a check fails, for example because the engine or your Nostr signer does not answer, the dialog says so. You can still log out.

If a backup is missing, the dialog has **Back up key**, **Back up seed phrase** or **Back up key and seed phrase**.
Each opens the **Security** page of Settings. **Back up key and seed phrase** shows the key first and,
after you confirm it, the recovery phrase.

If a passkey setup is unfinished, finish it or select **Cancel setup** first.

Logout deletes the local Nostr key, seed, paired public key, wallet data and local passkey records. Remote backups remain.

After an interruption, the app resumes logout at startup.
If it cannot finish, select **Retry**.

If the app cannot verify the recovery index, try again later.
If the index cannot grow or a counter gap can hide funds, save the CLI recovery command in the warning.

## CLI profiles

Select a profile with `--datadir`. Import seed and signer files only into a fresh
profile. Keep the old profile while it has funds or unfinished work.
Initialization imports keys; it does not recover funds.
`wallet recover-seed` requires explicit acknowledgment of seed-candidate disclosure
to the mint. See [CLI wallet and signer commands](/technical/#select-and-import-a-native-wallet-profile).

## CLI privacy and emergency recovery

CLI profile inspection can stop before a command is sent. If you see
`daemon profile identity changed during inspection`, let current wallet work
finish. Then run the command again. The CLI does not repair the profile or
replay the refused command.

Each inventory check can repeat once if normal SQLite WAL or SHM cleanup
removes a listed file. This happens before dispatch and keeps the original
profile identity. A replaced profile,
invalid permissions, or an invalid schema still causes refusal. This does not
retry a command or repair the profile.

The command-line wallet keeps complete wallet state in its local durable store.

### Wallet backup of the CLI

The daemon of the CLI writes the same wallet backup as the web app. A new
browser with the recovery phrase then restores the markets that only the CLI
used. The backup is on by default. Asset-monitoring privacy mode does not
change it. To turn the backup off, set its environment to `disabled`. With a disconnected signer, the daemon does not write the backup.
The next start with a connected signer writes the keysets that the backup does
not list.

- When the daemon starts, it reads the backup once and writes the keysets that
  the backup does not list.
- After a deposit, trade, or other wallet change, the daemon writes the backup
  only when the wallet has a keyset that the backup does not list. A trade in a
  listed market writes nothing.
- A market keyset appears in the backup after the wallet receives its first
  output in that keyset. An order that fails before any output writes
  nothing.
- When the matching engine is unavailable, the daemon tries again later. A
  trade never waits for the backup. The daemon does not read the backup on a
  schedule.

The backup of the CLI and the backup of a browser with the same recovery phrase
are one backup. Each writer adds its keysets to the current backup, so no
writer removes the keysets of another writer.

`wallet backup status` shows the environment and the state of the daemon
writer as JSON:

- `current`: the matching engine stores a backup that lists every keyset of
  the wallet.
- `pending`: a write waits. `reason` names the failure, or `write-interval`
  for the short wait between two writes. While the daemon waits to try again
  after a failure, `reason` keeps naming that failure.
- `blocked`: the daemon stops writing. `over-cap` means that the backup is
  full. `undecodable` or `unsupported-version` means that the daemon cannot
  read the stored backup. Trading continues.
- `starting`: the first write after the start has not finished.
- `disabled`: the environment of the backup is `disabled`. The daemon does not
  write the backup. This status has no `realm`.

With a disconnected signer, the command returns the error code
`recovery-index-unavailable`.

Set the environment of the backup with
`config set --recovery-index-realm <realm>`: `bitcaster-production` by
default, `bitcaster-staging`, `bitcaster-local` for a local development
engine, or `disabled`. With `disabled`, the daemon does not start the writer
and sends no backup request. The command restarts a daemon that the CLI
started. Restart another daemon yourself. For one command, use
`BITCASTER_RECOVERY_INDEX_REALM` or the global `--recovery-index-realm`
option. See [CLI settings](/technical/#cli-settings). When the environment does not match the matching engine, the
engine refuses the backup. Then `wallet backup status` shows `pending` with
`unauthenticated`.

At each read and each write, the matching engine sees the request key of your
recovery phrase, the time, and network metadata such as the IP address of the
computer that runs the daemon. The daemon sends these requests from the same
computer as its signed order requests, a few seconds after them. So the
matching engine can link the request key to your account of the CLI. This
applies also when asset monitoring is off, although the CLI then sends no
wallet ID. The request key is the same for the CLI and for a browser with the
same phrase. So the matching engine can also link your account of the CLI to
the account and the network address of that browser. To stop these requests,
set the environment of the backup to `disabled`. The backup holds no ecash, no
amounts, and no spending keys.

`wallet backup delete` deletes the wallet backup at the matching engine. Supply
`--wallet-seed-hex-file` or `--recovery-phrase-file`. `--realm` selects the
environment. Without it, the command uses the configured environment. When the
configured environment is `disabled`, the command needs `--realm`. Before the
request, the command asks you to trust a new engine URL. Add
`--trust-engine-url` to trust it without the question. A daemon
or a browser that still holds the phrase writes the backup again at its next
start or its next new keyset.

### Emergency recovery

Use `wallet recover-seed` for emergency NUT-09/NUT-13 recovery when a browser
restore is incomplete. Without an option, the command scans regular `msat`
keysets only. Add `--all-conditions` to restore market positions too: the
command checks the first 128 counters of each market in the public catalogue,
and it recovers each market where the mint signed an output of this seed. The
default `--gap-limit` is 300. Set a larger
gap to scan farther after the last verified signature. Each request has at most
300 counters, and each invocation processes at most four batches.

Supply either `--wallet-seed-hex-file` or `--recovery-phrase-file`. The phrase
file must contain a valid English BIP-39 phrase and must be readable only by
the owner. Recovery derives the standard seed with an empty BIP-39 passphrase.
Keep the file private and remove it when recovery is complete.

A recovery job binds its scope and gap limit. Retry with the same values. Use a
new recovery ID for a deeper scan. The result reports scanned ranges and local
counter bindings not covered by this scan. A completed scan does not prove
that the wallet has no other funds. A gap can hide later outputs.

Use `--condition-id <64-lowercase-hex-id>` to recover one condition. The mint
must advertise `nuts.CTF.condition_keyset_filter: true`. Recovery includes
inactive historical keysets for that condition. If the capability is absent
or false, recovery refuses. It never falls back to listing all conditions.
Without this option, recovery scans regular `msat` keysets only. Stop the old
client before seed recovery. Seed recovery does not restore live authorizations.

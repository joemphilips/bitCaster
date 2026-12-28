---
title: 'Deposits, withdrawals, and mint fees'
description: 'Lightning and on-chain deposits and withdrawals, mint limits, invoice tracking, Cashu payment requests, and input fees.'
sidebar:
  order: 3
  label: 'Payments and fees'
---

## Funding and withdrawal

The first release supports one mint operated by bitCaster. You can add funds
to your wallet by paying a Lightning invoice or importing a Cashu token from
that mint. You can also [deposit and withdraw bitcoin on-chain](#on-chain-payments).
You can withdraw ordinary ecash by paying a Lightning invoice
through the mint. Before confirmation, check the amount, the maximum network
fee, and the estimated total. The estimated total does not include a mint
input fee. The mint returns the unused part of the fee reserve as change. If
the mint does not confirm the result, the app shows the payment as in
progress; do not pay the invoice again.

If this browser has no wallet, a deposit or top-up opens the [account dialog](/technical/reference/web-app/#log-in).
The app requests no quote when you finish or cancel setup. Start the deposit or top-up again after setup.
If an older version saved only your wallet, you can deposit and withdraw without login.

Before it requests a new Lightning or on-chain deposit quote, the app checks wallet access.
If recovery for this mint is incomplete, wait for it to finish.
If another tab is using the wallet or just closed, wait briefly and try again.
In either case, the app has not yet requested the quote.

A mint can limit the amount of each Lightning deposit and each Lightning
withdrawal. If an amount is outside the limit, the app shows the limit next to
the amount or the invoice and does not continue. Deposit or withdraw a larger
amount in parts. When the required top-up is above the limit, the app
suggests the limit. After that deposit, continue and deposit the
remaining amount. The CLI refuses the same amounts with the error code
`amount-outside-mint-limits`.

New ecash sends and payments through the mint can use at most 128 input proofs.
The estimated custody record must also fit in 64 KiB.
`wallet-operation-too-large` means the wallet sent nothing.
Use a smaller amount. For a fixed amount, combine proofs first.
Send part of your balance as ecash to yourself. Receive it in the same wallet.

For a Lightning withdrawal, paste, scan, or type the payment target. The app checks the text
as you type, but it asks the mint or the recipient's service only when you
select Continue. The text must be a BOLT11 invoice for the Bitcoin network of
the mint, a Lightning address, or an LNURL. For other text, Continue shows the
problem next to the field and does not continue. An invoice for another
network is refused before any request. The app accepts
a BOLT11 invoice in upper or lower case, also with a `lightning:` prefix, and
the `lightning` parameter of a BIP21 `bitcoin:` URI. To pay the Bitcoin
address in the URI, use an on-chain withdrawal.
The app rejects BIP21 URIs with any `req-` parameter.
Use one letter case throughout a BOLT11 invoice or an LNURL code.
If the invoice specifies an amount, it must be a whole number of msat.
Each invoice needs one payment hash (`p`) and one payment secret (`s`).
It also needs either one description (`d`) or one description hash (`h`).

You can also withdraw to a Lightning address (`user@domain`) or an LNURL-pay
code (`lnurl1…`, also with a `lightning:` prefix). The app reads the recipient's service over
HTTPS, and the service sees your IP address and the amount. Enter an amount
inside the range that the service accepts. The app then asks the service for
an invoice and pays it only if the invoice is for the exact amount and is for
the Bitcoin network of the mint (LUD-06). Otherwise nothing is paid. The app
does not check the description or the description hash of the invoice,
because some services send only a plain description. Plain HTTP, local
addresses, and redirects are refused.

A Lightning withdrawal can take time to finish. While the payment is open,
the wallet reads the payment state from the mint every 3 seconds.
While the result is unknown, the ecash stays reserved. The app still shows the payment in progress after a reload.
An `UNPAID` quote alone does not release funds.
After a definitive refusal or failure, the wallet checks each input.
It releases only `UNSPENT` inputs and removes `SPENT` inputs.
If any state is uncertain, all inputs stay reserved.
Recovery can resend an interrupted request once per interruption if the quote is `UNPAID`.
It never resends after a saved final answer.
For a new withdrawal, the maximum debit is the quote amount plus the fee reserve and input fee.
If the mint returns too little change to meet this limit, a `PAID` quote still means the payment succeeded.
The wallet keeps the inputs reserved and checks the same quote again.
Do not pay again. A paid withdrawal appears once in Activity, also when it completes
through recovery.

A paid Lightning deposit completes even after you close the deposit screen.
You do not need to reload the page. While the app is open, it watches the
unpaid invoices of the open wallet. The mint's NUT-17 payment notice is the
first signal. The app also asks the mint for the invoice state when it starts
to watch the invoice, every 2 seconds while the invoice is on screen, and once
when the invoice expires. It also asks when the browser goes back online or
when you return to the page. For an invoice that is not on screen, it asks at
regular intervals only while the notice connection to the mint is down. If you
pay while the app is closed, the app checks the invoice the next time you open
it. A completed deposit adds to your balance and appears once in Activity.

The app keeps an expired invoice for 24 hours after its expiry. This covers a
payment that the mint accepted shortly before the expiry. During this time,
the app checks the invoice each time the app starts or the browser goes back
online. If the mint reports a payment, the deposit completes. After the 24
hours, the app checks the mint one more time. It closes the invoice only if
the mint still reports it as unpaid.

During token import, the daemon rejects redirects and nonpublic mint addresses for keyset lookups.
It allows loopback addresses only if the configured mint uses a loopback HTTP URL.

When you import a conditional token, the wallet asks the mint to replace it
with tokens for the same market position. Mint fees can reduce the amount
received. Pasting the token alone does not complete receipt. Keep browser
data while receipt is pending so the wallet can recover an uncertain result.
If the browser blocks clipboard access, paste the token into the token field.

To send ecash, copy or save the displayed token before you acknowledge the
handoff. The token screen does not close automatically. Acknowledging the
handoff does not prove that the recipient redeemed the token. It does not
clear the wallet's pending-send recovery record. Treat the token as cash:
share it only with the intended recipient.

Withdraw > Ecash always opens the amount step. A token that the recipient has
not redeemed stays available there: show it again or reclaim it. The app does
not create a second token on the same mint until the earlier token is redeemed
or reclaimed. The amount step follows the selected mint. If a send stopped
before the mint returned its token, the app finishes that send first. A sent
token appears once in Activity. It shows as pending until the wallet finds it
redeemed or reclaimed.

You can remove an added mint from Settings or from its detail page after a confirmation. The
app refuses the removal while the mint holds funds or positions; withdraw them
first. The app also refuses it while an Ecash token from that mint is not
redeemed or reclaimed, or while a paid deposit is not yet in the wallet. The
default bitCaster mint cannot be removed.

Adding funds to your wallet is not the same as funding a market's bot.
[Bot funding](/technical/reference/market-funding/) is a separate,
non-refundable subsidy. It does not add to your spendable wallet balance.

## On-chain payments

bitCaster uses the NUT-30 method `onchain` with the unit `msat` (1 sat = 1,000 msat).
The mint must enable this method and unit separately for deposits (NUT-04)
and withdrawals (NUT-05). The app shows only the operations that the mint enables.

Activity shows each completed on-chain deposit credit separately.
For on-chain withdrawals, it shows `pending`, `completed` or `Failed`.
The withdrawal amount excludes fees and change.

### Deposit

The wallet saves a mint quote before it shows the Bitcoin address.
The quote contains the address in `request` and the quote ID in `quote`.
The mint locks the quote to a public key from your wallet seed.
The wallet can reuse an unpaid quote if it has no expiry or at least 12 hours left.

Check the minimum amount and the required number of confirmations, if shown.
The mint checks the minimum for each transaction output separately.
Send bitcoin to the address before the quote expires. An `expiry` of `null` means no expiry.
At expiry, the app hides the address. Get a new address for a new payment.
The app still checks the saved quote because a payment can get its confirmations after expiry.

The creation response and `GET /v1/mint/quote/onchain/{id}` can include `payments`.
The NUT-29 batch check and the initial NUT-17 snapshot can also include it.
The list contains up to 50 outputs ordered by confirmation count, then by outpoint.
The mint omits the list when it cannot report payments.
Each entry has an `outpoint` (`<txid>:<vout>`), an `amount` in the quote unit, a `confirmations` count and an `eligible` flag.
A count of 0 means the mint detected the payment in the mempool before its first confirmation.
An unconfirmed payment can disappear.
An output below the minimum has `eligible: false` and gets no credit at any depth.
Use `payments` for display only. Only `amount_paid` authorizes issuance.

After the required confirmations, the mint adds the eligible amount to `amount_paid`.
The wallet requests ecash for `amount_paid - amount_issued`, in parts if necessary.
Your balance increases when the wallet receives the ecash.
The app hides the payment address when issuance starts or the wallet receives a credit.
It shows any partial credit until the mint finishes issuing the full amount.
The app then stops waiting.
If you close the deposit view, the open app still checks a quote that waits for a payment or a credit.
The notification bell shows each detected payment once, then each credit. It names a payment below the minimum as not credited.
The app sends no Web Push notice for a deposit.
To recover a deposit in the CLI, use the same mint, wallet seed and quote ID.
If the mint refuses issuance, the wallet checks the original outputs before it replaces the request.
For error `11003`, it also checks `amount_issued` on the original quote.
If the result is uncertain, the wallet keeps the original request for recovery.
See also [CLI deposit commands](/technical/#deposit-bitcoin-on-chain).

If you log out during an on-chain operation, you could lose the funds. The logout dialog warns you.
This also applies if the mint has issued only part or none of the paid amount (`amount_paid > amount_issued`).
A quote can show no payment while you wait for confirmations.
If the mint still knows the quote, the app shows the warning until 6 hours after expiry.
For a quote without an expiry, the warning has no time limit.

### Withdrawal in the app

Use a Bitcoin address or a BIP21 `bitcoin:` URI.
The app checks the address before it requests a melt quote.
It rejects addresses that do not match the configured Bitcoin network.
Enter a positive amount in whole sats. If the URI specifies an `amount` in BTC, the two amounts must match.
The app rejects unsupported `req-` parameters.

After a failed Lightning payment, the app offers an on-chain withdrawal if the mint accepts the amount.
The app copies the amount. Enter the recipient's Bitcoin address and confirm the new withdrawal.
Do not use this alternative while the Lightning payment is pending.

Each entry in `fee_options` gives the maximum network fee (`fee_reserve`)
and the estimated number of blocks until confirmation (`estimated_blocks`).
If there are several options, select one before you confirm the withdrawal.
The wallet sends its `fee_index`. The mint records the choice in `selected_fee_index`.
The app shows the amount plus the fee reserve. You also need ecash for the mint input fee.
The mint returns any unused reserve as change.

`PENDING` means that the mint is processing the payment or waiting for confirmations.
The wallet keeps the ecash in reserve and checks the same quote.
Do not send the payment again. After broadcast, `outpoint` identifies the transaction
and its output index (`txid:vout`). The app shows the transaction ID.
`PAID` means that the transaction has the required confirmations.
If the quote returns to `UNPAID`, the wallet checks every input.
It releases only unspent inputs. If any state is uncertain, all inputs stay reserved.

### Risk of a chain reorganization

A Bitcoin chain reorganization can replace a block that contains your deposit or withdrawal.
The payment can lose confirmations or disappear from the chain.
More confirmations reduce this risk.

## Pay a Cashu request

The app accepts a scanned or pasted NUT-18 request (`creq`).
Specify exactly one mint. It must match the selected mint. Use the `msat` unit.
The encoded request can contain up to 65,536 characters. An optional `id` must contain 1 to 256 UTF-8 bytes.
The wallet requires one Nostr transport with NIP-17 and 1 to 16 relay addresses in the recipient's `nprofile`.
It rejects other transports, other mints and requests that require locked proofs before it prepares funds.

Check the amount, unit and mint before you pay.
For a request without an amount, enter the amount in sats.
For example, 1.001 sats is 1001 msat.
For a fixed amount, omit `--amount-sats` in the CLI.
Save only the encoded request in a private file (mode `600`).

```bash
bitcaster-cli --dry-run wallet request pay --request-file request.txt --amount-sats 1.001
bitcaster-cli wallet request pay --request-file request.txt --amount-sats 1.001 --confirm
bitcaster-cli wallet activity
```

The wallet sends the encrypted payment to the relays in the request.
A relay acknowledgement does not confirm redemption.
On success, `wallet request pay` returns `"ok": true`, `result.operationId` and `result.status` of `pending`.
Activity records the withdrawal as pending until the mint confirms that the recipient spent the proofs.
For `send` or `pending` errors, the CLI prints the `operationId` on stdout and exits with code 1.
Check Activity before retrying. If the mint refused the payment and returned the funds, start a new run without `--operation-id`.
If the outcome is uncertain, repeat the original command with `--operation-id <operationId>` to recover the same transfer.
The ID must match the request and amount. Omitting it can pay twice.
You can reclaim unspent funds with `wallet reclaim <operationId>`.
A definitive mint refusal releases the inputs only after the wallet verifies the output conflict and checks that all inputs are unspent.
Other uncertain inputs stay reserved for recovery.

For market funding in state `rejected`, `wallet reclaim <transfer-id>` quotes the net return and mint fee for unspent proofs.
Run `wallet reclaim <transfer-id> --fee-msat <fee>` with the quoted fee in msat to reclaim them.
If the fee changes, the command returns a new quote.

## Receive a Cashu payment request in the CLI

Start the configured daemon, then create a request:

```bash
bitcaster-cli wallet request create
```

Share the returned `encoded` value with the sender.
The request has no fixed amount. It accepts msat tokens from the configured mint.
The receive address belongs to the wallet seed, not the Nostr login key.

Use the returned `requestId` to check progress:

```bash
bitcaster-cli wallet request status <request-id>
bitcaster-cli wallet request watch <request-id>
```

`awaiting` means that no receipt is saved.
`pending` means that receipt processing is incomplete.
Only `credited` confirms that the wallet applied the receipt.
`failed` is final. The wallet could not take the ecash, or only a part of it. `error` gives the reason,
and `amountMsat` can show the part that arrived. Create a new request for the next payment.
The result's `amountMsat` field uses msat, not sats.
A saved receipt or a delivered Nostr message alone is not a completed payment.

Press Ctrl+C to stop watching. This does not cancel the saved request or the
daemon's receiver. Keep the daemon running to receive payments.
A restart resumes saved requests after wallet recovery permits new operations.

To list saved requests or retry an incomplete receipt, use:

```bash
bitcaster-cli wallet request list --page-size 32
bitcaster-cli wallet request list --cursor <nextCursor> --page-size 32
bitcaster-cli wallet request recover <request-id>
```

Pass `nextCursor` unchanged. Stop when it is `null`.
`recover` reuses the saved receipt and wallet recovery records.
It does not create another request or guarantee that the mint is available.
Keep the native wallet profile while an operation is pending.

## Mint fees

The mint charges an input fee when it consumes proofs. The fee depends on
the number of proofs and the rate attached to each proof's keyset. Ordinary
ecash and conditional tokens can both have input fees. Existing proofs keep
their original rate when the mint changes the rate for new keysets.
Check the wallet's estimate before you confirm. Separate preparation steps
can each incur a fee, even if a later order does not complete.

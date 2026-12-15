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

A mint can limit the amount of each Lightning deposit and each Lightning
withdrawal. If an amount is outside the limit, the app shows the limit next to
the amount or the invoice and does not continue. Deposit or withdraw a larger
amount in parts. When the required top-up is above the limit, the app
suggests the limit. After that deposit, continue and deposit the
remaining amount. The CLI refuses the same amounts with the error code
`amount-outside-mint-limits`.

For a Lightning withdrawal, paste, scan, or type the payment target. The app checks the text
as you type, but it asks the mint or the recipient's service only when you
select Continue. The text must be a BOLT11 invoice for the Bitcoin network of
the mint, a Lightning address, or an LNURL. For other text, Continue shows the
problem next to the field and does not continue. An invoice for another
network is refused before any request. The app accepts
a BOLT11 invoice in upper or lower case, also with a `lightning:` prefix, and
the `lightning` parameter of a BIP21 `bitcoin:` URI. To pay the Bitcoin
address in the URI, use an on-chain withdrawal.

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
the wallet reads the payment state from the mint every 3 seconds. If the
payment fails, or the mint refuses it before the payment starts, the app says
so, and the reserved ecash returns to your balance. If the mint has no final result yet, the app shows that the payment
is in progress, and the ecash stays reserved. A notice also shows after a
reload until the wallet's recovery reads a final result. Recovery can send
an interrupted payment to the mint once more; the invoice can be paid only
once. If the mint does not answer before the payment is sent, nothing is
paid. A paid withdrawal appears once in Activity, also when it completes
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

### Deposit

The wallet saves a mint quote before it shows the Bitcoin address.
The quote contains the address in `request` and the quote ID in `quote`.
The mint locks the quote to a public key from your wallet seed.
The wallet can reuse an unpaid quote if it has no expiry or at least 12 hours left.

Check the minimum amount and the required number of confirmations, if shown.
Send bitcoin to the address before the quote expires. An `expiry` of `null` means no expiry.
At expiry, the app hides the address. Get a new address for a new payment.
The app still checks the saved quote because a payment can get its confirmations after expiry.

After the required confirmations, the mint adds the eligible amount to `amount_paid`.
The wallet requests ecash for `amount_paid - amount_issued`, in parts if necessary.
Your balance increases when the wallet receives the ecash.
To recover a deposit, use the same mint, wallet seed and quote ID.
See also [CLI deposit commands](/technical/#deposit-bitcoin-on-chain).

You cannot remove the account during an on-chain operation.
This also applies if the mint has issued only part or none of the paid amount (`amount_paid > amount_issued`).
A quote can show no payment while you wait for confirmations.
If the mint still knows the quote, the app also prevents account removal until 6 hours after expiry.
This restriction has no time limit for a quote without an expiry.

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
If the quote returns to `UNPAID`, the wallet releases the ecash.

### Risk of a chain reorganization

A Bitcoin chain reorganization can replace a block that contains your deposit or withdrawal.
The payment can lose confirmations or disappear from the chain.
More confirmations reduce this risk.

## Pay a Cashu request

The app accepts a scanned or pasted NUT-18 request (`creq`).
Use a request for the selected mint and the `msat` unit.
The wallet supports one Nostr transport with NIP-17 and relay addresses in the recipient's `nprofile`.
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
Activity records the withdrawal as pending until the mint confirms that the recipient spent the proofs.
For `send` or `pending` errors, the CLI prints the `operationId` on stdout and exits with code 1.
Check Activity before retrying. If the mint refused the payment and returned the funds, start a new run without `--operation-id`.
If the outcome is uncertain, repeat the original command with `--operation-id <operationId>` to recover the same transfer.
The ID must match the request and amount. Omitting it can pay twice.
You can reclaim unspent funds with `wallet reclaim <operationId>`.
A definitive mint refusal releases the inputs only after the wallet verifies the output conflict and checks that all inputs are unspent.
Other uncertain inputs stay reserved for recovery.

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

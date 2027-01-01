---
title: Numeric trading
description: Find a numeric market, follow the index, trade HI or LO, verify a receipt, extend a position and redeem.
sidebar:
  order: 10
---

See [Futures](/user-guide/core-concepts/futures/) for the product and
[Numeric markets](/technical/architecture/numeric-markets/) for the index, knock-out and payout rules.
The examples use [bitcaster-cli](/technical/reference/cli-setup/).
Set `cid` to the selected condition ID and `oid` to the order ID returned by the engine.
The example limits illustrate the units. Select your own limits before signing.

## Find a market

```sh
bitcaster-cli market list --numeric only --state Open --limit 20
```

Use `GET /api/v1/markets/query?numeric=only&state=Open`.
`numeric=exclude` is the default. `include` returns both kinds. `only` returns numeric markets.
`state` accepts `Open` (default), `Closed` or `All`.
Set `page_size` to 1–50 (default 20). Pass `nextCursor` as `cursor` with the same filters for the next page.
Text search and `GET /api/v1/market-tags` omit numeric markets.

For a known condition, use `GET /api/v1/markets/query?numeric=only&state=All&ids={conditionId}`.
`ids` takes up to 100 comma-separated IDs. This lookup can find a market before it can trade.
Use the explicit filter even with IDs. Read `markets[]` and match `conditionId`.
Use the bare ID for the catalogue, hub and mint. It has 64 lowercase hexadecimal characters.

Read the fields of `numeric`. They are `feed`, `slot`, `generation`, `lower`, `upper`, `precision`, `unit`, `endsAt`, `oraclePubkey` and `oracleEventId`.
`GET /api/v1/markets/{conditionId}/registration` returns registration facts without prices.
A 404 means no registration. Other errors leave registration unknown.
Before trading, verify the mint condition and use `requireNumericRegistrationOfMint` to check the registration against it.
Stop on a mismatch. Use `readNumericMarketEntry` to validate the catalogue entry.
Check `outcomes` in order (`HI`, `LO`) and `divisibility = 1000000`.

## Read state and history

Use `numericStatus` for changing facts. Ignore unknown keys.

| Field | Client action |
| --- | --- |
| `currentConditionId` | Follow the open market with liquidity that has the latest end date in this series. Check for null or the same ID. |
| `index` | Read `value` in the unit of the bounds and `readingTime` in Unix ms. Null means no valid reading in the last second. The feed can continue after this market ends. |
| `end` | Keep the first non-null `reason`, `endedAt` and `print` together. Stop ordering. |
| `resultValue` | Keep the first non-null integer, including zero. Verify it at the mint before redemption. |

Either an end or a result makes `state` equal to `closed`. A result can arrive first, with `closedAt` still null.
An `open` entry can refuse orders before liquidity arrives or after `endsAt`.
`finalOutcome` is always null. `latestConfirmedTrades` and the `outcomes` array of `price-history` are empty.

Use `GET /api/v1/markets/{conditionId}/index-history?timeframe=7d` or `getMarketIndexHistory`.
Choose `1h`, `24h`, `7d` (default), `30d` or `all` (200 days).
The window can start before creation. It ends at the market stop or now.
There is at most one sample per five minutes. Counting back from the newest sample, the server keeps every
`k`th sample with the smallest stride that fits 500 points.
Read `conditionId`, `feed` and chronological `points[]` with `time` in Unix ms and `index` in the unit of the bounds.
Correct the ID or timeframe on 400. Check the numeric ID on 404. Retry later on 503.
This sample cannot establish which print first reached a bound.

## Follow the live index

On SignalR `/hubs/market`, register both handlers before calling `JoinNumericMarket(conditionId)`.
`JoinMarket` rejects numeric conditions. CLI `market watch` rejects an explicit numeric ID with `watch-numeric-market` and skips numeric bookmarks.
On `numeric-market-no-book` use a preview instead of `order book`.
A repeat join sends a fresh snapshot. Rejoin after reconnect. Call `LeaveNumericMarket(conditionId)` to leave.

- `NumericMarketStatusChanged` carries `conditionId` and the full `numericStatus`.
  Expect it on join, end, result and a change of current market. Preserve known ends and results across repeats.
- `NumericMarketTick` arrives on join if the market is open and the last second had a reading, then about once a second.
  Read `conditionId`, `readingNumber`, `readingTime` (Unix ms) and `index`.
  `hiBuy`, `hiSell`, `loBuy` and `loSell` are one-share preview prices in msat.
  Null means no index or no price for that field. Clear the affected value.
  Ignore lower reading numbers for the same condition. Accept equal numbers because a trade can change prices.

Delivery is best effort. After three seconds without a tick, clear prices and read the catalogue entry once.
Repeat that read once a minute until a tick or an end arrives. Stop on closure.
An ended market sends no ticks. Use `mergeNumericMarket` for message ordering and keep closure authoritative.

## Preview a trade

Set `marketId` to `{conditionId}-HI` or `{conditionId}-LO`. Set `tokenSide` to `Outcome`.
Both routes support `Buy` and `Sell`. There is no complement or order book.
Use `POST /api/v1/orders/preview` with optional NIP-98 authentication. The body limit is 16 KiB.
For example, replace the placeholder in this one-share request.

```json
{
  "marketId": "{conditionId}-HI",
  "tokenSide": "Outcome",
  "side": "Buy",
  "price": 510000,
  "faceAmountSubunits": 1000000
}
```

```sh
bitcaster-cli order preview --market "${cid}-HI" --side Buy --price 510000 --amount-msat 1000000
```

`faceAmountSubunits` and `--amount-msat` specify face amount. Use positive multiples of 1,000,000 msat up to 100,000,000,000,000 msat.
`price` is a limit of 1–999,999 msat per share. A Buy sets a maximum. A Sell sets a minimum.
Without `--price`, CLI preview uses 999,999 for Buy or 1 for Sell to discover the price.

Read `PreviewNumericOrderResponse` with `previewNumericOrder`.
`fullFillAvailable` requires a null `numeric.refusal` and a price within the limit.
`reason = fillable` passes. With `price_limit`, wait or review a new limit.
Both have a price. A refusal gives null prices and payment.

- `worstPrice`, `averagePrice` and `projectedFinalPrice` are equal. `priceDenominator` is 1,000,000.
  `quotePaymentSubunits` is shares times `worstPrice`, before fees.
- `numeric` gives `readingNumber`, `readingTime` (Unix ms), `readingIndex`, `carryRatePpm` and `parameterRevision`.
  These are null without a usable reading. `previewRevision` is opaque display metadata.
- Use `numeric.maxFaceAmountSubunits` for the largest size allowed now for this token and direction.
  Zero means no size. Null means no calculation. Near a bound the estimate can be low.

The preview uses the newest usable reading. `currentLatestTradePrice` is null and `subsidyMayHelp` is false.
A preview reserves nothing. The engine can still refuse the order or price it differently.

## Authorize and submit

Review `result.request`, `result.feeFacts` and `result.purchaseScore` from `order fee-preview`.
A Futures order requires the tariff plus a [Score deposit](/technical/architecture/trading-model/#participation-score): 2.5 Score for each share, rounded up, and at least 100 Score.
Outside a roll, if Score is enabled and your balance falls short, the daemon buys Score before submission.
It targets the required balance plus 20 Score. Each point costs 1 sat.
The approved `purchaseScore` limits the purchase. A missing value permits no purchase.
If the shortfall exceeds the limit, run `order fee-preview` again.
The purchase can occur even if the order never fills. Check `result.participationScore` on success or `bitcaster-cli score history` for recent purchases.

The file-based Buy and Sell examples require a supported platform other than Windows.
Save the successful fee preview JSON unchanged in a regular file. Use the same order arguments for submission.

```sh
bitcaster-cli order fee-preview --market "${cid}-HI" --outcome HI --side Buy --price 510000 --amount-msat 1000000 > buy.json
```

After approval, submit once.

```sh
bitcaster-cli order submit --market "${cid}-HI" --outcome HI --side Buy --price 510000 --amount-msat 1000000 --fee-consent-file buy.json
```

An explicit limit stays fixed. Without `--price`, `buildNumericTradeTicket` adds 5,000 msat to the preview price for Buy
or subtracts 5,000 for Sell. It clips the limit to 1–999,999. Submission uses the approved limit.
For `fee-consent-required` or `fee-consent-mismatch`, obtain and review a new fee preview.
For `order-not-executable`, check the public preview again.
On `insufficient-funds`, compare `requiredMsat` with `availableMsat` and review a smaller order.

For HTTP, sign `POST /api/v1/{marketId}/orders` with NIP-98. The body limit is 400,000 bytes.
Send `comment: null`. Omit `nostrNote` and `nostrNoteDeletion`.
Send `settlementCapabilityAdmission` with `stageIdempotencyKey`, `clientOrderId`, matching `marketId`, `orderIntent` and `artifact`.
Keep `artifact` confidential. Encode at most 262,144 bytes of canonical JSON as Base64.
Use a single `pool` authorization. It must expire 60–600 seconds after engine receipt.
The SDK requires more than 75 seconds left to start a send. Keep refund keys and output secrets private.

| `orderIntent` field | Required value |
| --- | --- |
| `outcomeId`, `tokenSide`, `side` | Route suffix `HI` or `LO`, `Outcome`, and `Buy` or `Sell` |
| `baseAsset`, `collateralUnit` | `sat`, `msat` |
| `timeInForce`, `expiresAt` | `FOK`, null |
| `amountSubunits`, `minimumFillAmountSubunits` | Both equal the full face amount |
| `price` | Approved per-share limit |
| `maxQuotePaymentSubunits` | Buy only. Shares times the limit, excluding mint fees |
| `minQuotePaymentSubunits` | Sell only. Shares times the limit, excluding mint fees |

Omit the unused payment bound or send null. The engine takes the first usable reading at or after `receivedAt + waitMs`.
The reading needs a valid index, a known `move`, an open range and consistent timing.
A narrow market also needs a timely reading. A wide market can use a late reading.
A print takes effect on the range before it can price the order.
The market maker fills the entire order at one price or there is no fill.
An accepted order outside its limits can be cancelled without a fill and still cost Score.

## Handle refusals and uncertain replies

Match the HTTP status and problem code together. The first six rows are refusals before acceptance.
They charge no Score. Wallet preparation fees can still apply.

| HTTP and code | Preview reason | Action |
| --- | --- | --- |
| 409 `numeric-position-limit` | `insufficient_liquidity` | Preview a smaller size within the current maximum. This can occur after a successful preview. |
| 409 `numeric-flow-limit` | `insufficient_liquidity` | Too much traded in this direction in the last three seconds, or your Score does not also cover your other open orders. Wait and retry unchanged or preview a smaller order. |
| 409 `numeric-near-bound` | `market_unavailable` | Wait for the index to move away from the bound. Check for a knock-out. |
| 403 `numeric-market-ended` | `market_unavailable` | Stop ordering. The range ended or at most 60 seconds remain. Check the current market. |
| 503 `order-price-unavailable` | `temporarily_unavailable` | No usable price or too many orders. Wait and retry unchanged. |
| 409 `numeric-order-too-small` | Submission only | Mint fees are too high for this size. Review a larger order only with fresh consent. |
| 400 `order-invalid-request` | — | Check the route, full fill, authorization lifetime and absence of comments and notes. |
| 400 `settlement-capability-policy-rejected` | — | Check whole shares and authorization bounds. Rebuild the authorization. |
| 402 `settlement-capability-score-required` | — | Check the Score balance and charge before trying again. |
| 409 `order-cancellation-conflict` | — | Numeric orders cannot be cancelled by the client. Read status. |

On 413 check body and artifact limits. On 429 respect `Retry-After` when present.
See [order submission errors](/technical/protocol/atomic-swap/#order-submission-errors) for shared errors.

During active submission the SDK also permits exact retries on 409 `order-book-conflict` and the exact 503 `order-quotes-refreshing` problem.
Keep identical body bytes and capability. Refresh authentication as needed.
Wait 1 second before the first retry and 2 seconds thereafter. Stop at 30 attempts or 60 seconds from the first send.
Allow at most 30 seconds per attempt within the remaining budget and authorization lifetime.
Each new admission attempt can get a new reading. An accepted replay returns the original acceptance.

After a lost reply or ambiguous timeout, recover by reading only.
Use the owner's NIP-98 signature for `GET /api/v1/conditions/{conditionId}/orders/by-client-order-id?clientOrderId={clientOrderId}`
(up to 30 requests per minute). A 404 does not prove rejection.
Treat `market-closed`, `order-capability-not-found`, `order-capability-route-mismatch` and `order-capability-not-current` as uncertain too.
Check the original order. Keep prepared proofs locked until authorization expiry and check their mint states before refunding.
A refusal, timeout or stopped wait alone cannot authorize a refund. Follow [wallet recovery for orders](/technical/reference/orders/).

## Check the fill and settlement

Read `orderId` from the HTTP response or `result.engine.orderId` from the CLI submission result. Read `status`, `fills` and `activeSettlementGroup`.
A numeric fill has its own order ID as `makerOrderId`. One fill forms one settlement group.
`matched` waits for settlement. `filled` requires `Confirmed`. `cancelled` has no fill.
On `failed`, check settlement and wallet recovery before acting again.

Use the owner's NIP-98 signature for `GET /api/v1/{marketId}/orders/{orderId}` and its `/settlement-failure` subroute.
On authenticated SignalR `/hubs/order`, call `JoinOrder(marketId, orderId)`.
Handle `OrderLifecycleChanged` and `SettlementGroupStateChanged`. Rejoin and check status after reconnect.

```sh
bitcaster-cli order status "${cid}-HI" "$oid"
bitcaster-cli order wait "${cid}-HI" "$oid" --timeout-ms 30000
bitcaster-cli order settlement-failure "${cid}-HI" "$oid"
```

A wait timeout does not cancel the order. Check the wallet separately.

## Verify the pricing receipt

Use `GET /api/v1/{marketId}/orders/{orderId}/numeric-receipt` or `getNumericOrderReceipt`.
Only the owner can read it. Use NIP-98. Check authentication on 401, ownership on 403 and the route and order ID on 404.
Every accepted numeric order has an immutable receipt, even without a fill or confirmed settlement.

1. Match `orderId`, `marketId`, `side` and `faceAmountSubunits` to the order. Compare price and payment with both limits to check whether a fill was possible.
   `quotePaymentSubunits = price × faceAmountSubunits / 1000000`, before fees.
2. Use a trusted stream public key from a source independent of the engine. Without it, report the reading as unverified. The result key has a different purpose.
   Call `verifyNumericReceipt(receipt, registration.numeric, order, streamKey)`.
   Verify the BIP-340 `signature` over the tagged hash of the exact UTF-8 `message` with tag `bitcaster/oracle/stream/v1`.
   Do not reserialize JSON.
3. Match the signed feed and `reading` fields `number`, `time`, `index`, `move` and `delay`.
   Check `number = floor(time / 200)` and `time ≥ receivedAt + waitMs` in Unix ms.
   For a narrow market, `delay` must be a number up to `maximumDelayMs`.
4. Inspect `ruleVersion`, `parameterRevision` and `skippedReadings`.
   Reasons are `missing` (no delivery), `invalid` (no index), `clock` (clock disagreement),
   `range` (market unavailable), `late` (delay) and `no-move` (missing movement).

The signature authenticates the reading. The receipt cannot prove the arrival time, skipped readings or the price component
that depends on other orders. Check settlement independently.

## Sell a position

Keep ordinary sats available for sale preparation fees, including during a roll. The proceeds arrive too late to pay them.
Check local holdings. Sell the held token on its own route. For example, use a fresh fee preview for one LO share.
Review the file before running the last command.

```sh
bitcaster-cli wallet positions --offline
bitcaster-cli order fee-preview --market "${cid}-LO" --outcome LO --side Sell --price 490000 --amount-msat 1000000 > sell.json
bitcaster-cli order submit --market "${cid}-LO" --outcome LO --side Sell --price 490000 --amount-msat 1000000 --fee-consent-file sell.json
```

## Extend a position

The app calls this **Extend position**. The CLI calls it a roll: separate sales and purchases during the overlap. It can stop after a sale.
Use the source route. Both markets must be before their deadlines with no end or result.
They must have the same slot `n10` or `n20`, or both a wide slot.
Both `currentConditionId` values must point to the later market.
Check matching feed, oracle key, unit and precision.

```sh
bitcaster-cli order roll --market "${cid}-HI" --shares 2
bitcaster-cli order rolls
```

Omit `--shares` to start with the available position. Review the target and confirm.
`--yes` accepts ordinary fees and Score charges for each order without a prompt.
A roll never buys Score. It starts only with a balance of 20 Score for the tariffs
plus the Score deposit of its largest order, sale or purchase. For orders of up to 40 shares, that is 120 Score.
The client buys the same token side with confirmed net proceeds. It can use several orders.
The share goal is `ceil(sold × targetWidth / sourceWidth)`, where width is upper minus lower.
Before selling, the client checks that the estimated proceeds plus remaining cash can buy at least one share.
For each preview, set `r = carryRatePpm / 1000000` and `t = max(0, endsAt − readingTime) / 31536000000` with times in Unix ms.
Use `F = readingIndex × (1 − r × t)`. The adjusted HI value in msat is `1000000 × (F − lower) / width`.
The LO value is 1,000,000 minus the HI value.
The client checks each preview against the adjusted value. It allows at most 10,000 msat per share
below that value on sale or above it on purchase. This check does not cap the total cost of the roll.
Confirmation authorizes a fresh preview for each order. Each order gets its own limit with the standard 5,000 msat tolerance.
The submission retries of a roll are the same as for other orders, but each one needs a newer reading.

Read `sold`, `bought` and `goal` in shares and remaining `cash` in msat. A `done` roll can leave cash or fall short of the goal.
Wait during `running` or `recovering`. For `stopped`, inspect `stopReason`.

| Reason | Action |
| --- | --- |
| `market` | Stop. Recheck the conditions and redeem any ended position when eligible. |
| `price`, `refused` | Wait for a new reading and preview again. |
| `funds`, `too-small` | Check available shares, fees and whether proceeds cover a purchase. |
| `score` | Check `bitcaster-cli score show`. Use `score quote` and `score buy` to buy the `purchaseScore` that the roll returns. Then continue. |
| `failed`, `interrupted` | Check each order and wallet recovery first. |

Continue only if `canContinue` is true. Repeat `order roll` on the same source without `--shares`.
After the source ends, redeem and review any new purchase separately.

## Redeem at the mint

Read `GET /v1/conditions/{conditionId}?include_oracle_sigs=true` at the mint.
Use `readMintNumericConditionResolution` to match the reported value to the signed digits. The numeric path reads no relay. Wait for a verified numeric result. Check the announcement and digit signatures as described in
[Numeric markets](/technical/architecture/numeric-markets/). The catalogue alone cannot authorize redemption.
Both sides can pay. For each collection and keyset, send the input proofs and blinded outputs to
`POST /v1/redeem_outcome`. Calculate each request separately. Request the exact net amount in msat.

```sh
bitcaster-cli wallet claim "$cid" HI
bitcaster-cli wallet operations --kind ctf-redeem
```

Use `LO` for the other collection. Check each entry of `legs` for `operationId`, `state`, `oracleEvidence` and `payoutAmountSubunits`.
Wait for recovery on `pending`. Count only completed payouts.
The daemon keeps proofs when the payout cannot cover the fee. Check `retainedAmountSubunits` for skipped inputs.
If no batch pays, the claim can return an error.

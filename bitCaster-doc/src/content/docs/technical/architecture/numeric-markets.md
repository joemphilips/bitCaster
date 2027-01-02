---
title: Numeric markets
description: How the oracle calculates the index and final value, and how the mint calculates each payout.
sidebar:
  order: 9
---

See [Futures](/user-guide/core-concepts/futures/) for the product and
[Numeric trading](/technical/reference/numeric-trading/) for the client protocol.
Only the operator can register a numeric market.

## Outcomes and payout

A numeric condition has two conditional tokens. `HI` is Long. `LO` is Short.
One share has a face amount of 1,000,000 msat (1,000 sats).
The price denominator is 1,000,000. One price step is 1 msat per share.

Let `L = lower`, `U = upper` and `V = min(U, max(L, resultValue))`.
For one redemption request, sum the face amounts of its input proofs in msat to get `A`.
Apply the formula for that collection once to the sum.

| Collection | Payout before the mint fee in msat |
| --- | --- |
| `HI` | `floor(A × (V − L) / (U − L))` |
| `LO` | `floor(A × (U − V) / (U − L))` |

Each request rounds down separately. Equal amounts on both sides can pay slightly less than one full face amount together.
Sum the keyset's `input_fee_ppk` once per input proof. The mint fee is `ceil(sum / 1000)` msat.
Request exactly the payout minus this fee. Skip a request with a net amount of zero or less.

## Series and calendar

Each feed has two narrow series and one wide series. A valid print sets the center `S` of a new market.
Bounds are integers in the unit of the feed. The minimum width is 10,000 units.

| Slot | Leverage at creation | Lower bound | Upper bound | Scheduled end at 15:00 UTC |
| --- | --- | --- | --- | --- |
| `n10` | 10x | `floor(9S/10)` | `ceil(11S/10)` | Friday |
| `n20` | 5x | `floor(4S/5)` | `ceil(6S/5)` | Friday |
| `wYYYYMMDDhhmm` | 1x | 0 | `2S` | Last Friday of March, June, September or December |

The oracle event ID is `<feed>-<slot>-<generation>`. A wide slot includes the UTC end date.
The generation starts at `000001` and increases within the slot.
For example, `usd1-n10-000042` is generation 42 in the 10x dollar series.
At each valid print, each narrow slot needs an open market for the first Friday deadline more than 24 hours after that print.
If it has none, a new market opens around the print. The next market thus normally opens 24 hours before the current one ends.
Existing markets stay open until their own ends.
A wide slot opens 28 days before the preceding slot ends.
If the wide series starts during this overlap, it starts with the later slot.

## Successors and knock-outs

A knock-out ends a market permanently. The same valid print can end a market and set the center of its successor.
Use the actual index for the new center, even when the index jumped past the bound.

- A narrow successor keeps the same slot and takes the next generation. The rule above also applies after a knock-out.
  More than 24 hours before the deadline, the new market has the same deadline.
  In the last 24 hours, the market with the next deadline takes its place.
- A wide successor keeps the same slot after a knock-out before the overlap.
  During the overlap, a knock-out of the earlier market finishes its slot.
  The later market takes its place. If both end on that print, only the later slot gets a replacement.
- At a scheduled end, the wide series continues in the later slot.
  Creation waits for a valid print. After an outage, the series can continue before the old result is published.

`currentConditionId` points to the open market with liquidity that has the latest deadline in the series.
It can point to the same market or be null. It can change again.
A successor has a separate condition. The holder must act, or authorize it, to extend a position.

## Index method

### Readings and prints

The oracle samples each feed every 200 ms. The reading number is `floor(Unix time in ms / 200)`.
A missed interval is invalid. The first 15 seconds after startup are invalid.
The oracle needs a synchronized clock with at most 50 ms of possible error.
An invalid reading has no index.

Every reading with a number divisible by 15 is a print, once every 3 seconds.
The calendar uses the start of that interval, `number × 200` Unix ms.
Only a valid print can set a range or decide a result.
A crossing between prints or during a gap has no effect on resolution.

### Venue prices

The oracle uses dollar prices from perpetual contract order books without currency conversion.
The dollar therefore tracks the venues' dollar quotes. A change in the value of a stablecoin can affect the index.

| Venue | BTC and ETH markets, respectively | Required market status |
| --- | --- | --- |
| Hyperliquid | `BTC`, `ETH` | `isDelisted` absent or false |
| Lighter | `BTC` (1), `ETH` (0) | `active`, `is_frozen` false |
| Extended | `BTC-USD`, `ETH-USD` | `ACTIVE`, `isRfq` and `isOffHours` false |
| Nado | `BTC-PERP` (2), `ETH-PERP` (4) | `trading_status` is `live` |

Use only messages received by the reading time. The operator can permanently disable a venue for one feed. Exclude it from that feed.
The latest status must be at most 300 seconds old. The book must be complete on the current connection.
Its latest message must have arrived within 10 seconds and at most 5 seconds after its venue timestamp.
Require both best prices with `0 < bid < ask`. Let `p = (bid + ask) / 2`.
Require `ask − bid ≤ 0.0025 × p`. Exclude a book that fails any test.

### Counting venues and rounding

Compute one exact value per venue. For `eth1`, both books must pass at the same venue in the same reading.

| Feed | Value | Announcement unit |
| --- | --- | --- |
| `usd1` | `100000000000 / p(BTC)` | `msats/USD` |
| `eth1` | `100000000 × p(ETH) / p(BTC)` | `sats/ETH` |

Take the median of all available values. For an even count, average the two middle values.
A venue counts if its value differs from this median by at most 0.5% of the median.
Apply this test once. At least three venues must count.
Take the median of the values that count. Keep exact fractions until this step.
Round down once. The index must be in `[1, 4294967295]`. Both feeds use `precision = 0`.

### Delay and movement

A valid index alone does not guarantee an order price.
For each book, round arrival time minus venue time up to milliseconds. Add 100 ms for Extended.
Delay is undefined if the message arrived over 1 second ago or more than 100 ms before its venue time.
For ETH take the larger of the two delays. Both must exist.
The reading delay is the third smallest defined delay among the venues that count.
With fewer than three it is undefined. A delay that is missing or above 500 ms marks the reading late.
A late print can still decide a result.

`move` is the largest absolute difference between the current index and a valid index in the preceding 60 seconds.
It is unavailable if more than 50 of the preceding 300 readings lack an index.

## Three rules for the final value

Let `E` be `endsAt` and `t` the print time. Apply the first rule that fits.

1. `knock-out` — Take the first valid print before `E` at or above `U`, or at or below a positive `L`.
   Sign the bound reached. A wide market can reach only its upper bound.
2. `end-date` — Take the first valid print with `E ≤ t < E + 24 hours`. Clamp its index to the range.
3. `outage` — If that window has no valid print, use the latest available valid print before `E`.
   Clamp its index to the range. At or after `E + 24 hours`, the operator triggers this rule by event ID alone.
   The operator supplies no value. A later print cannot replace it.

`end.print.index` can be outside the range. `end.endedAt` is the print time for the first two rules and `E` for the third.
The end and the signed result can arrive separately.

## Signatures, verification and trust

The oracle signs a DLC announcement with the event ID, maturity, unit, unsigned binary descriptor and one nonce per digit.
The digit count is the bit length of `upper`.
Check the announcement signature and expected oracle key. Check the mint's root condition, `msat` collateral and single oracle with threshold 1.
Check that the precision matches and that the digits can represent the upper bound.
Recompute the condition ID from the oracle key, event ID, bounds and precision with `ctfNumericConditionId`.
The condition binds the exact bounds. The digit count alone cannot establish them.

The oracle signs no new result more than 300 days after the creation print.
The oracle attests the final integer to the mint with one Schnorr signature per binary digit, most significant first.
Check `oracle_sigs` against the announced key and each `digit_sigs` entry against its nonce and digit.
Use `verifyCtfNumericCondition` to verify the condition and `verifyCtfNumericAttestation` to recover the signed value. Then calculate the payout with `computeNumericPayout`.
A separate stream signature authenticates the reading in an order receipt.

bitCaster runs the oracle and the market maker on the other side of every numeric trade.
The signatures identify what the oracle signed. They cannot prove which messages arrived when, which venues counted,
or that the oracle used the first eligible print. The holder must trust the oracle to follow the method and publish the result.
Without a result at the mint, holders cannot redeem.

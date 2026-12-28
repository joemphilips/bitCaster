---
title: Market Catalogue API
description: 'Public fields returned by the /api/v1/markets/query market catalogue endpoint.'
sidebar:
  order: 4
---

This page describes the default `GET /api/v1/markets/query` response. For numeric discovery, prices and lifecycle messages, see [Numeric trading](/technical/reference/numeric-trading/). Each item is a `MarketCatalogueEntry` with the market identifier, outcomes, lifecycle state, creator-supplied display metadata, category tags, and trading summary metrics.

The default `numeric=exclude` omits numeric markets. Use `numeric=include` for both kinds or `numeric=only` for numeric markets.
`GET /api/v1/markets/{conditionId}/index-history` returns up to 500 feed samples in time order. Set `timeframe` to `1h`, `24h`, `7d` (default), `30d`, or `all` (200 days). Samples can precede market creation. They end at the market stop or now.
For the 24-hour change, compare `numericStatus.index.value` with the oldest available `24h` index. If either is missing or the baseline is zero, omit the percentage.

The catalogue exposes lifetime/display metrics for market cards and discovery pages:

| Field                    | Type             | Meaning                                                                                                                                                                                                                                                                                    |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ammBotBudgetSubunits`   | `int64`          | Total confirmed post-creation funding after receive fees, in msat. Clients display it as **Total funding**. New confirmed payments increase it. Trades do not reduce it. It is not current order-book liquidity, remaining bot inventory, a depositor position, or a withdrawable balance. |
| `fundingRevision`        | `string \| null` | Exact event order that produced `ammBotBudgetSubunits`. It is null before the first confirmed funding payment.                                                                                                                                                                             |
| `liquiditySubunits`      | `int64`          | Total face amount of currently resting orders across the market's order books, denominated in msat.                                                                                                                                                                                        |
| `traderCount`            | `int32`          | Number of distinct traders that have settled a trade in this market.                                                                                                                                                                                                                       |
| `volumeLifetimeSubunits` | `int64`          | Cumulative settled collateral face amount of all fills in the market's history, in collateral subunits.                                                                                                                                                                                    |

The response also includes `volume24hSubunits` and `volume30dSubunits` for rolling-volume views and sorting. Use `volumeLifetimeSubunits`, `ammBotBudgetSubunits`, and `traderCount` to show Volume, Total funding, and Traders. `liquiditySubunits` summarizes resting orders. Do not label it as Total funding.

Each entry includes `creatorPubkey` and `oraclePubkey`. Either field can be null.
`creatorPubkey` is the Nostr public key of the market creator.
`oraclePubkey` is the x-only public key that verifies the signature on the oracle announcement.
The two keys can differ. The oracle link opens the profile for `oraclePubkey`.

Use the optional `oracle_pubkey` query parameter to select markets with a matching `oraclePubkey`.
Use `creator_pubkey` to select markets with a matching `creatorPubkey`.
Specify each key as 64 lowercase hexadecimal characters.
If you supply both parameters, the catalogue returns only markets that match both filters.

## Market tags

Tags are free text. To create a market, trim each tag and apply Unicode NFKC.
Convert it to invariant lowercase. Apply NFKC again. Replace each run of whitespace with one space.
Use 1 to 32 Unicode code points. Exclude control characters, noncharacters and lone surrogates.
Merge duplicates and keep at most five distinct tags.
On retry, send the original signed `categoryTags` unchanged.
Registration indexes the first five distinct valid tags. It skips invalid tags.
The catalogue normalizes both stored tags and `tag` filters for matching.
An invalid filter returns `400`.

`GET /api/v1/market-tags` returns a public JSON array such as
`[{"tag":"new york","marketCount":4}]`. Each listed market counts once per tag.
The optional `state` defaults to `Open`. Use `All` to include closed markets.
Neither value includes unlisted markets.
The markets page tag bar uses `Open`. Market creation uses `All` for tag suggestions.
Results sort by decreasing count, then by tag in ordinal order.
The optional `prefix` matches the start of a tag after normalization.
The optional `limit` accepts 1 to 50 and defaults to 20.
Invalid parameters return `400`. The public catalogue rate limit applies.
Counts can be up to 60 seconds old.

Use `bitcaster-cli market tags --state All --prefix "new"` to search both states.
Omit `--prefix` for the most used tags. Repeat `--tag "new york"` with different
values on `market create` to set multiple tags.

## Registration lookup for creation recovery

`GET /api/v1/markets/{conditionId}/registration` returns the public registration facts for one condition. It returns `conditionId`, nullable `creatorPubkey`, registered `outcomes`, `baseAsset`, `divisibility`, nullable `thumbnailUrl`, and `outcomeDetails`. It does not require a wallet or sign-in.

Use this endpoint to reconcile a market-creation request when its response may have been lost. Check the returned condition, creator, outcomes, base asset, and divisibility against the request before treating the registration as a match. This response does not report the current market state, trading summary, or price. Use `/api/v1/markets/query` for current catalogue data.

The endpoint returns `400` for an invalid condition ID and `404` only when no registration exists. Do not treat another error as an absent registration. The public market-query rate limit also applies.

## Creator markets

`GET /api/v1/creators/{pubkey}/markets` returns the creator's indexed markets.
Each entry includes `conditionId`, `createdAt`, `state`, and `totalVolumeSubunits`.
The state is `open` or `closed`. The volume is the cumulative confirmed fill
face amount in collateral subunits. It matches catalogue lifetime volume.
Local discovery records do not establish this state or volume.
Treat a failed or missing read as unavailable, not as an open market with zero volume.

## Outcome display metadata

`MarketCatalogueEntry.outcomes` is the outcome identity list. The optional
`outcomeDetails` array adds display metadata. Each entry has an exact `name`
and may have a `color`. Match details to outcomes by exact name. Do not rely on
array position. A legacy outcome can have a name and no color. Color does not
change outcome identity or settlement. A legacy response may omit `color` or
return it as `null`.

Market creation accepts an optional `color` on each `CreateMarketOutcome`.
Use a six-digit hexadecimal value with a leading `#`. The server accepts either
letter case and returns a present color in uppercase `#RRGGBB`. Omit the field
to request a server-assigned color. `CreateMarketResponse.outcomeDetails` and
the catalogue's `outcomeDetails` expose resolved colors. Older create
responses can omit `outcomeDetails`.

The server preserves explicit colors. For missing colors, it sorts exact outcome
names and selects unused colors from the default palette.
The palette starts with green, red, and orange, followed by other distinct colors.

## Price and valuation

The `latestConfirmedTrades` array is the public market-price authority. It
contains the bounded latest confirmed execution for each primitive outcome and
is sorted by canonical primitive outcome ID. Missing outcomes are absent. An
empty array means that no confirmed trade exists, so the market has no public
price. Clients should show `No trades yet` or an em dash. Do not use a
registration value, funding value, uniform default, or bid/ask midpoint as the
market price. A midpoint is an order-entry reference only.

During a short read-model catch-up, a catalogue request without `ids` can get
the last `latestConfirmedTrades` array that the engine read for each market.
That array can lag the latest confirmed trade. An empty array then means that
no confirmed trade existed at that read. If a market on the page has no earlier
value, the request returns HTTP `503` with the problem type
`/errors/market-latest-trades-unavailable`. A request with `ids` returns that
response instead of earlier values. Retry the request later.
The app automatically retries HTTP `503` responses with type `/errors/market-latest-trades-unavailable` or `/errors/market-catalogue-unavailable`.

Price-history points expose `volumeSubunits` and `eventOrder`.
The opaque `eventOrder` value identifies canonical trade order.
The history read returns the latest applied history. It takes no source position.
Replace the complete selected-timeframe snapshot after a confirmed trade.
Do not merge live ticks into the retained series.
Use request generation to discard stale read responses.
Do not use response arrival order to choose the latest price.

Market metadata snapshots expose
`totalVolumeSubunits` and `totalLiquiditySubunits`.
The metadata field `totalLiquiditySubunits` is always zero. It does not report
bot funding, custody, or executable order-book depth.

Market creation does not accept a funding amount. Fund the market maker after
creation through the durable Cashu delivery API. Each funding payment requires
separate approval. You can fund the same market more than once. Funding does
not create a public market price. Use `latestConfirmedTrades` for that price.

## Real-time funding updates

A client that joins a market over the real-time feed receives a
`MarketFundingUpdated` message after a funding receipt commits. The message
contains `conditionId`, `ammBotBudgetSubunits`, and `fundingRevision`. It does
not report the active LMSR parameter or order-book depth.

The push is best effort. A replay can send the same revision again. The server
also sends the current committed funding observation when a client joins or
rejoins an outcome market. Clients must keep the newest revision. An older
catalogue response must not reduce a total learned from a newer live message.
The catalogue uses null for `fundingRevision` before the first payment.

## Real-time comment invalidation

The server sends `MarketCommentsChanged { conditionId, eventOrder }` to each
outcome group after it records a plain comment or an operator hides a comment.
This includes a plain comment that arrives after trade confirmation.
Delivery is best effort. An order with `nostrNote` sends no `MarketCommentsChanged`.
Read the comments again after `ConfirmedTradeRecorded`. Use
`latestConfirmedTrade.eventOrder` as `minimumEventOrder`.
Neither message proves that the comment snapshot is ready.
See [Refresh comments and price history](/technical/#refresh-comments-and-price-history)
for the bounded read and reconnect rules.

Native `market-watch` converts `MarketCommentsChanged` into a refreshed
`market.snapshot` trigger, even when market and order-book values do not change.
It does not forward the raw notification or its source position.
Use `refresh=true` when this trigger causes a comment read.

## Real-time lifecycle updates

`closed` means that trading has ended. It does not prove a winning outcome.
`finalOutcome` remains null until verified oracle evidence identifies the outcome.
Deadline closure alone supplies no winner. A later verified result sets
`finalOutcome` without reopening trading. `closedAt` keeps the first closure time.
A client that joins after resolution receives the current resolved state.
`MarketStatusChanged` also reports a verified result when `state` stays `closed`.

Portfolio clients can receive confirmed-trade and lifecycle messages through
`SetPortfolioValuationSubscriptions(conditionIds)`. This condition-only
subscription does not join an order book or return a snapshot. It replaces
the connection's set of at most 200 entries. Use an empty array to unsubscribe.
Resend the set after reconnecting. Read the Portfolio API to reconcile values;
notifications are best effort and can arrive before the updated values.

The catalogue's `deadline` can be omitted or null. This means that no deadline
is available. Do not substitute `createdAt` or treat the response as incomplete.
Use `state` as the lifecycle authority, including when no deadline is available.

A market's lifecycle state can change while a client is viewing it. A client subscribed to a market over the real-time feed receives a `MarketStatusChanged` push when the condition transitions state — for example from `open` to `closed` once an oracle attestation lands or the resolution deadline passes. The message carries the `conditionId`, the new `state` (`open` or `closed`), the `closedAt` timestamp once the market has closed, and the winning `finalOutcome` when one has been attested. The push reaches any client joined to one of the condition's per-outcome markets.

On market-detail pages, lifecycle push is a best-effort update while the client
is joined to that market's per-outcome group. Discovery pages should not join
every visible market only to receive lifecycle messages. The catalogue's
`state` field remains the source of truth. On connection, reconnection, startup,
or return from the background, read the current state from
`/api/v1/markets/query`. Do not rely on receiving every push. Use startup and
visibility reconciliation, not background polling, to recover missed updates.

## Public attestation evidence

`GET /api/v1/conditions/{conditionId}/attestation` requires no wallet or sign-in.
The response contains `conditionId`, `attestedOutcome`, `oracleWitness`,
`registeredAuthority`, and `attestationEvent`. It returns `404` when the market
does not exist, or when the market has no result and the mint showed no result
(`pending`) at its last status read. It returns HTTP `503` with the problem type
`/errors/oracle-attestation-unavailable` when no witness is available now: the
mint shows a result that the engine has not recorded yet, the stored result
differs from the mint record, or the mint status is unknown. Do not treat `503`
as "no result". Retry the request later.
An invalid condition identifier returns `400`.

`attestationEvent` is null when the result came from the mint record without a
kind-89 event. `oracleWitness` still verifies the result. Otherwise,
`attestationEvent` is the exact retained signed kind-89 event.
It contains `id`, `pubkey`, `createdAt`, `kind`, `tags`, `content`, and `sig`.
`kind` is the number `89`. `createdAt` preserves the NIP-01 `created_at` Unix time.
Preserve the exact tag order when restoring the signed event.
This read does not create a signature or confirm mint redemption.
Verify the registered oracle authority before using the event for a claim or
validating a companion explanation.

`POST /api/v1/markets/{conditionId}/oracle-attestation` submits a signed
kind-89 oracle attestation event for the market. The signed event
authenticates the request, so no NIP-98 header is necessary. The event must
verify against the registered oracle of the market. The engine sends the
oracle signature to the mint and returns `200` only after the mint recorded
the result. The mint record is the result of the market. The `200` response
has `result` set to `Closed`, `AlreadyClosed`, or `DuplicateReplay`. An event
that is not valid or does not verify returns `400`. A verified event with no
open market for its oracle returns `404`. HTTP `409` with the problem type
`/errors/oracle-attestation-conflict` means that the result of the market is
another outcome. HTTP `503` with the problem type
`/errors/oracle-attestation-unavailable` means that the mint did not record the
result yet, or the engine could not read the mint record. Retry the request
later.

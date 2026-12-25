---
title: 'Market maker funding'
description: 'What a funding payment buys, how it changes the quotes of the bot, and how a pending payment resumes.'
sidebar:
  order: 6
  label: 'Market funding'
---

The market-making bot posts buy and sell orders so that people can trade.
Funding gives the bot money to support those orders. Creating a market does
not fund the bot. Any user can add funding, including after market creation.

## Before you pay

Bot funding is **non-refundable**. It is a subsidy. It gives you no shares and
no right to withdraw, and you have no right to the money left when the market
closes. You earn only a [share of the bot's fees](#share-of-the-bots-fees).
Fund your own trading wallet instead if you want money available for your
trades.

Your payment stays allocated to the selected condition. The bot can use it
across that condition's outcomes, but not for another condition. For example,
Alpha, Beta, and Gamma can share one budget when they are outcomes of the
same event.

Review the amount and any fees before you confirm. The app shows amounts in
sats. Before it prepares a payment, the app checks that the amount remains at
or above the required minimum after applicable receive fees. Mint fees can
reduce the amount available to the bot. A completed payment does not
guarantee immediate liquidity or a fill for your next order. The bot also
depends on the supported mint being available.

For a new payment, the app and CLI compare the requested gross amount with
`botFundingCapMsat` from `GET /api/v1/markets/query`. This decimal string
gives the cap in msat. If the gross amount exceeds the cap, the wallet
prepares no proofs. The check excludes sender fees and does not deduct
receive fees. If the cap is unavailable, the payment can proceed.
If the gross amount exceeds the cap, `market fund begin` returns `market-funding-refused`.
`result` contains `conditionId`, `requestedAmountMsat` and `botFundingCapMsat`.

The check reserves no capacity. The server checks the net amount after
receive fees together with existing commitments. If the bot cap stops a
submitted payment, the payment stays pending until it ends as described in
[Add funding](#add-funding). Resuming it skips the client cap check.

If the engine refuses a payment before it admits it (`400`, `403 market-closed`
or `404`), the engine holds no payment, and no later answer comes. The app, the
CLI and the daemon keep such a payment as pending.

## Add funding

For an existing market, open its `LIQUIDITY` tab. Follow the payment steps
with funds from the supported mint. Wait for the app to confirm completion.
You can make more funding payments later. You do not need to be the creator.

After a credit, the engine sends `ResyncRequired` to the delivery owner on
the authenticated order hub. On this notice, connection or reconnection, the
app reads the pending delivery once. Only a matching `credited` status confirms
completion. A notice or a `received` status does not confirm credit.

If the payment stays pending, retry the same payment. A retry or reload
resumes the stored payment with the same token. Wait for the app to confirm
completion before you make another funding payment. Do not make a
second payment only because the first one is taking time. A second payment is
a separate, non-refundable subsidy.

If you spend the ecash of a pending payment elsewhere first, the engine can
reject the payment when the mint shows this. Until then, the payment stays
pending.

A payment can still be pending when the market has its verified result. If the
engine did not start to send it to the mint, the payment is rejected some time
later. If the engine started to send it, the payment is credited when the mint
shows that it accepted it. If the mint never accepted it, the payment can stay
pending. The engine does not take the ecash of a rejected payment. For what a
client can do then, see
[Market-funding delivery errors](/technical/protocol/atomic-swap/#market-funding-delivery-errors).

The app asks for the status of its pending payments when Portfolio opens or
becomes visible, at most 20 at a time. A rejected payment is a row with the
badge **Refused funding** in the **Closed** tab. Select **Take back** to swap
its unspent ecash back to your balance. The row shows the amount after the mint
fee. If the app cannot confirm the swap, select **Take back** again. It
continues the same swap. The CLI can also
[take the ecash of a rejected payment back](/technical/reference/payments/).
A new payment for this market can start when the ecash is back or was already
spent.

If recovery is incomplete or unavailable, that is different from insufficient
balance. Funds that are already ready in this wallet can be used without
waiting for remote recovery.

## What changes after funding

The bot uses an LMSR pricing strategy. Its first funding starts it from an
equal starting position across outcomes. You do not select an opening
probability when you fund it.

Later funding can increase the size of the bot's orders and change its buy
and sell prices, even without a trade. If an earlier bot trade is still
settling, new funding waits before it changes the strategy. New bot trades
pause during that wait.

Funding does not change the public market price. That price comes only from
the latest confirmed trade. Before the first trade, the app shows
**No trades yet** or an em dash. The prices of orders available now can differ
from the last trade price.

**Total funding** shows all confirmed funding after receive fees. Each new
payment adds to this total. Trading does not reduce it. It is not the money
left in the bot or the amount you can trade now. Use the current trade preview
to check whether your whole order can fill.

## Share of the bot's fees

The bot buys below its calculated price and sells above it. This difference is
the fee of the bot. A part of the fees belongs to the accounts that funded the
bot. The API calls it the **funder share**. It adds no charge to a trade.

- **Rate.** The rate is fixed when the market is registered. It is now 50% for
  a new market. `rateBps` gives the rate in basis points. The rest belongs to
  the operator. A market with no recorded rate pays no share.
- **Split.** Each confirmed bot trade is split in proportion to the funding of
  each account, after receive fees, that was active at the time of the trade.
  Later funding gets no part of the fees of earlier trades.
- **Rounding.** Each share is rounded down to a whole msat.

For example, the bot earns 1,000 sats of fees in a market with a rate of 50%.
The funders together get 500 sats. An account that supplied 20% of the funding
during all of these trades gets 100 sats.

The share does not depend on the winning outcome or on the profit of the bot.
The money comes only from what the bot of this market has left. If that cannot
cover all shares and a small reserve for mint fees, all shares of the market
decrease by the same ratio.

The share can grow until the market has a verified result and all bot trades
are final. Then you can cash it out. A market without a verified result pays no
share. The share belongs to the Nostr key that you used for the funding, so
keep a backup of that key.

### Cash out

Portfolio shows your share in each market as a position with the badge
**Liquidity**. It is in the **Active** tab while it can grow and in the **Closed**
tab when you can cash it out. Portfolio does not add it to the portfolio total.

Select **Cash out**. The full amount arrives as ecash of the bitCaster mint,
and the engine pays the mint fee. The payment is never automatic. The engine
pays each account once for each market.

If the app cannot confirm the payment, the row stays. Keep the wallet data in
this browser and select **Cash out** again. This continues the same payment and
does not pay twice.

### API

| Request                                                   | Authentication | Result                                                   |
| --------------------------------------------------------- | -------------- | -------------------------------------------------------- |
| `GET /api/v1/markets/{conditionId}/funder-share`          | none           | Rate, fees, and the total of all shares of the market    |
| `GET /api/v1/funder-shares/me`                            | NIP-98         | State and amount of your share in each market you funded |
| `POST /api/v1/markets/{conditionId}/funder-share/payment` | NIP-98         | Blind signatures for the outputs that your wallet sends  |

The public response names no account. In your own list, `state` is one of these:

- `accruing`: the share can still grow, or the engine cannot read the final
  amount now. `amountMsat` is the share so far.
- `payable`: you can cash out exactly `amountMsat`.
- `paid`: the engine paid `amountMsat`.
- `none`: the market ended and the amount is zero.

A client must obey these rules for a payment:

1. Make seed-derived blinded outputs for exactly `amountMsat`. Store the
   complete output plan before the first request.
2. After a lost response or a `202`, send the same outputs again.
3. Make and store a new plan only after `funder-share-new-outputs-required`.
   An earlier request can still be the one that pays, so keep every plan until
   a payment ends them (rule 4).
4. Verify each returned signature, and compare the outputs with your plans. If
   they are exactly one stored plan, store the ecash and end all plans. If not,
   the engine paid other outputs, even if some `B_` are in a plan. Then end all
   plans without ecash. If those outputs come from the same seed, a seed recovery
   finds the ecash.
5. Keep the stored plans after `funder-share-not-final` or
   `funder-share-nothing-payable`, even if the mint shows no signature for them.
   An earlier request can still pay. Send the newest plan again later. Only a
   verified payment ends the plans.

## Choose a budget

A larger budget can support more shares near the current prices. It also
commits more of your money without a refund. A smaller budget supports less
trading, and trades can move the bot's prices more quickly. Estimates of
order-book depth are not a promise of available liquidity.

If an order is too large to fill, try a smaller amount. Consider a subsidy
only when the preview says that more funding may help. Funding does not fix
every refusal, such as a price limit or an unavailable market.
It does not buy your shares. Review a new trade preview after funding.
Funding and trading are separate actions.

Disclosure shown before confirming funding:

> These funds become the market's initial liquidity and are not returned.

If the market resolves, the budget is expected to be spent paying traders who informed the price. What is left after the funder shares becomes operator income.

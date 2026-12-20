---
title: 'Orders: preparation, settlement, and recovery'
description: 'Order rules, wallet preparation, settlement confirmation, refunds, and what the matching engine can see.'
sidebar:
  order: 2
  label: 'Orders'
---

## Order rules

Choose a market, an outcome, and how many shares to buy or sell.
Review the quoted cost or sale proceeds and the separate fees before confirming.
The order cannot buy for more, or sell for less, than the trade value you accept.
Equal or better execution is allowed. If the current orders give a worse deal,
the whole order is refused. Review a fresh quote before confirming a new order.
The estimated last fill price describes the last match in your proposed order.
It is not a promise of the next orderbook midpoint.
The form checks your entered quantity and its fees. It warns when the current
orders cannot fill that quantity within your price limit. A maker can require
a minimum fill. If the same snapshot can fill a larger order within your limit,
the app and CLI may suggest trying more shares. The hint gives no specific
minimum and does not mean you need to add funds.
A preview does not reserve liquidity. Your order fills in full
within the limit or does not fill. It does not stay on the order book for later.
Markets can have two outcomes, such as Yes and No, or up to eight named
outcomes. You can fund your wallet through a Lightning invoice or with an
existing Cashu token from the supported mint. The app shows amounts in sats.
Small amounts can have decimal places. Compact balance and market summaries
show these digits in smaller text. The amount stays exact.

Check the selected outcome before confirming. In the example above, Alpha
means that Alpha wins. Not Alpha means that Beta or Gamma wins.

Submitting an order is not the same as completing a trade. The matching engine
finds matching orders. The Cashu mint then exchanges the authorized funds and
shares. The mint completes each settlement group as one operation. It does not
complete only one side of that exchange. This is what **atomic settlement** means.

## Before you confirm

Review the quantity, quoted trade value, and separate fees.
The engine refuses a trade that costs more, or pays less, than the trade value
you accepted. It also checks the accepted worst execution price.
These limits do not remove wallet preparation or refund fees.
Preparation can cost a fee even if no trade completes.

The trade preview has one **Fees** summary with a collapsed breakdown.
It shows one **Mint fee** row per asset. The **First-trade fee** row appears
only if confirmation requires a Participation Score purchase. The app includes
the purchase amount in the sats subtotal and the Buy total. It subtracts the
amount from gross Sell proceeds to show net proceeds. If prepaid Score covers
the order, the app omits the row. The preview does not show the capability
tariff as a separate fee.

Participation Score is an anti-spam fee. bitCaster charges a few sats of Score
when your order uses the order book. If your Score balance cannot cover the fee,
the app buys Score with ordinary sats from your wallet when you confirm.
The purchase can exceed the shortfall. Unused Score stays in your balance for
later orders. Score is not refundable. `bitcaster-cli score history` shows your recent Score changes,
including a penalty. See [Participation Score](/technical/architecture/trading-model/#participation-score)
for the charge and top-up rules.

To sell all your shares, keep some ordinary sats available for preparation
fees. The wallet can pay those fees with sats instead of reducing the shares
you sell. The sale proceeds cannot pay this fee because preparation comes first.

Both the web app and CLI use fill-or-kill (FOK) orders in this release. When the
engine accepts the order, the available matching orders must cover its full
quantity within the accepted trade-value and price limits. Otherwise, it cancels
the whole order.
It does not fill only part of your request or leave the rest waiting for a buyer
or seller. A matching decision still needs settlement confirmation. The app
shows the order as matched until settlement ends, then shows the final result.

Cancellation because the full quantity cannot match does not itself spend the
trade authorization or start a refund. If your wallet already prepared locked
funds, they can remain unavailable until the refund conditions are met.

The wallet keeps a completed preparation if the order fails. It does not undo
the preparation or refund its paid fees. Unused locked funds follow the normal
expiry and refund process. Recovery does not submit a new order automatically.

If the mint's preparation reply is missing, the wallet keeps the affected
funds reserved while it checks the result. An expired authorization or most
rejected retries do not prove that the first request failed. The wallet tries
the check again after an interval. The interval increases after each failed
try, up to 15 minutes. If the mint sends a wait time, the wallet obeys it.
If the mint refuses the same retry several times, the wallet stops the
automatic retries. The alert then shows the mint code and **Retry**. The funds
stay reserved.

Some mint refusals prove that the mint did not complete the preparation and
cannot complete it later. After such a refusal, the wallet checks the reserved
funds again. If the mint did not spend them, the wallet ends the order attempt
and makes the funds available again. It does not submit the order. If another
operation spent part of the funds, the wallet releases the remaining funds. If
the mint still processes a reserved input, the wallet waits.

While an earlier sell in a market prepares its funds, the app does not start
another sell in the same market. Wait until the earlier preparation finishes
or ends. The **Active trade progress** list shows it.

## If a trade is delayed

A lost connection does not prove that a trade failed. The mint may have
completed the exchange before your wallet received its reply. Do not create a
new order just to retry a trade whose result is still unknown.

Keep the same wallet and its local data. The wallet stores the submitted
operation and checks the existing result during recovery. A saved result
survives a server restart. Recovery of that same operation must not create
another trade.

Do not clear browser storage or delete the wallet's local records while an
operation is unresolved. Your recovery phrase does not reconstruct every
pending operation or refund record. See [wallet backup and recovery](/technical/reference/wallet-recovery/).

If settlement does not complete, the authorized funds can become refundable
after the authorization expires. A timeout alone does not make them available
to spend. The wallet must check the existing settlement and refund conditions.

Expiry reclaim unlocks the original asset. Regular ecash keeps its currency unit.
Conditional tokens keep their condition and outcome collection.
The mint's swap fee still applies. The protocol calls this operation `refund`.
The mint operator's discretionary compensation policy is separate.
See [market resolution](/technical/reference/resolution/).

The web app keeps wallet alerts until you dismiss them. One exception applies
when the wallet finishes an operation. Its alerts that say the order result is
uncertain or that funds recovery is pending then close. Use **Next** to read
more alerts without dismissing an unresolved alert. Use **First alerts** to
return to the start. Dismissing an alert does not stop recovery or delete funds.

An alert can show the code that the mint returned, for example
**Mint code: 11008**. If the mint refused an order preparation, the alert says
**Trade failed**, and the reserved funds, less any mint fee
already paid, are available again. If the
wallet stopped the automatic retries, the alert shows **Retry**. Select
**Retry** to send the check one more time.

The **Active trade progress** list shows operations that the wallet still needs
to finish. It survives a reload while the wallet data remains available.
Use **Refresh status** to check again. An unavailable status is not a failed
trade, and it stays in this list. A confirmed settlement can still need wallet
recovery. An operation leaves this active list when the wallet finishes its
work. After a confirmed trade, the list shows **Trade complete.** for a few
seconds before the trade leaves it. The list is not your completed-trade
history.

When bitCaster accepts an order but its settlement does not complete, or when
bitCaster ends the accepted order without a trade, the order leaves
**Active trade progress**. A separate **Trade failed** panel shows the market of
the order. bitCaster cancels an order only when it cannot fill the order within
the total that you accepted. The panel then says **The price or the available
shares changed after your preview, so nothing was traded.** A failure with
another known cause starts with that cause. A failure with no known cause
shows no reason.

Until the refund, the panel shows the locked amount and the time when the lock
ends. A buy locks sats, and a sell locks shares. For example: **1,250 sats are
locked until 2:05 PM. Then they return to this wallet, less mint fees.**
The wallet recovers the funds automatically while the app is open. After the
refund, the panel says **Your funds, less mint fees, were returned to this
wallet.** The failure stays after the refund
and after a reload until you dismiss it. If the settlement completes after
all, the failure leaves the panel. The failed-order notification in the
notification list shows the same lines.

Until the refund, the failure also shows **Retry**. **Retry** opens the trade
form of the market with the same outcome, side, and shares. The form gets a new
preview. Review it and confirm the order as usual. The wallet does not send the
order again by itself. The locked funds cannot pay for the new order. In the
notification list, **Retry** opens the market page first. After the refund,
**Retry** goes away. A failure because this wallet was used in another browser
or device at the same time shows no **Retry**, because a retry can fail in the
same way and charge the penalty again.

When bitCaster refuses the order request itself, the wallet alert
**Trade failed** shows the refusal and the market of the order.
A later cancellation does not hide a refusal that the wallet already received.
The alert also shows the locked funds and the time when the lock ends, and that
they were returned after the refund. The order does not
show in either list. When you select **Stop waiting**, leave the market, or change the
trade while the order waits between two attempts, that is not a failure. Until
its refund, the order shows in **Active trade progress** as **This order ended
without a trade.**, with the locked funds and the time when the lock ends.
Only its refund is still active. When the
list shows only such orders, it does not show **Refresh status**. If you stop while the wallet is sending an attempt, the result is
uncertain, and the order can still fill. The wallet then reads the status of
the order and does not send it again.

When a settlement fails because the same wallet was used in two places at the
same time, the panel shows the specific reason. If your wallet was used in another browser or device at
the same time, a Participation Score penalty was charged. If another order in
the same settlement failed, no penalty was charged for your order.
`bitcaster-cli score history` shows the penalty with the kind
`reused-output-penalty`.
See [Check for use in another browser](/technical/reference/wallet-recovery/#check-for-use-in-another-browser).

While the wallet finishes the trade that you just submitted, the trading panel
shows **Updating your wallet…**. This includes the refund of a failed trade.

When bitCaster reports that the settlement of your order is confirmed, the
wallet applies the result at once. Your balance, your positions, and the
Portfolio Funds tab then update. You do not need to reload the page. If the
result is not ready yet, the wallet checks again after short delays, then at
a longer interval.

Wallet preparation is separate from order acceptance. The progress list shows
which stage is confirmed. A prepared payment does not prove that the engine
accepted an order. A rejected order can still need funds recovery. An accepted
order is not a completed trade until settlement is confirmed.

During refund recovery, a valid response containing only some planned outputs
is not a completed refund. The wallet credits none of those outputs. If every
refund input is spent, it continues settlement reconciliation and retains the
recovery records until an exact result is verified. A complete response for a
replaced refund plan still halts recovery without crediting that plan.

## What the engine can see

Your wallet sends the ecash records, called proofs, that authorize this order.
The engine sees those proofs and their secrets. It does not receive your
recovery phrase, the private material needed to unlock the received outputs,
your refund key, or your other wallet proofs.

The engine can select only the outputs your wallet authorized. It cannot
redirect that value or extend the authorization. It can delay settlement,
which can keep the authorized funds unavailable until a refund becomes valid.

---
title: 'Futures'
description: 'Trade the price of a dollar or of ether in sats, and never lose more than you paid.'
sidebar:
  order: 7
---

**Futures** are markets on a price, such as the price of 1 US dollar in sats. Buy **Long** if you think the price will go up. Buy **Short** if you think it will go down. You can normally sell at any time while the market is open. Trading pauses close to an edge of the range, and in the last minute.

You pay the whole price when you buy. There are no margin calls, and you can never lose more than you paid.

bitCaster creates these markets. You cannot create one yourself.

## What a share pays

Each market has a price range. When the market ends, the final price decides what a share pays:

| Final price         | Long       | Short      |
| ------------------- | ---------- | ---------- |
| Top of the range    | 1,000 sats | 0 sats     |
| Middle of the range | 500 sats   | 500 sats   |
| Bottom of the range | 0 sats     | 1,000 sats |

In between, the payout moves in a straight line. The mint takes a small fee when you cash out.

## 10x, 5x and 1x

The number tells you how strongly a new position reacts to the price.

| Market | Range at the start           | When the price moves 1% |
| ------ | ---------------------------- | ----------------------- |
| 10x    | 10% below to 10% above       | about 10%               |
| 5x     | 20% below to 20% above       | about 5%                |
| 1x     | From zero to twice the price | about 1%                |

Say 1 US dollar costs 1,000 sats. The range of a new 10x market is then 900 to 1,100 sats, and a Long share costs about 500 sats. If the dollar rises to 1,050 sats, your share is worth about 750 sats. At 1,100 sats it is worth 1,000 sats. At 900 sats it is worth nothing.

## When a market ends

10x and 5x markets end on a Friday. 1x markets end on the last Friday of March, June, September or December. The time is always 15:00 UTC.

A market can also end early, when the price reaches the top or the bottom of its range. One side then pays 1,000 sats and the other side pays nothing. This **early end** is final, even if the price comes back a minute later. A new market around the new price usually opens within minutes.

To collect, open your [Portfolio](https://bitcaster.market/portfolio) and choose **Cash out**.

## Keep a 1x position for longer

The next 1x market opens four weeks before the current one ends. You can then choose **Move to the next market** in your portfolio. The app sells your shares and buys the next ones with the sats. In calm times this costs about 3 sats for each share, plus the mint's fees. You can also turn on the automatic move in Settings. It works while the app is open.

10x and 5x positions cannot move. Cash out and buy again in the new market.

## Whom you trade with

You always trade with bitCaster's market maker, so there is no order book. The amount on the screen is a preview. Your order gets the price from about one second after you send it. If the price has moved too far by then, the order is not filled and you keep your sats.

bitCaster also runs the oracle that measures the price. That is a conflict of interest. For this reason the rules for the final price are public and fixed before a market opens, and they leave nobody a choice. You still have to trust that the oracle follows them. You can check the method in [Numeric markets](/technical/architecture/numeric-markets/).

Dollars here are digital dollars (USDT and USDC), not bank dollars. In 2026 the difference was normally less than 0.2%. If digital dollars lose their value, the price follows them and not the bank dollar.

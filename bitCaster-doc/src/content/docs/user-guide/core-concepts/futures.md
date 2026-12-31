---
title: 'Futures'
description: 'Trade the price of a US dollar in sats, without margin calls.'
sidebar:
  order: 7
---

**Futures** are markets on a price, such as the price of 1 US dollar in sats. Buy **Long** if you think the price will go up, or **Short** if you think it will go down. You can normally sell until the market ends. Trading pauses close to an edge of the price range, and in the last minute.

You pay the whole price when you buy. There are no margin calls. You can lose everything you paid, including the fees, but not more.

Only bitCaster creates these markets.

## What a share pays

Each market has a price range. When the market ends, the final price decides what a share pays:

| Final price         | Long       | Short      |
| ------------------- | ---------- | ---------- |
| Top of the range    | 1,000 sats | 0 sats     |
| Middle of the range | 500 sats   | 500 sats   |
| Bottom of the range | 0 sats     | 1,000 sats |

In between, the payout follows the price in a straight line. The mint takes a small fee when you cash out.

## 10x, 5x and 1x

The number tells you how strongly a position reacts to the price when the market opens.

| Market | Range at the start           | When the price moves 1% |
| ------ | ---------------------------- | ----------------------- |
| 10x    | 10% below to 10% above       | about 10%               |
| 5x     | 20% below to 20% above       | about 5%                |
| 1x     | From zero to twice the price | about 1%                |

Say 1 US dollar costs 1,000 sats. The range of a new 10x market is then 900 to 1,100 sats, and a Long share costs about 500 sats. If the final price is 1,050 sats, your share pays 750 sats. At 1,100 sats it pays 1,000 sats. At 900 sats it pays nothing.

## When a market ends

10x and 5x markets end on a Friday. 1x markets end on the last Friday of March, June, September or December. The time is always 15:00 UTC.

A market can also end early, when the oracle measures a price at or beyond the top or the bottom of its range. A 1x market can only end early at the top. One side then pays 1,000 sats and the other side nothing. This **early end** is final, even if the price comes back. A new market around the new price normally follows.

To collect, open your [Portfolio](https://bitcaster.market/portfolio) and choose **Cash out**. This works shortly after the oracle publishes the result. Do it within 120 days after the scheduled end. After that, the mint may no longer pay.

## Keep a position for longer

The next market normally opens before the scheduled end of the current one: 24 hours before for 10x and 5x, and four weeks before for 1x. While both are open, you can choose **Move to the next market** in your portfolio. The app sells your shares, then tries to buy the next ones with the sats. A move can stop halfway. You then keep the sats from what was sold, and you can continue while both markets are open. In calm times this costs about 3 to 8 sats for each share, plus the mint's fees. It can cost more. For 1x, you can turn on the automatic move in Settings. The app then tries it for you while it is open.

After the end of a market, cash out and buy again in the new one.

## Whom you trade with

You always trade with bitCaster's market maker, so there is no order book. The amount on the screen is a preview. The real price comes from about a second or more after your order arrives. If the price has moved too far by then, the order is not filled. Your sats or shares come back within a few minutes, but a small fee can still apply. The number of shares in one order is limited.

bitCaster also runs the oracle that measures the price. That is a conflict of interest. For this reason the rules for the final price are public and fixed before a market opens. You still have to trust that the oracle follows them and publishes a result. Without a result, nobody can cash out. You can check the method in [Numeric markets](/technical/architecture/numeric-markets/).

Dollars here are digital dollars (USDT and USDC), not bank dollars. In our measurements in 2026, the difference was normally less than 0.2%. If digital dollars lose their value, the price follows them and not the bank dollar.

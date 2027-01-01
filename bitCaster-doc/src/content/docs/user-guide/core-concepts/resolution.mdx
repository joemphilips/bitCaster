---
title: 'Market Resolution'
description: 'Who decides the result of a market, how winners get paid, and what can go wrong.'
sidebar:
  order: 3
---

When an event is over, the market's **oracle** signs the result. The mint checks that signature. From then on each winning share can be exchanged for 1 sat, and losing shares are worth nothing. This is called resolution.

## Who decides

The oracle decides the result. Each market has a fixed oracle before trading starts. The market creator and the oracle can use different keys.

bitCaster reuses the oracle model of [Discreet Log Contracts (DLC)](https://www.dci.mit.edu/projects/discreet-log-contracts). The oracle announces an event in advance and signs exactly one result later. If it ever signs two different results for the same event, the mathematics exposes its private key.

Without the oracle's public key, you cannot check the outcome signature.
A valid signature shows which outcome the oracle key signed.
It does not prove who controls the key or whether the outcome is correct.
bitCaster does not rate oracles. You decide which oracles to trust.

### Check the oracle profile

The market header shows **Identity unknown** when the oracle has no Nostr profile.
Select the oracle in the header to open its profile page.
The page lists markets this user created. If the search finds markets where this user is the oracle and the creator used a different key, it lists those too.
You can also check the Nostr profile and recent notes when available.

Opening a profile asks your Nostr relays about that key. An optional profile indexer run by Primal adds the follower count, and the latest notes if your relays have none. The page for a new market can also ask the indexer about your own key. To stop these extra requests, turn off **Profile indexer** in the Nostr settings.

## Our approach to the oracle problem

Deciding what counts as the "correct answer" is known as the [oracle problem](https://chain.link/education-hub/oracle-problem). Polymarket hands it to [UMA's optimistic oracle](https://docs.uma.xyz/protocol-overview/how-does-umas-oracle-work), where a result can be disputed and is finally settled by a vote of token holders.

We think that hides the problem instead of solving it. Responsibility is spread across a governance process. Anyone who gathers enough voting power can steer a result. And beneath the vote sits one more layer, the stakers of the chain itself, whom most traders never think about.

In bitCaster, one oracle key signs the result for each market.

## From close to payout

A market closes when its oracle's result arrives or when its deadline passes, whichever comes first. If the deadline comes first, the market shows **Awaiting resolution** until the oracle reports. Then it shows **Resolved**.

To collect, open your [Portfolio](https://bitcaster.market/portfolio) and choose **Cash out** on a winning position. The CLI [claims your payouts on its own](/technical/reference/resolution/#using-the-cli) while it runs, even when the matching engine is down. You receive ordinary ecash. In the app, you can [withdraw bitcoin](/technical/reference/payments/) over Lightning or on-chain. Cash out within 120 days after the market's deadline. After that, the mint may no longer pay.

## If the oracle never reports

There is no automatic refund in this release. The mint operator may decide on a refund under its published policy, but a missed deadline guarantees nothing. Choosing a reliable oracle matters more than anything else on this page.

## Reporting a result yourself

If you created the market, open **Your Markets** on the [creator page](https://bitcaster.market/creator), choose **Close market**, and pick the winning outcome. A saved choice cannot be changed. See [Creating markets](/user-guide/core-concepts/creating-markets/).

## Further reading

[Reporting results and claiming payouts](/technical/reference/resolution/) has the precise rules, including the CLI commands.

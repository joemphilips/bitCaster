---
title: 'bitCaster 101'
description: 'What bitCaster is, what you can do with it, and what to know before your first trade.'
sidebar:
  order: 1
---

:::caution[Beta]
bitCaster is in beta. It uses real bitcoin, so start small.
:::

## What is bitCaster?

bitCaster is a prediction market built on [Bitcoin](https://bitcoin.org/) and [Cashu](https://cashu.space/). You buy and sell shares in the outcomes of real-world events: elections, sports, the weather, anything. If you turn out to be right, your shares pay out. If not, they pay nothing.

Your shares are [ecash tokens](/user-guide/core-concepts/conditional-tokens/). They sit in your own wallet, in your browser or the CLI, not on a server.

## What you can do

### Trade on a prediction market

For [deposits and withdrawals](/technical/reference/payments/), choose Ecash, Lightning or On-chain when available. Before you send bitcoin on-chain, check the minimum above the address. Smaller payments don’t count, even if they add up to the minimum. The app may detect a payment before its first confirmation and show the count as it rises. Each credit appears in the app’s notification bell. If you need to recover an on-chain deposit by quote ID, use `wallet onchain recover` in the CLI. The app has no recovery button for deposits.

Use the ecash in your wallet to take a position in a market. A position is an ecash token that can be exchanged for 1 sat, but only if a particular event happens. Buying and selling these tokens, at any price between 0 and 1,000 msats (1 sat), is what bitCaster is for. Start with the [open markets](https://bitcaster.market/markets).

### Trade futures

[Futures](/user-guide/core-concepts/futures/) are markets on whether a number goes up or down, such as the price of a dollar in sats. Choose **Long** or **Short**, at 1x, 5x or 10x. There are no margin calls, but you can lose everything you paid.

### Create a prediction market

Anyone can create a market on anything.

In essence, you write the question, name the possible outcomes, and describe how the result will be decided. You do it on the [creator page](https://bitcaster.market/creator). See [Creating markets](/user-guide/core-concepts/creating-markets/).

### Be the oracle

The oracle is the referee who announces what actually happened. **The market creator can also be its oracle.**

The risk that an oracle lies is an old one, known as the **oracle problem**, and nobody has solved it completely. On bitCaster the oracle cannot change after market creation. The oracle's key is tied to that person's identity on the web, so what keeps them honest is plain reputation.

That is why you should check for yourself, before you trade, whether a market's oracle deserves your trust.

We are considering an appeal process that could overturn an oracle's decision.

See [Market resolution](/user-guide/core-concepts/resolution/).

## Your wallet, your responsibility

Your tokens are just signed data stored in your browser. That lets you send and swap them freely, even outside bitCaster, and it keeps the risk of a data leak to a minimum. It also means nobody can reset a password for you.

Your bitCaster account pairs your Nostr key with your wallet. Your Nostr private key identifies you. The 12-word recovery phrase restores your funds and positions. It cannot restore your key. When you create an account, write down both or use an encrypted [passkey backup](/technical/reference/wallet-recovery/#passkey-backup). If you use a passkey, you can still write down both later in Settings.
Logging out removes your account and wallet from this browser, and only a backup can restore them.

## What you still have to trust

bitCaster removes a lot of trust, but not all of it.

- The mint: it holds the bitcoin behind your tokens, so you rely on it to honor withdrawals.
- The oracle: it decides the result. A valid signature shows who reported the result, not that it is true, and as described above, an oracle can lie.

Anyone who can use your passkey can restore its entire backup. Protect your passkey account and your devices.

## Identity

For now, bitCaster uses your [Nostr](https://en.wikipedia.org/wiki/Nostr) account as your identity. Your [bookmarks and notification settings](/technical/reference/web-app/#bookmarks-follows-and-web-push) go with your account. Your follows are public and shared with other Nostr clients. You choose which browsers receive notifications. We are considering other ways to sign in.

## Get started

Open [bitcaster.market](https://bitcaster.market/markets) and create an account. Back up your key and recovery phrase before you try a small trade. If you would rather use the command line or an AI agent, see [Trade through an AI agent](/user-guide/getting-started/ai-trading/).

Questions or ideas? Join our [Discord](https://discord.gg/sUWbTtqfXd). We never ask for your key or recovery phrase.

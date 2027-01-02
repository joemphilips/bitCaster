---
title: 'Market Chat'
description: 'Talk about a market, and how trade comments stand out as super chats.'
sidebar:
  order: 6
---

Each market has a chat. On a computer, the chat is directly below **Trade** on the market page. On a phone, open the **Chat** tab of the market page. Anyone can read it without signing in. To prevent spam, bitCaster requires a wallet and a minimum prepaid fee balance to send a message. The current minimum is 10 sats. Sending a message does not use it up. If you have less than 10 sats prepaid, the app automatically pays the difference from your wallet before sending the message. If your wallet cannot pay, the app asks you to top up first, as for an order. Prepaid fees are non-refundable.

Treat the chat as conversation, not as a record. It keeps only the newest 256 messages, and a server failure can lose about the last 30 seconds of messages. The chat stays open after the market closes, so you can still talk about the result.

## Super chats and Top traders' comments

When you trade, you can attach a comment to your order. The comment appears only after the order trades. It then shows in the chat as a super chat, with a buy or sell mark in the outcome's color and the amount that you traded. A larger trade gets a stronger color, so the people who put money behind their words stand out. **Top traders' comments** on the market page lists up to 100 comments by trade amount. Older comments with no recorded amount come last.

By default, bitCaster can also post your super chat to public Nostr relays after a confirmed fill. The note uses your Nostr key. It shows your comment, the market link, the side and the outcome. For a buy, it shows the most you agree to pay. For a sale, it shows the least you agree to receive. The note rounds this amount down to whole sats. The final trade value can be different.

To keep future comments in bitCaster only, turn off **Post super chats to Nostr** in **Settings** → **Profile and account** before you submit the order. The globe beside the comment shows this setting. The comment is still public in bitCaster. bitCaster keeps it permanently. You cannot delete it. If an operator hides it, a relay or a reader can still keep a copy of the note.

## Moderation

The operator of bitCaster moderates the chat. The operator's messages carry an **Operator** badge. The badge comes from the server, not from a profile name, and the list of operator keys is public. The operator can hide a message or a comment, pin up to 8 messages, and mute an account in every chat. A muted account can still trade, and its trade comments still appear.

The [market chat reference](/technical/reference/market-chat/) has the precise rules and limits.

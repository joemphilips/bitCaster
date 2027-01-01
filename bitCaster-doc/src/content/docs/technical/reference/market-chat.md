---
title: 'Market chat and comments'
description: 'The chat room of a market, the Score minimum, the send limits, super chats, Top comments, operator moderation, and the live updates.'
sidebar:
  order: 9
  label: 'Market chat'
---

Each registered market has one chat room. In a wide window, the market page shows the chat
directly below **Trade**. In a narrow window, the chat is the **Chat** tab of the page. The chat shows two kinds of entries in one timeline.
A regular message is plain text that a user sends to the room. A super chat is
a trade comment of an order with a confirmed fill. They follow different
rules: a super chat is permanent, and a regular message is best effort.

## Chat room

The room keeps the newest 256 regular messages and at most 8 pins. A newer
message pushes the oldest message out of the room. A pin stays when its message
leaves the room. The room stays open after the market closes. A condition with
no registered market has no room.

The room is best effort. A server fault can lose the messages, hides, and pins
of about the last 30 seconds. A hide that is lost in this way shows its message
again. A rare storage fault can start a room empty. Do not use the chat as a
record.

A message is public: its text, its author, its time, and its badge. A message
is not a signed Nostr event. bitCaster does not publish chat to Nostr relays.
The author is the account subject of the NIP-98 request: the signer public key
as 64 lowercase hexadecimal characters.

`GET /api/v1/markets/{conditionId}/chat` reads the room. It needs no
authentication. The response has `conditionId`, `messages` (the newest regular
messages, oldest first), `pins` (oldest pin first), and `operatorSubjects`. A
pinned message can also be in `messages`. A hidden message is never returned.
Super chats are not in this response. Read them from the comments endpoint.

Each message has `messageId`, `clientMessageId`, `authorSubject`, `text`,
`acceptedAt` (the server time when the room accepted it), and
`operatorBadge`.

## Send a message

`POST /api/v1/markets/{conditionId}/chat/messages` sends one message. It needs
NIP-98 authentication. The body is `{ "clientMessageId": ..., "text": ... }`
and has at most 4,096 bytes. A larger body gets `413` with no body.

The text has 1 to 280 Unicode code points. It has at least one character that
is not white space. It has no control character, such as a line break. The
server stores the text as sent. Show it as plain text, with no markup and no
link preview.

`clientMessageId` is a new random lowercase UUID for each message. A retry of
the same message uses the same value. A send with the `clientMessageId` of an
earlier accepted send of the same subject returns the earlier message and
changes nothing. This also applies when the text differs or the message is
hidden. The server keeps a `clientMessageId` while its message is in the room
or hidden, and for 90 seconds after the message leaves the room. A retry after
that time, or after a server fault, can add the message a second time.

### Score minimum

A send needs a Participation Score balance at or above the chat minimum. The
minimum is currently 10 Score. A send debits no Score. Chat never grants Score.
An operator subject also needs the minimum.

Below the minimum, the server answers `402` with the code
`market-chat-score-required`. The problem body has `minimumScore` and
`balance`. `balance` can be negative. Nothing is stored. Buy
`minimumScore - balance` Score, then send again with the same
`clientMessageId`. Each 1,000 msats buys one Score point. See
[Payment units](/technical/protocol/atomic-swap/#payment-units) and
[Participation Score](/technical/architecture/trading-model/#participation-score).
Score is not refundable.

The web app does this in the chat composer. On a `402`, it buys the missing
Score from the wallet, as the order form does. When the wallet cannot pay, it
opens the Score top-up first. Then it sends the same message again. Each
message buys Score at most once. A second `402` after the purchase stops the
send with an error and buys nothing more. A failed send keeps the text in the
composer. A retry of the same text uses the same `clientMessageId`. If the wallet or its
connected Nostr signer is missing, the account dialog opens. The text stays
in the composer. Send the message again after login.

`bitcaster-cli market chat send` does not buy Score. On a `402`, it prints
`minimumScore`, `balance`, and `clientMessageId`, and exits with code 1. See
[Market chat](/technical/reference/cli-setup/#market-chat) in the CLI
reference.

### Limits

The server checks a send in this order:

1. The limit for each caller address and the limit for each account subject.
2. The Score minimum.
3. The mute.
4. The limit for each room and the limit for all rooms.
5. The `clientMessageId`.

The limits of step 1 count every attempt, also a refused attempt and a retry.
The limits of step 4 count only the sends that pass steps 2 and 3. Thus keys
with no Score cannot fill a room.

| Limit | Current value |
| --- | --- |
| Each caller address | 2 attempts each second |
| Each account subject, over all rooms | 1 attempt each 3 seconds |
| Each room | 5 accepted messages each second |
| All rooms | 10 accepted messages each second |

These values can change. Above a limit, the server answers `429` with the code
`market-chat-rate-limited` and a `Retry-After` header in seconds. Nothing is
stored. Wait for `Retry-After`, then send again with the same
`clientMessageId`. A `402` attempt counts against the subject limit. Thus the
send after a Score purchase can get `429`. The web app then waits for
`Retry-After` and sends once more.

## Super chats

A trade comment is a signed Nostr kind-1 event that is attached to an order.
It becomes public only after the order has a confirmed fill. See
[Trade comments](/technical/reference/web-app/#trade-comments). The web app
shows each public comment in the chat timeline as a super chat. It merges super
chats and regular messages by server time: `trade.executedAt` of a super chat
and `acceptedAt` of a message. A comment with a `null` `trade` uses its signed
`createdAt`.

`tradeValueSubunits` is the trade value of the order of the comment, in msat.
It is the exact sum, over the confirmed fills of the order, of the quote
payment that the order paid (Buy) or received (Sell) at the price of each
fill. It excludes mint fees. It grows when the order fills again. It is absent
or `null` when the value is unknown, for example for an old comment.

The web app shows the amount in sats. When `trade.authorTrade` is known, it
also shows "Bought" for Buy or "Sold" for Sell with the traded token, for
example "Bought YES". A super chat has a bar in the outcome color of the
traded token. The tint of a super chat has five steps by amount: under 10
sats, 10 to 99, 100 to 999, 1,000 to 9,999, and 10,000 sats or more. A comment
with no amount shows no amount and no tint.

An author cannot delete a comment. An operator hide removes a comment from
every read. The matching engine keeps the comment text permanently.

## Top comments

`GET /api/v1/markets/{conditionId}/comments?sort=top` returns Top comments.
The list has at most 100 comments that are not hidden. It sorts them by
`tradeValueSubunits`, highest first, then by `createdAt`, newest first. A
comment with no `tradeValueSubunits` sorts last. Top comments rank the whole
comment history of the market, not only the newest 500 comments. After hides,
the list can have fewer than 100 comments. The default `sort=recent` returns
the recent comments, oldest first. Both reads accept `minimumEventOrder` and
`refresh`. See
[Refresh comments and price history](/technical/#refresh-comments-and-price-history).
The web app shows this list under **Top traders' comments** on the market
page, with the colors and the "Bought" or "Sold" of a super chat.

## Operator moderation

The operator of bitCaster moderates the chat with one or more operator
subjects. The room read lists them in `operatorSubjects`. The list is public
and can be empty. Use it only to select operator controls. The server
authorizes each operator request. The server sets `operatorBadge` from the
author subject, never from a profile name. The web app shows an **Operator**
badge on these messages.

Only an operator subject can send these NIP-98 requests:

| Action | Request |
| --- | --- |
| Hide a message | `POST /api/v1/markets/{conditionId}/chat/messages/{messageId}/hide` |
| Pin a message | `PUT /api/v1/markets/{conditionId}/chat/pins/{messageId}` |
| Unpin a message | `DELETE /api/v1/markets/{conditionId}/chat/pins/{messageId}` |
| Hide a comment | `POST /api/v1/markets/{conditionId}/comments/{commentId}/hide` |
| Mute or unmute | `POST /api/v1/market-chat/mutes` with `{ "subject": ..., "muted": true }` or `false` |

The mute request has a JSON body. The other requests have an empty body. The
server answers `204` when a mutation applies, and also when it leaves the state
as it is, such as a second hide.

A hide is final. No unhide exists. A hidden message leaves the room, its pins,
and every read at once. A pin of a hidden message changes nothing. A room has
at most 8 pins. A pin above this limit gets `409` with the code
`market-chat-pin-limit`. A hidden comment leaves every comments read, Top
comments included.

A mute applies to one account subject in every chat room. It refuses only chat
sends, with `403` and the code `market-chat-muted`. A muted subject can still
trade, and its trade comments still appear. The operator hides each comment
separately. A mute and a comment hide stay after a server restart. The hides
and pins of regular messages are room state, so a server fault can lose those
of about the last 30 seconds.

A mutation applies only when its NIP-98 `created_at` is newer than that of the
last applied mutation of the same target. The target of a hide, a pin, or an
unpin is one message or comment. The target of a mute or an unmute is one
account subject. An older or equal `created_at` gets `409` with the code
`market-chat-stale-mutation` and changes nothing. Thus a replay or a late retry
cannot undo a newer mutation. `created_at` has a resolution of one second.
Send a second mutation of the same target at least one second after the first.

The web app shows a **Moderate** menu to a signed-in operator subject. A chat
message has **Hide**, **Pin** or **Unpin**, and **Mute**. The menu has no
**Mute** on a message of the signed-in operator. **Mute** asks for one
confirmation. A super chat and an entry of **Top traders' comments** have
**Hide** only. The web app
has no unmute control. Use `bitcaster-cli market chat unmute <subject>` or
the REST request to unmute. The CLI has each operator action. See
[Market chat](/technical/reference/cli-setup/#market-chat) in the CLI
reference.

## Live updates

Use the public market hub. Invoke `JoinMarketChat(conditionId)`. The server
adds the connection to the chat group of the room and sends no snapshot. It
refuses an unregistered condition. After the join completes, read the room over
REST. `LeaveMarketChat(conditionId)` leaves the group. The outcome groups of
`JoinMarket` do not carry chat.

The server sends `MarketChatBatch` to the group at most once each second for
each room. A batch has these fields:

- `messages`: the messages that the room accepted since the previous batch,
  oldest first.
- `hiddenMessageIds`: the messages that an operator hid since the previous
  batch. Remove them.
- `pins`: the complete pins after the pin changes of the batch, oldest pin
  first, or `null` when the pins did not change.

Delivery is best effort. A batch can repeat a message that a REST read already
returned. Deduplicate by `messageId`. Keep each `hiddenMessageIds` value that
you receive after the join, and remove those messages from each REST read
result. The chat group does not survive a reconnect. Join again and read the
room again. A comment hide is not in a batch. The server sends
`MarketCommentsChanged` for it.

## Refusals

Each chat refusal has the problem type `/errors/{code}` and the code in
`code`. Nothing changes after a refusal.

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `market-chat-invalid-request` | A path value or the body is not valid, for example text that is not permitted. |
| 401 | none | The NIP-98 authentication is missing or not valid. |
| 402 | `market-chat-score-required` | The Score balance is below the minimum. The body has `minimumScore` and `balance`. |
| 403 | `market-chat-muted` | An operator muted the author. |
| 403 | `market-chat-operator-required` | The subject is not an operator subject. |
| 404 | `market-chat-market-not-found` | No market is registered for this condition. |
| 404 | `market-chat-message-not-found` | The room has no such message: it is not in the room, not pinned, and not hidden. |
| 404 | `market-comment-not-found` | The market has no such comment. |
| 409 | `market-chat-pin-limit` | The room has 8 pins. Unpin a message first. |
| 409 | `market-chat-stale-mutation` | The NIP-98 `created_at` is not newer than that of the last applied mutation of the same target. |
| 413 | none | The send body has more than 4,096 bytes. |
| 429 | `market-chat-rate-limited` | A chat limit refused the send. Retry after `Retry-After`. |
| 503 | `market-comments-unavailable` | A comment hide only: the comment view is rebuilding after an upgrade. Retry later. |

The room read and the comments read can also get `429` from the market-query
rate limit.

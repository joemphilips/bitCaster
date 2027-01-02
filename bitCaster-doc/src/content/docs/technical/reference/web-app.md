---
title: 'Web app: display rules and privacy'
description: 'How the web app derives prices and estimates, when comments appear, and which third parties it contacts.'
sidebar:
  order: 8
  label: 'Web app notes'
---

## Navigation

On a phone, a bar at the bottom has the markets, the search, a plus, the bell and your picture.
In a wide window, these parts are at the top, with a user menu beside your picture.
The plus is **New market**. It opens market creation. The first step asks
**What kind of market do you want to create?**

Your picture opens **My page**. It shows your profile, then your funds and positions.
The profile that other users see shows no funds. The address `/portfolio` opens My page.
A phone has no user menu. The gear on My page opens **Settings**.

**Settings** is a list. Each row opens one page: **Profile and account**, **Appearance**,
**Language**, **Notifications**, **Security** and **Wallet**. **Security** has the **Passkeys** page.
The list also has **Manage markets**, **Help**, **Discord**, and **Log in** or **Log out**.

The markets list has two views, **Predictions** and **Futures**. Futures has one row for each asset.
If the assets are in more than one category, you can filter them by **FX**, **Crypto** or **Commodities**.
A search lists Futures and Predictions together, without the two views. It finds a Futures asset
by its name, unit, category or leverage, such as `10x`. The app matches Futures itself.
The [text search of the API](/technical/reference/numeric-trading/#find-a-market) omits numeric markets.

In a narrow window, an open market has two actions at the bottom of its page, for example **YES** and **NO**
or **Long** and **Short**. A market with more outcomes has one **Trade** action.
Each action opens the order form as a sheet. On a touch screen, you slide to confirm an order.
The sheet closes when the engine accepts the order.
When the engine answers that the order ended without a trade, the sheet stays open and states the reason.
In the sheet, a slider sets the part of your position that you sell.
A Futures sale has the same slider in a wide window.

You state a purchase in sats. In Predictions, the app orders whole shares that those sats pay for,
fees included, and the confirm control names their price. The button below the amount changes the
input to shares, and the app keeps your choice on the device. A Futures purchase is always in sats.

## Prices and market status

Every market outcome has a corresponding token. For Futures, use `NumericMarketTick`. In Predictions, the public price comes
from the latest confirmed trade. Before the first confirmed trade, the market
has no price, so the app shows **No trades yet** or an em dash. Prices from
confirmed trades are shown as probabilities with one decimal place, such as
**53.3%**. A bid/ask midpoint is an order-entry reference only.

In Predictions, the market header shows **Awaiting resolution** after trading closes until
the engine has the verified result. Then it shows **Resolved** and the final
outcome. A closed trading status alone does not resolve a market. Market cards,
My page, the creator dashboard, and profile pages use the same two terms.

Futures charts show the stored index history and Predictions charts show recorded trades, with a line only for each primitive outcome that has traded.
During the first load, an unpriced binary or categorical chart uses the
**Price Chart** heading.

## Estimated position values

My page shows **Balance**, the sats that you can trade with, and **Total Value**,
which also counts your positions.

For Futures, My page shows the payout for HI or LO at the latest recorded
index, even if the reading is old. Each chart point uses the last reading at
or before that time. An open position without a reading has no estimate.
From the end of the market, My page uses the index that ended it.
If there is no final print, it uses the last reading at or before the end.
The result sets the payout from the end of the market once it is available.

For Predictions, My page uses confirmed trade prices to estimate position values. With two
outcomes, the latest trade on either outcome updates both estimates. The other
outcome uses 100% minus that price. For example, a latest Yes trade at 28%
gives a No estimate of 72%; a latest No trade at 72% gives a Yes estimate of 28%. With
three or more outcomes, a No position uses 100% minus its outcome's price. For example,
if B last traded at 28%, No B is estimated at 72% of its winning payout.
This estimate is not a guaranteed sale price. Use the Sell preview to check
what an order can receive.

A closed winning position shows its payout value, not profit. My page does
not report a profit amount or percentage because it does not have the purchase
cost for that position.

A position with the badge **Liquidity** is your
[share of the bot's fees](/technical/reference/market-funding/#share-of-the-bots-fees)
in a market that you funded. A row with the badge **Refused funding** is a
[payment that was not used](/technical/reference/market-funding/#add-funding).
**Total Value** includes neither of them.

A position without a usable price stays visible. Its value and
**Total Value** are unavailable, not zero. The app reports missing prices
separately from data that is still updating. Missing historical prices can
make the chart unavailable without hiding a valid current estimate.

My page shows the latest monitoring response. If the data is stale, one muted line reads “Portfolio data may be out of date.”
If monitoring fails while My page shows an earlier response, “Portfolio monitoring is unavailable.” replaces that line.

My page reads these estimates and the value chart with a signed request.
Without a Nostr login, My page sends no such request. It shows only the
wallet data in this browser and tells you to log in to see the values.

Activity shows each completed on-chain deposit credit separately.
For on-chain withdrawals, it shows `pending`, `completed` or `Failed`.
The withdrawal amount excludes fees and change.
Activity shows each credited Participation Score purchase as **Prepaid fee**.
Each entry has kind `score_purchase` and status `completed`.

## Log in

An account pairs a Nostr key with a wallet. The app saves both in one step.
It never creates a key or wallet without your consent.
If you cancel before you choose both parts, the app saves neither.
**Log in** in Settings, or in the user menu of a wide window, opens the account dialog.

You need both parts and a connected signer to trade, send chat messages,
create markets, bookmark markets or follow users. If any part is missing,
the same dialog opens. Deposits and top-ups also open it if this browser has no wallet.
The app does not resume the action when the dialog closes. Start the action again.
For a trade, review the new price preview before you confirm.

**Continue with Nostr** accepts a browser extension or a private key
(`nsec`, or `ncryptsec` with its passphrase). If this browser has no wallet,
choose **Restore Wallet** or **Create New Wallet**. These choices also apply
if an older version saved only your key.
You can also [start with your recovery phrase](/technical/reference/wallet-recovery/#open-your-wallet-in-a-new-browser).

For a new account, select **Create one** below the login methods.
The app generates the Nostr private key and the wallet recovery phrase separately.
It does not derive the key from the phrase.

- **Create account with passkey** saves an encrypted copy of the key and
  recovery phrase without showing them. If the save is incomplete, try
  again or manage the same key and phrase yourself.
- **Manage my keys myself** shows the key step first. The phrase step
  follows even if you select **Later**. You can copy each secret while
  it is hidden. Select **Show** to read it. This is the only method if
  the browser reports no passkey or PRF support.

To open an existing [passkey backup](/technical/reference/wallet-recovery/#restore-with-a-passkey),
select **Restore with passkey**, then **Use passkey**. For an extension backup, connect the same public key.

**Log out** deletes the local key, seed phrase, paired public key and local wallet data.
One dialog shows the [risks](/technical/reference/wallet-recovery/#log-out), such as a missing backup or an unfinished payment. You can always continue.
Only an unfinished passkey setup stops logout. Finish it or select **Cancel setup** first.
To use the wallet again in this browser, restore it with the phrase or a passkey.
If the extension selects another key, the app disconnects the signer and keeps the wallet.
**Reconnect** accepts only the key paired with this wallet. Use the extension or enter the matching `nsec`, or its `ncryptsec` with the passphrase.
To leave this account, select **Log out and use another account**.

With a browser extension, you can trade and chat, but you cannot create
markets yet. Market creation needs a Nostr private key in this browser,
because that key signs the market result. The **?** beside
**Log in with browser extension** states this limit.

## Bookmarks, follows and Web Push

Log in to bookmark a market or follow a creator on their profile. My page lists both.
The app, CLI and daemon use the same account bookmarks. They do not import old local or
Nostr bookmark lists. bitCaster does not publish bookmarks to Nostr. Old public bookmarks
can remain on relays. Following or unfollowing changes your public Nostr contact list (kind 3).
Other Nostr clients share this list. The app tries to import changes when you log in or change a follow.
Until the import succeeds, market creation notices use the last imported list.
Profiles show only the Nostr follower count.

Web Push can deliver notices even when the app is closed.
The following settings apply to every browser of the account. All three are on by default.

| Setting | Effect |
| --- | --- |
| **Bookmark markets I trade in** (`autoBookmark`) | The app and CLI request a bookmark when they receive order acceptance from the engine. No fill is necessary. |
| `resolutionNotices` | Get a notice when a bookmarked market has a verified result (`resolved`). The end of trading alone sends no such notice. For a bookmarked Futures market, get a notice when it ends (`ended`) and when the next market opens (`successor`). |
| `creationNotices` | Get a notice when a user you follow creates a market (`created`). The engine checks `creatorPubkey`. Acting only as the oracle does not qualify. |

If you remove a bookmark, the next accepted order in that market can add it again.
A failed bookmark request has no effect on the order.
At startup, if the wallet is ready and holds positions, the app sends their market IDs for a one-time
[bookmark backfill](/technical/#account-api). This tells the engine which markets you hold
even if you turn off automatic bookmarks. With the setting off, the engine adds none.

### Permission and installation

Enable Web Push separately in each browser while logged in. The app does not ask on your first visit.
It offers Web Push once per account in that browser after you bookmark a market or follow a user.
You can also enable it on the **Notifications** page of Settings. The app requests browser permission only when you opt in.
A previous browser permission for local alerts does not subscribe you.
Browser permission alone does not turn on Web Push. **Notifications in this browser** is on only when the browser allows notifications and this browser has a registration for the current account.
If the browser blocks notifications, change the permission in the browser settings.

On iOS, Web Push requires the installed app. Use **Share** → **Add to Home Screen**.
Open bitCaster from the Home Screen. On Android, use **Install app** when the browser
offers installation. The standalone app hides install guidance.

Delivery can be late or fail. The bell checks for recent notices even without Web Push.
It can still show saved `market_closed` notices. The app no longer adds them.
The bell also shows each [detected on-chain payment](/technical/reference/payments/#deposit) and each credit. Web Push sends neither.
The bell opens the list of notices in the groups **Today**, **Last 7 days** and **Earlier**.
On a phone, the list fills the screen. Its gear opens the **Notifications** page of Settings.

The Web Push JSON payload must specify `kind` and a `conditionId` of 64 lowercase hexadecimal digits.
`noticeId` must equal `{conditionId}-{kind}`. Otherwise the app shows a generic notice.
The `resolved` and `created` payloads include `title` and either `outcome` for `resolved` or `creatorName` for `created`.
The app limits each text field to 100 Unicode code points on one line. If either field is missing, the app shows a generic notice.
Futures notices include `feed` and `slot`. Only `ended` includes `reason`, which can be null.
Only `successor` includes `previousEndsAt` in Web Push and the catch-up read.
It gives the scheduled end of the previous market or null if that market had ended when the notice occurred.
Trading stops one minute before that time, or when the market ends early. A move must finish before then.
The link in a push notice points to `/markets/{conditionId}`. While a position can still move, a `successor` notice opens My page. An invalid notice opens the home page.
The service worker displays the notice without accessing your wallet.

### Notification privacy

Web Push shows only public facts in the app language. It never shows your position,
amount or personal result. To hide notice text on the lock screen, use your phone's
notification settings. The in-app bell reads market titles and creator names separately.

Only your account can read its lists and settings through the API.
The matching engine keeps readable records of your bookmarks, follows, settings,
backfill status and push registrations. These records cannot authorize spending.
A registration includes the browser's `endpoint`, `p256dh` and `auth`.
Keep these values private. Ending a registration
stops delivery but does not erase its record. The push service sees the engine
address, endpoint, time and message size. Web Push encrypts the message content.

The **Notifications** page of Settings can stop delivery to this browser or all browsers. Logout asks the engine to end this browser's registration and unsubscribes the browser.
Other browsers keep their registrations. A notice already in transit can still appear.
Logout clears account and wallet notices from the bell.
Losing access to the signing extension does not end the registration.

## Trade comments

You can add a comment to a FOK order. The app removes spaces at each end.
The limit is 280 UTF-16 code units. A longer comment blocks the order.
After a confirmed fill, the comment is public in bitCaster.
By default, the app also prepares a [super chat note](/technical/protocol/atomic-swap/#super-chat-notes)
in the app language. A browser extension can ask for two signatures.
The setting at the time of signature applies to that order.
A public comment also appears in the market chat as a super chat, with the
trade amount of its order. **Top traders' comments** lists the comments by
that amount, the largest first. In a wide window, the chat is directly below
**Trade**. In a narrow window, it is the **Chat** tab of the market page. See
[Market chat and comments](/technical/reference/market-chat/).

## Oracle profile pages

Select the oracle at the end of the **Overview** of a market to open its profile page. The page
gets the banner, name, description and follow count from the selected
Nostr relays. It gets the picture from bitCaster.
The creator and the oracle can have different Nostr IDs.
**Markets as oracle** lists only markets where this user is the oracle and
the creator used a different key. The page hides this section if the list is empty.
It then lists markets this user created and the latest notes. A NIP-05
address appears only when its domain confirms that the address belongs to
this key.

The page also shows the X, GitHub, Mastodon and Bluesky accounts that the user
linked to this key (NIP-39). When the page opens, the browser looks for the
user's Nostr ID in the post or gist behind each link, for at most 10 links. An
account appears only when the ID is there. After a check passes, the app does not
repeat it until you close the tab. An account that appears shows that one person
controls both accounts. It does not show that the person is honest.

On **My page**, you can edit your Nostr profile.
To link an X or GitHub account, select **Link an account**, publish the text on that
platform and paste the link. The app looks for the text before it asks for a signature.
The link is public. If you unlink an account, the post stays on the platform.
**My page** lists every account that you linked. The accounts with a check icon are
the ones that other users see. A relay that does not answer does not stop a change if
another relay returns your list: the new list then replaces the list on both relays.
**Manage markets**, in Settings and in the user menu, opens the creator dashboard.
If an older version saved only your Nostr key, the user menu of a wide window can show **No wallet yet**.

On another user's page, **Contact on Nostr** opens a menu:

- **View on the web** opens the profile on `njump.me` in a new tab. It needs no
  Nostr app and no account. `njump.me` gets the Nostr ID and your IP address
  only when you select this row.
- **Open in a Nostr app** is a NIP-21 `nostr:` link. If your device has no
  Nostr app, the browser can show an empty window.
- **Copy Nostr ID** copies the ID. The copy control beside the ID does the same.

An optional profile indexer, the Primal cache service, adds the follower
count and the date when the indexer first saw activity for this key. The page
names Primal as the source of these values. This date does not prove the age
of the key. If the indexer does not answer, the page does not show these
values.

Many users publish their notes only on relays that you did not select. If the
selected relays have no note of this key, the page asks the indexer for the
latest notes. The browser checks the signature of each note. To stop all
requests to the indexer, turn off **Profile indexer** on the **Profile and account** page of Settings.

The selected relays also receive the key of each profile that you open.
The bitCaster engine also receives the key to list the markets created by it.
Primal runs one of the default relays. On this page, the setting stops only
the indexer requests. The browser contacts the hosts for the banner,
the NIP-05 check and the check of linked accounts directly. The hosts for linked
accounts are `publish.x.com`, `api.github.com`, `public.api.bsky.app` and the
Mastodon server of the account. The relays, the indexer and
these hosts see your IP address and the profile that you open. A long
history and real followers help you judge the identity. They do not prove
that a result is true.

When you open the market creation page with a Nostr key in the browser, the app
reads your own profile, follow list and latest notes from the selected relays.
If the relays return no note, the app also asks the profile indexer. The review
step shows a warning if the indexer has no note either. If no relay answers, or
if the indexer does not answer, there is no warning. If **Profile indexer** is
off, the app does not ask the indexer, and the warning needs an answer from
every selected relay. Before the app shows the warning, the browser also checks
the accounts that you linked. If one passes, or if its host does not answer,
there is no warning. You can link an X or GitHub account from the warning. The
warning does not stop the creation.

## Nostr profile pictures and relays

bitCaster supplies names and pictures for comments, chat, charts and the oracle of a market.
The relay selection and **Profile indexer** do not affect these requests.
bitCaster sees your IP address and the requested keys. The browser does not
contact picture hosts or relays for these requests. While a profile loads, the
app shows a neutral placeholder. If the profile has no picture or the picture
fails to load, the app shows the key's default icon. A short npub replaces a
missing name.

While your own profile reloads, the app shows your cached picture.
When the app generates a key for a new account, it tries to publish the key's
default icon as the Nostr profile picture if no profile exists.

Choose **Choose image**, or drop one image into the picture area. JPEG, PNG, and
WebP files can contain up to 5 MiB and 16 million pixels. The browser reduces each
side to at most 1024 pixels and re-encodes the image without its original metadata.
The browser sends the picture and your signed upload authorization to bitCaster.
bitCaster forwards them to the operator's Blossom server.
The picture is public on the Blossom server as soon as the upload finishes, even before you save your profile.
**Save profile** publishes the picture URL in your profile.
You can still enter an existing HTTPS image URL instead.
Your profile card also shows a PNG, JPEG, GIF, WebP, or SVG picture that the profile
embeds as a `data:` URI. Other `data:` content does not appear.

The card, the editor, and **Save profile** read your profile from the selected
relays, from the profile index relay `wss://purplepag.es`, and from up to four
write relays of your NIP-65 relay list. The newest signed profile is the edit base.
A relay that does not answer does not stop an edit. If no relay returns a profile
and a relay does not answer, the editor shows a warning: a save replaces a profile
that only that relay holds. If no relay answers, you cannot edit the profile.
Turn off **Profile indexer** on the **Profile and account** page of Settings to stop the index relay read.
If a read or signature request fails, your draft stays available.
A relay rejection and a missing acknowledgement are different results; a missing
acknowledgement does not prove rejection.
If publication succeeds but local retention fails, the app reports both facts.
After a successful durable save, this client preserves that metadata when a
later relay reply is older. This does not prevent concurrent edits on other devices.
Profile names and NIP-05 address claims are not proof of identity.
The app publishes to your saved relays. After a save, the app and CLI also
send the signed profile to bitCaster. An empty relay list is an
explicit opt-out from Nostr relay traffic: the app then reads no index relay and no
relay list, and it uses no fallback relays.

## Switch between environments

When configured, the Settings list and the user menu include **Go to testnet** or **Go to mainnet**.
The link opens the other environment in a new tab. It does not transfer your
wallet, keys, login state, or backups. Each environment keeps its own browser
state. If no destination is configured, neither has an environment link.

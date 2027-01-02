# English and Japanese terminology

Use this table for public documentation and app copy. Keep wire values and code
identifiers unchanged. Choose the term for the action being described.

This table is the mapping between the English and Japanese text. Add a row
before you use a new product term in either language. Add a column when the
site gets another language.

| Concept                                                       | English               | Japanese                   |
| ------------------------------------------------------------- | --------------------- | -------------------------- |
| Determine a market's result                                   | resolution            | 結果判定                   |
| Rules used to determine the result                            | resolution criteria   | 結果判定基準               |
| Market state after trading closes, before the verified result | Awaiting resolution   | 結果判定待ち               |
| Market state after the verified result                        | Resolved              | 結果判定済み               |
| Complete a trade's exchange of assets                         | settlement            | 決済                       |
| Pay an amount                                                 | payment               | 支払い                     |
| Receive a payout                                              | claim payout          | 報酬受取                   |
| Own page with the profile, the funds and the positions        | My page               | マイページ                 |
| Winning portfolio position                                    | Won                   | 当たり😋                   |
| Losing portfolio position                                     | Lost                  | ハズレ😭                   |
| Unit for a count of shares                                    | shares                | 枚                         |
| Prepaid anti-spam fee in the app and user guide               | prepaid fee           | 前払い手数料               |
| Release stage of the product                                  | beta                  | ベータ版                   |
| The product category                                          | prediction market     | 予測市場                   |
| One question that people trade on                             | market                | マーケット                 |
| Token that pays out if its outcome wins                       | share                 | シェア                     |
| Token type behind a share                                     | conditional token     | コンディショナルトークン   |
| The shares that a wallet holds in a market                    | position              | ポジション                 |
| Party that signs a market's result                            | oracle                | オラクル                   |
| The unsolved risk that an oracle lies                         | oracle problem        | オラクル問題               |
| Service that issues and redeems tokens                        | mint                  | ミント                     |
| Service that matches orders                                   | matching engine       | マッチングエンジン         |
| List of open orders in a market                               | order book            | 注文板                     |
| An order is matched                                           | fill                  | 約定                       |
| Move bitcoin into the wallet                                  | deposit               | 入金                       |
| Move bitcoin out of the wallet                                | withdraw              | 出金                       |
| Use a Bitcoin transaction for a payment                       | on-chain              | オンチェーン               |
| Mint record for a deposit                                     | mint quote            | 入金の見積もり             |
| Mint record for a withdrawal                                  | melt quote            | 出金の見積もり             |
| Maximum amount set aside for the network fee                  | fee reserve           | 手数料の確保分             |
| Amount charged for an action                                  | fee                   | 手数料                     |
| Bot that quotes both sides of a market                        | market maker          | マーケットメーカー         |
| Non-refundable budget given to the market maker               | funding               | 資金提供                   |
| Depth available to trade against                              | liquidity             | 流動性                     |
| Part of the market maker's fees that its funders earn         | share of the fees     | 手数料の分配               |
| Portfolio badge for that part                                 | Liquidity             | 流動性提供                 |
| The daemon's record of each proof that it can spend           | custody record        | カストディ記録             |
| Live conversation of one market                               | market chat           | チャット                   |
| Trade comment shown in the market chat with its trade amount  | super chat            | スーパーチャット           |
| Public Nostr note for an order comment                        | super chat note       | スーパーチャットのノート   |
| Trade comments ranked by trade amount                         | Top comments          | トップコメント             |
| Market page section that shows Top comments                   | Top traders' comments | トップトレーダーのコメント |
| Section with the markets on real-world events                 | Predictions           | 予測                       |
| Section with the markets on a number, such as a price         | Futures               | 先物                       |
| Position that gains when the price rises                      | Long                  | Long                       |
| Position that gains when the price falls                      | Short                 | Short                      |
| How strongly a new position reacts to the price               | leverage              | レバレッジ                 |
| Price that the oracle calculates from several exchanges       | index                 | インデックス               |
| End of a market because the price reached its range edge      | early end             | 早期終了                   |
| Sell in one market and buy in the next one                    | extend a position     | ポジションを継続する       |
| Market type that combines several markets                     | combinatorial         | 多次元                     |
| Party that runs bitCaster and moderates the market chat       | operator              | 運営者                     |
| One-time dialog that shows a new secret for backup            | backup dialog         | バックアップダイアログ     |
| One encrypted copy per passkey (phrase and local Nostr key)   | passkey backup        | パスキーバックアップ       |
| Save the backup to finish passkey setup                       | Save backup           | バックアップを保存         |
| Stop unfinished passkey setup                                 | Cancel setup          | 設定を中止                 |
| Check the backup without changing anything                    | Test restore          | 復元をテスト               |

Do not replace settlement terms with resolution terms. Keep the result text
available to assistive technology. Do not use an emoji as the only result cue.
When changing a losing-position label, retain the warning that token deletion
is irreversible.

Use prepaid fee in English and 前払い手数料 in Japanese in the app and user guide. Each
trade uses a little of it, so do not call it a fee of the first trade.
Keep Participation Score in both languages in the technical reference and CLI.
There, use Score as the short form after the first use. Do not use Engine Score.
Use Score deposit in English and Score のデポジット in Japanese for the Score that a
Futures order needs in addition to its tariff.

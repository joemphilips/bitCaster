---
title: 数値マーケットの取引
description: 数値マーケットの検索、インデックスの購読、HI と LO の売買、価格決定の記録の検証、ポジションの継続と換金の手順。
sidebar:
  order: 10
---

商品の概要は[先物](/ja/user-guide/core-concepts/futures/)、インデックス、ノックアウト、払い出しの規則は[数値マーケット](/ja/technical/architecture/numeric-markets/)を参照してください。
例では [bitcaster-cli](/ja/technical/reference/cli-setup/) を使います。
`cid` に選んだ条件 ID を、`oid` にマッチングエンジンから返された注文 ID を設定します。
例の指値は単位を示すためのものです。署名する前に自分で指値を決めてください。

## マーケットを探す

```sh
bitcaster-cli market list --numeric only --state Open --limit 20
```

`GET /api/v1/markets/query?numeric=only&state=Open` を使います。
既定は `numeric=exclude` です。`include` は両方の種類、`only` は数値マーケットだけを返します。
`state` は `Open`（既定）、`Closed`、`All` から選びます。
`page_size` は 1〜50（既定は 20）です。次のページでは同じ絞り込み条件で `nextCursor` を `cursor` に渡します。
テキスト検索と `GET /api/v1/market-tags` には数値マーケットが含まれません。

条件 ID が分かっている場合は `GET /api/v1/markets/query?numeric=only&state=All&ids={conditionId}` を使います。
`ids` にはカンマ区切りで最大 100 件を指定できます。取引開始前のマーケットも取得できます。
ID を指定するときも `numeric` を明示します。`markets[]` から `conditionId` が一致する項目を選びます。
カタログ、ハブ、ミントには接尾辞のない条件 ID を使います。小文字の 16 進数 64 桁です。

`numeric` の `feed`、`slot`、`generation`、`lower`、`upper`、`precision`、`unit`、`endsAt`、`oraclePubkey`、`oracleEventId` を読みます。
`GET /api/v1/markets/{conditionId}/registration` は価格を含まない登録情報を返します。
404 は未登録を意味します。それ以外のエラーでは登録の有無は分かりません。
取引前にミントの条件を検証し、`requireNumericRegistrationOfMint` で登録情報と照合します。
一致しなければ取引を中止します。カタログの項目は `readNumericMarketEntry` で検証します。
`outcomes` の順序（`HI`、`LO`）と `divisibility = 1000000` を確認します。

## 状態と履歴を読む

変化する情報は `numericStatus` から取得します。未知のキーは無視します。

| フィールド | クライアントの処理 |
| --- | --- |
| `currentConditionId` | 同じ系列で流動性のある取引中のマーケットのうち、終了予定日時が最も遅いものを参照します。null や同じ ID の場合もあります。 |
| `index` | `value` は上下限と同じ単位、`readingTime` は Unix 時刻のミリ秒値です。直近 1 秒に有効な読み取りがなければ null です。終了後もフィードは続くことがあります。 |
| `end` | 初めて null 以外の値が届いたら、`reason`、`endedAt`、`print` をまとめて保持し、注文を止めます。 |
| `resultValue` | ゼロも含め、最初に届いた整数を保持します。換金前にミントで検証します。 |

終了情報か結果のどちらかがあれば `state` は `closed` です。結果が先に届き、`closedAt` がまだ null の場合もあります。
`open` でも流動性がないときや `endsAt` を過ぎた後は注文を拒否されることがあります。
`finalOutcome` は常に null です。`latestConfirmedTrades` と `price-history` の `outcomes` 配列は空です。

`GET /api/v1/markets/{conditionId}/index-history?timeframe=7d` または `getMarketIndexHistory` を使います。
期間は `1h`、`24h`、`7d`（既定）、`30d`、`all`（200 日）から選びます。
履歴は作成前から始まることがあり、マーケットの停止時点または現在までを含みます。
サンプルは 5 分ごとに最大 1 件です。最新のサンプルからさかのぼり、500 件以内に収まる最小の間隔 `k` で抽出します。
`conditionId`、`feed`、時刻順の `points[]` を読みます。`time` は Unix 時刻のミリ秒値、`index` は上下限と同じ単位です。
400 では ID または期間を修正し、404 では数値マーケットの ID を確認します。503 では時間を置いて再試行します。
この履歴だけでは、最初に上下限に達したプリントを特定できません。

## インデックスをリアルタイムで購読する

SignalR の `/hubs/market` で両方のハンドラーを登録してから `JoinNumericMarket(conditionId)` を呼びます。
`JoinMarket` は数値条件を拒否します。CLI の `market watch` は数値マーケットの条件 ID を直接指定すると `watch-numeric-market` を返します。ブックマーク内の数値マーケットは購読対象から除外します。
`numeric-market-no-book` が返ったら `order book` の代わりにプレビューを使います。
再度参加すると最新の状態が届きます。再接続後は参加し直し、離脱時は `LeaveNumericMarket(conditionId)` を呼びます。

- `NumericMarketStatusChanged` は `conditionId` と `numericStatus` 全体を含みます。
  参加時、終了時、結果の取得時、系列の現行マーケットが変わったときに届きます。重複して届いても取得済みの終了情報と結果は保持します。
- `NumericMarketTick` は、取引中で直近 1 秒に読み取りがあれば参加時に届き、その後は約 1 秒ごとに届きます。
  `conditionId`、`readingNumber`、`readingTime`（Unix 時刻のミリ秒値）、`index` を読みます。
  `hiBuy`、`hiSell`、`loBuy`、`loSell` は 1 枚のプレビュー価格（msat）です。
  null は該当するインデックスまたは価格がないことを示します。その値の表示を消します。
  同じ条件で読み取り番号が小さくなったら無視します。同じ番号でも取引で価格が変わるため受け入れます。

配信は保証されません。3 秒間ティックが届かなければ価格を消し、カタログの該当項目を 1 回取得します。
ティックか終了情報が届くまで 1 分ごとに再取得します。終了が分かったら停止します。
終了したマーケットにはティックが届きません。`mergeNumericMarket` でメッセージの到着順の違いを処理し、終了状態を優先します。

## 取引をプレビューする

`marketId` は `{conditionId}-HI` または `{conditionId}-LO`、`tokenSide` は `Outcome` です。
両ルートで `Buy` と `Sell` を使えます。補集合も注文板もありません。
`POST /api/v1/orders/preview` の NIP-98 認証は任意です。本文の上限は 16 KiB です。
次は 1 枚分の例です。条件 ID を置き換えてください。

```json
{
  "marketId": "{conditionId}-HI",
  "tokenSide": "Outcome",
  "side": "Buy",
  "price": 510000,
  "faceAmountSubunits": 1000000
}
```

```sh
bitcaster-cli order preview --market "${cid}-HI" --side Buy --price 510000 --amount-msat 1000000
```

`faceAmountSubunits` と `--amount-msat` は額面です。1,000,000 msat の正の倍数で、上限は 100,000,000,000,000 msat です。
`price` は 1 枚あたり 1〜999,999 msat の指値です。買いでは上限、売りでは下限です。
`--price` を省くと、CLI のプレビューでは価格を調べるために買いに 999,999、売りに 1 を使います。

`previewNumericOrder` で `PreviewNumericOrderResponse` を読みます。
`fullFillAvailable` が true になるには `numeric.refusal` が null で、価格が指値の範囲内にある必要があります。
`reason = fillable` なら条件を満たします。`price_limit` なら待つか指値を再検討します。
どちらも価格を返します。拒否の場合は価格も支払い額も null です。

- `worstPrice`、`averagePrice`、`projectedFinalPrice` は同じ値です。`priceDenominator` は 1,000,000 です。
  `quotePaymentSubunits` は枚数と `worstPrice` の積で、手数料を含みません。
- `numeric` には `readingNumber`、`readingTime`（Unix 時刻のミリ秒値）、`readingIndex`、`carryRatePpm`、`parameterRevision` が入ります。
  使える読み取りがなければこれらは null です。`previewRevision` は表示用の識別子で、内容を解釈しません。
- `numeric.maxFaceAmountSubunits` はそのトークンと売買方向で現在許される最大額面です。
  ゼロは注文可能な枚数がないこと、null は未計算を示します。上下限付近では、実際より小さい値が返ることがあります。

プレビューは使用可能な最新の読み取りを使います。`currentLatestTradePrice` は null、`subsidyMayHelp` は false です。
プレビューでは何も確保しません。注文時に拒否されたり、別の価格が付いたりすることがあります。

## 承認して注文する

`order fee-preview` が返す `result.request`、`result.feeFacts`、`result.purchaseScore` を確認します。
先物の注文には、料金に加えて [Score のデポジット](/ja/technical/architecture/trading-model/#participation-score)が必要です。1 枚につき 2.5 Score（端数切り上げ）で、最低 100 Score です。
ロール以外の注文で Score が有効な場合、残高が不足するとデーモンは注文の送信前に Score を購入します。
購入後の目標残高は、必要な残高に 20 Score を加えた額です。1 ポイントは 1 sat です。
承認した `purchaseScore` が購入の上限です。この値がない場合は購入できません。
不足額が上限を超える場合は、もう一度 `order fee-preview` を実行します。
約定しなくても購入が成立することがあります。送信成功時は `result.participationScore`、最近の購入履歴は `bitcaster-cli score history` で確認します。

ファイルを使う売買の例は、Windows 以外の対応環境で実行してください。
手数料のプレビューに成功したら、返された JSON を変更せずに通常ファイルに保存します。注文時には同じ引数を使います。

```sh
bitcaster-cli order fee-preview --market "${cid}-HI" --outcome HI --side Buy --price 510000 --amount-msat 1000000 > buy.json
```

承認後に 1 回送信します。

```sh
bitcaster-cli order submit --market "${cid}-HI" --outcome HI --side Buy --price 510000 --amount-msat 1000000 --fee-consent-file buy.json
```

明示した指値は変わりません。`--price` を省くと、`buildNumericTradeTicket` はプレビュー価格に対し、買いでは 5,000 msat を足し、売りでは 5,000 msat を引きます。
指値は 1〜999,999 に収めます。送信時は承認した指値を使います。
`fee-consent-required` または `fee-consent-mismatch` なら手数料を再度プレビューして確認します。
`order-not-executable` なら公開プレビューを再確認します。
`insufficient-funds` なら `requiredMsat` と `availableMsat` を比べ、枚数を減らして再検討します。

HTTP では `POST /api/v1/{marketId}/orders` に NIP-98 で署名します。本文の上限は 400,000 バイトです。
`comment: null` を送り、`nostrNote` と `nostrNoteDeletion` は省きます。
`settlementCapabilityAdmission` に `stageIdempotencyKey`、`clientOrderId`、ルートに一致する `marketId`、`orderIntent`、`artifact` を指定します。
`artifact` は秘密にしてください。正規化した JSON を最大 262,144 バイトまで Base64 でエンコードします。
`pool` モードの承認を 1 つ使います。有効期限はマッチングエンジンの受信から 60〜600 秒後です。
SDK が送信を開始するには残り時間が 75 秒を超えている必要があります。返金用の秘密鍵と出力のシークレットは渡しません。

| `orderIntent` のフィールド | 指定する値 |
| --- | --- |
| `outcomeId`、`tokenSide`、`side` | ルート末尾の `HI` または `LO`、`Outcome`、売買方向の `Buy` または `Sell` |
| `baseAsset`、`collateralUnit` | `sat`、`msat` |
| `timeInForce`、`expiresAt` | `FOK`、null |
| `amountSubunits`、`minimumFillAmountSubunits` | 両方とも額面の全額 |
| `price` | 承認した 1 枚あたりの指値 |
| `maxQuotePaymentSubunits` | 買いのみ。枚数と指値の積。ミントの手数料を除く |
| `minQuotePaymentSubunits` | 売りのみ。枚数と指値の積。ミントの手数料を除く |

使わない支払い額の制限は省くか null を送ります。マッチングエンジンは `receivedAt + waitMs` 以降の最初の使用可能な読み取りを使います。
有効なインデックスと `move` があり、マーケットが取引可能な状態で、時刻に矛盾のない読み取りを使います。
10x と 5x では遅れた読み取りを除きます。1x では遅れた読み取りも使えます。
プリントの場合は先に範囲の終了判定を行います。
マーケットメーカーとの約定は全量が同一価格で成立するか、全く成立しないかのどちらかです。
受理後に指値や支払い額の制限を外れて約定しなくても、Score が差し引かれることがあります。

## 注文の拒否と結果が不明な場合の対処

HTTP ステータスとエラーコードを組み合わせて判定します。最初の 6 行は受理前の拒否です。
Score はかかりませんが、ウォレットの準備手数料がかかることはあります。

| HTTP とコード | プレビューの理由 | 対処 |
| --- | --- | --- |
| 409 `numeric-position-limit` | `insufficient_liquidity` | 現在の上限内で枚数を減らして再度プレビューします。プレビュー成功後にも起こります。 |
| 409 `numeric-flow-limit` | `insufficient_liquidity` | 直近 3 秒で同じ方向の取引が集中したか、Score 残高が未決済のほかの注文の分まで足りません。待って同じ注文を再送するか、枚数を減らしてプレビューします。 |
| 409 `numeric-near-bound` | `market_unavailable` | インデックスが上下限から離れるまで待ち、ノックアウトの有無を確認します。 |
| 403 `numeric-market-ended` | `market_unavailable` | 注文を止めます。範囲が終了したか、残り 60 秒以下です。現行マーケットを確認します。 |
| 503 `order-price-unavailable` | `temporarily_unavailable` | 使用可能な価格がないか、注文が集中しています。待って同じ注文を再送します。 |
| 409 `numeric-order-too-small` | 送信時のみ | この枚数ではミントの手数料が高すぎます。枚数を増やすには改めて承認が必要です。 |
| 400 `order-invalid-request` | — | ルート、全量約定、承認の有効期間、コメントとノートがないことを確認します。 |
| 400 `settlement-capability-policy-rejected` | — | 枚数が整数か、承認の制限が正しいかを確認し、承認を作り直します。 |
| 402 `settlement-capability-score-required` | — | 再試行前に Score 残高と負担額を確認します。 |
| 409 `order-cancellation-conflict` | — | クライアントから数値注文は取り消せません。状態を読みます。 |

413 では本文と承認データのサイズ制限を確認します。429 で `Retry-After` があれば従います。
共通のエラーは[注文送信時のエラー](/ja/technical/protocol/atomic-swap/)を参照してください。

送信処理中の SDK は、409 `order-book-conflict` と、所定の形式に一致する 503 `order-quotes-refreshing` でも再送できます。
本文のバイト列と承認は変えません。必要に応じて認証を更新します。
最初の再送前は 1 秒、以降は 2 秒待ちます。初回を含め 30 回、または初回送信から 60 秒で打ち切ります。
各試行は残りの待ち時間と承認の有効期間内で最長 30 秒です。
新たな受理判定では別の読み取りが使われることがあります。受理済みの注文をそのまま再送すると元の受理結果が返ります。

応答が失われた場合やタイムアウトで結果が不明な場合は、読み取りだけで復旧します。
所有者の NIP-98 署名で `GET /api/v1/conditions/{conditionId}/orders/by-client-order-id?clientOrderId={clientOrderId}` を使います。
上限は毎分 30 件です。404 でも拒否されたとは断定できません。
`market-closed`、`order-capability-not-found`、`order-capability-route-mismatch`、`order-capability-not-current` も結果不明として扱います。
元の注文を照会します。準備済みのプルーフは承認の期限までロックし、返金前にミントで状態を確認します。
拒否、タイムアウト、待機の中止だけでは返金できません。[注文後の復旧手順](/ja/technical/reference/orders/)に従います。

## 約定と決済を確認する

受理された注文の ID は HTTP では `orderId`、CLI では `result.engine.orderId` から取得して保持します。`status`、`fills`、`activeSettlementGroup` を読みます。
数値マーケットの約定では `makerOrderId` が注文自身の ID になります。1 件の約定で 1 つの決済グループを構成します。
`matched` は決済待ちです。`filled` には `Confirmed` が必要です。`cancelled` は約定なしです。
`failed` なら次の操作の前に決済とウォレットの復旧状況を確認します。

`GET /api/v1/{marketId}/orders/{orderId}` とその配下の `/settlement-failure` には所有者の NIP-98 署名を使います。
認証済みの SignalR `/hubs/order` で `JoinOrder(marketId, orderId)` を呼びます。
`OrderLifecycleChanged` と `SettlementGroupStateChanged` を処理します。再接続後は参加し直し、状態を確認します。

```sh
bitcaster-cli order status "${cid}-HI" "$oid"
bitcaster-cli order wait "${cid}-HI" "$oid" --timeout-ms 30000
bitcaster-cli order settlement-failure "${cid}-HI" "$oid"
```

待機がタイムアウトしても、注文は取り消されません。ウォレットは別途確認します。

## 価格決定の記録を検証する

`GET /api/v1/{marketId}/orders/{orderId}/numeric-receipt` または `getNumericOrderReceipt` を使います。
所有者だけが NIP-98 認証で読めます。401 なら認証、403 なら所有者、404 ならルートと注文 ID を確認します。
受理された注文には、約定や決済の成否にかかわらず、変更されない価格決定の記録が残ります。

1. `orderId`、`marketId`、`side`、`faceAmountSubunits` を注文と照合します。価格と支払い額を両方の制限と比べ、約定できる条件だったかを確認します。
   手数料を除き、`quotePaymentSubunits = price × faceAmountSubunits / 1000000` です。
2. マッチングエンジンとは独立した信頼できる情報源からストリーム公開鍵を入手します。入手できなければ読み取りを未検証として報告します。結果用の鍵は用途が異なります。
   `verifyNumericReceipt(receipt, registration.numeric, order, streamKey)` を呼びます。
   元の UTF-8 `message` をタグ `bitcaster/oracle/stream/v1` でハッシュし、BIP-340 の `signature` を検証します。
   JSON を再シリアライズしてはいけません。
3. 署名されたフィードと `reading` の `number`、`time`、`index`、`move`、`delay` を照合します。
   Unix 時刻のミリ秒値で `number = floor(time / 200)` と `time ≥ receivedAt + waitMs` を確認します。
   10x と 5x では、`delay` は `maximumDelayMs` 以下の数値でなければなりません。
4. `ruleVersion`、`parameterRevision`、`skippedReadings` を調べます。
   理由は `missing`（未着）、`invalid`（インデックスなし）、`clock`（時計のずれ）、
   `range`（取引不可）、`late`（遅延）、`no-move`（変動幅を算出できない）です。

署名は読み取りの真正性を示します。価格決定の記録では、注文の到着時刻、読み取りを飛ばした経緯、他の注文に依存する価格の部分は証明できません。
決済は別に確認します。

## ポジションを売る

売却の準備手数料には通常の sats が必要な場合があります。ロールのときも用意しておきます。売却代金は後から受け取るため、この手数料には使えません。
手元の保有枚数を確認し、保有するトークンのルートで売ります。次は LO を 1 枚売る例です。
手数料を新たにプレビューし、最後のコマンドの前にファイルを確認します。

```sh
bitcaster-cli wallet positions --offline
bitcaster-cli order fee-preview --market "${cid}-LO" --outcome LO --side Sell --price 490000 --amount-msat 1000000 > sell.json
bitcaster-cli order submit --market "${cid}-LO" --outcome LO --side Sell --price 490000 --amount-msat 1000000 --fee-consent-file sell.json
```

## ポジションを継続する

アプリの**ポジションを継続する**に当たる操作です。CLI ではロールと呼び、重複期間中に売りと買いを別々に行います。売却後に止まることもあります。
移動元のルートを指定します。どちらも終了予定時刻を迎えておらず、終了情報も結果もないことが条件です。
両方が同じスロット（`n10` または `n20`）か、両方が 1x でなければなりません。
両方の `currentConditionId` が後のマーケットを指す必要があります。
フィード、オラクルの公開鍵、単位、精度の一致を確認します。

```sh
bitcaster-cli order roll --market "${cid}-HI" --shares 2
bitcaster-cli order rolls
```

開始時に `--shares` を省くと、利用可能な全枚数が対象です。移動先を確認して承認します。
`--yes` は注文ごとの通常の手数料と Score の負担を確認なしで承認します。
ロールでは Score を自動購入しません。開始するには、料金のための 20 Score と、売りと買いのうち最も大きい注文の Score のデポジットを合わせた残高が必要です。40 枚までの注文では 120 Score です。
売却代金のうち、決済が完了した手取り額で同じ側のトークンを買います。注文は複数回に分かれることがあります。
購入目標は `ceil(sold × targetWidth / sourceWidth)` 枚です。幅は上限と下限の差です。
売却前に、手取りの見積額と残額で少なくとも 1 枚買えることを確認します。
各プレビューで `r = carryRatePpm / 1000000`、`t = max(0, endsAt − readingTime) / 31536000000` とします。時刻は Unix 時刻のミリ秒値にそろえます。
`F = readingIndex × (1 − r × t)` とすると、調整後の HI の値は `1000000 × (F − lower) / width` msat です。
LO の値は 1,000,000 から HI の値を引いたものです。
各プレビュー価格をキャリー調整後の値と比べ、売りで下回る幅、買いで上回る幅を 1 枚あたり 10,000 msat 以内に制限します。
この確認では、ロールの総費用に上限を設けていません。
ロールを承認すると、注文ごとに新しいプレビューを取得し、通常の許容幅 5,000 msat を適用して個別に指値を決めます。
ロール中の再送の条件は通常の注文と同じですが、再送のたびに新しい読み取りが必要です。

`sold`、`bought`、`goal` は枚数、残額 `cash` は msat です。`done` でも残額があったり、目標枚数に届かなかったりします。
`running` または `recovering` の間は待ちます。`stopped` では `stopReason` を確認します。

| 理由 | 対処 |
| --- | --- |
| `market` | 中止します。両方の条件を確認し、終了したポジションは換金可能になったら換金します。 |
| `price`、`refused` | 新しい読み取りを待って再度プレビューします。 |
| `funds`、`too-small` | 保有枚数と手数料を確認し、売却代金で購入できるか確かめます。 |
| `score` | `bitcaster-cli score show` で残高を確認します。`score quote` と `score buy` で、ロールが返す `purchaseScore` の分を購入してから、ロールを再開します。 |
| `failed`、`interrupted` | 先に各注文とウォレットの復旧状況を確認します。 |

`canContinue` が true の場合のみ、同じ移動元で `--shares` を省いて `order roll` を再実行します。
移動元の終了後は換金し、新たな購入は別途検討します。

## ミントで換金する

ミントで `GET /v1/conditions/{conditionId}?include_oracle_sigs=true` を読みます。
`readMintNumericConditionResolution` で報告値と署名された各桁を照合します。数値条件ではリレーを参照しません。検証済みの数値結果が得られるまで待ちます。
[数値マーケット](/ja/technical/architecture/numeric-markets/)の手順でアナウンスと各桁の署名を確認します。カタログだけでは換金できません。
両側に払い出しがある場合もあります。コレクションとキーセットごとに入力プルーフとブラインド済みの出力を
`POST /v1/redeem_outcome` に送ります。リクエストごとに計算し、手数料を引いた正確な額を msat で指定します。

```sh
bitcaster-cli wallet claim "$cid" HI
bitcaster-cli wallet operations --kind ctf-redeem
```

もう一方のコレクションには `LO` を指定します。`legs` の各項目の `operationId`、`state`、`oracleEvidence`、`payoutAmountSubunits` を確認します。
`pending` なら復旧を待ち、完了した払い出しだけを数えます。
払出額が手数料以下ならデーモンはプルーフを保持します。換金を見送った入力の合計額は `retainedAmountSubunits` で確認します。
どの処理単位でも手取り額がゼロ以下なら、換金がエラーになることがあります。

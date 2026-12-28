---
title: "NUT-CTF Range Settlement"
description: "bitCaster のコンディショナルトークン注文に対するミント調整型決済モデル。"
sidebar:
  order: 5
---

# NUT-CTF Range Settlement

bitCaster は NUT-CTF range settlement を使用します。2 者間の HTLC、peer ECDH、または adaptor signature プロトコルは使用しません。

初回リリースで公開サーバーが受け付ける注文は公開 FOK だけです。GUI と CLI は FOK を送信します。各公開試行は 1 件の one-shot capability を使用します。数値マーケットの FOK 注文にはオラクルの読み取りを使い、それ以外では注文受付時の板の状態を使います。要求数量全体を確定するか、注文全体を取り消します。公開 FAK、GTC、GTD、継続、および残余注文の再認可は利用できません。

## 支払いの単位

bitCaster が受け付ける金銭用 Cashu トークンの単位は `msat` だけです。
API の支払額と受領額は msats で表します。GUI は sats で表示します。
1,000 msats は 1 sat です。`baseAsset: "sat"` は資産名です。
トークンの単位ではありません。

Participation Score の購入額は、正の 1,000 msats の倍数にしてください。
1,000 msats ごとに 1 Score ポイントを購入できます。
受領手数料によって購入した Score は減りません。
Score ポイントと受領額は別の値です。

## 条件付き outcome collection

ミントの outcome collection では、登録されたオラクル announcement の outcome 順序を使います。
ミントへのリクエストを作るためにラベルを並べ替えないでください。
たとえば announcement の順序が `Alpha, Beta, Gamma, Delta` の場合、
`Alpha` の補集合は `Beta|Gamma|Delta` です。

条件付き keyset を選ぶ前に、公開 announcement の署名と condition の登録内容を検証してください。
各 keyset を、送信する正確な collection 文字列とその collection ID に照合してください。
有効なオラクル署名は announcement の内容を認証します。
署名だけでは、ミントが登録した announcement の組や threshold は証明できません。
この確認には、設定済みミントの登録内容と、既存の登録済み authority がある場合はその情報を使ってください。

既存の proof、keyset ID、保存済みの署名付きリクエストを変更しないでください。
未完了の操作を再試行するときは、元のリクエストのバイト列を使ってください。

## 注文の認可

ウォレットは公開 FOK の 1 回の試行を 1 件の `PAY_TO_UNLOCK` capability で認可します。注文受付では capability を確認します。受付時にミントへのネットワーク呼び出しは行いません。

ウォレットは capability を注文リクエストに含めて送信します。
`POST /api/v1/{marketId}/orders` に `settlementCapabilityAdmission` を指定します。
この値は capability artifact と注文内容を持ち、その `marketId` はルートと一致します。
1 回のリクエストで capability を紐付けて注文を受け付けるか、エンジンは何も書き込みません。
拒否は課金されません。応答の `settlementCapability` は受け付けた注文の capability です。

認可は、注文数量全体の約定のうち、指値と約定代金の合計の制限をともに満たすすべての結果を許可する必要があります。合計の制限は、Buy では `maxQuotePaymentSubunits` 以下、Sell では `minQuotePaymentSubunits` 以上で、どちらもミント手数料を含みません。認可は入力手数料と、受取額およびお釣りの額に正確に一致する output を含む必要があります。input は `"witness": null` とし、すべて同じ返金鍵を使い、secret は 1024 バイト以下でなければなりません。条件を満たさない認可は、注文を受け付ける前に `settlement-capability-policy-rejected` で拒否します。公開 FOK は板に残らず、残余注文も残しません。要求数量全体を約定できない場合、エンジンは注文全体を取り消します。この取消では capability を使用せず、返金も開始しません。

### 廃止した 2 段階のルート

エンジンは従来の 2 段階のルートを受け付けません。
このルートは `POST /api/v1/settlement-capabilities` を送り、その後に `settlementCapability` の参照を持つ注文リクエストを送りました。
以下の各リクエストには、`410` とその `code` を返します。エンジンは何も書き込まず、課金もしません。

| リクエスト | コード |
| --- | --- |
| `POST /api/v1/settlement-capabilities` | `settlement-capability-stage-route-removed` |
| `settlementCapability` だけを持つ `POST /api/v1/{marketId}/orders` | `order-reference-form-removed` |
| `POST /api/v1/conditions/{conditionId}/orders/batch` | `order-reference-form-removed` |

バッチのルートは `settlementCapability` の参照だけを受け付けていたため、これも廃止しました。
capability とその結果を読み取るルートは引き続き使用できます。
2 段階のルートで使った `stageIdempotencyKey` は、注文リクエストで競合します。

2 段階のルートを使うクライアントは注文できません。
これには CLI リリース `cli-v0.1.0-afaa6cc6aa6b` と `cli-v0.1.0-4fe7f6e6c08f`、
および同じ時期のアプリをまだ実行しているブラウザのタブが含まれます。
これらのクライアントは path が `Merge` の fill も拒否するため、merge の fill を持つ注文を読み取れません。
最新の CLI リリースをダウンロードするか、ブラウザのアプリを再読み込みしてください。
現在のウォレットは、古いクライアントが同じウォレットプロファイルに残した注文記録を読み取ります。
その注文を作成できるリクエストは送信しません。
認可の有効期限の後に、ロックされた資金を返金します。

## スーパーチャットのノート

FOK 注文の `POST /api/v1/{marketId}/orders` では、次のように指定します。

- コメントなしの場合、`comment` を `null` にし、ノートの 2 項目は省略します。
- 通常のコメントの場合、署名済みの kind-1 イベントを `comment` に入れ、ノートの 2 項目は省略します。
- 公開ノートの場合、`comment` を `null` にし、`nostrNote` と `nostrNoteDeletion` を一緒に送ります。

署名前に認証不要の `GET /api/v1/trade-notes/policy` を読み取ります。
レスポンスは `Cache-Control: max-age=300` で、真偽値 `enabled` と最大 8 件のリレー URL の配列 `relays` を返します。
ユーザーが投稿をオフにした場合、取得に失敗した場合、`enabled` が false の場合、または配列が空の場合は通常のコメントを送ります。

### ノートの内容

`nostrNote` は署名済みの kind-1 イベント（`NostrTradeNote`）です。
本文は `{headline}\n\n{comment}\n\n{url}\n#bitCaster` です。`\n` は改行（LF）1 個です。
`{url}` にはマーケットの正規 URL を使い、`tags` は `[["r", "{url}"], ["t", "bitcaster"]]` とします。
見出しは次のいずれかです。

- `en`, Buy — `I bet {amount} sats on {label}: {title}`
- `en`, Sell — `I sold {label} for {amount} sats: {title}`
- `ja`, Buy — `「{title}」の{label}に{amount} sats賭けました`
- `ja`, Sell — `「{title}」の{label}を{amount} satsで売りました`

ユーザーが承認したプレビューの支払額（msat）を、Buy では上限 `maxQuotePaymentSubunits`、
Sell では下限 `minQuotePaymentSubunits` に設定します。Buy の上限は `(amountSubunits / divisibility) × price` 以下です。
`{amount}` はこの上限または下限を 1,000 で割って小数点以下を切り捨て、`1,234` のように右から 3 桁ごとにカンマを入れます。

`{label}` は `outcomeId` と `tokenSide` で決めます。アウトカムが大文字小文字や順序を問わず
`yes` と `no` の 2 つだけなら、選択したトークンに応じて `YES` または `NO` とします。
その他の場合、`Outcome` はアウトカム名、`Complement` は英語で `Not {name}`、日本語で `{name}以外` とします。

`GET /api/v1/markets/query` の `ids` フィルターで `MarketCatalogueEntry.title` を取得し、空白をそのまま使います。
UTF-16 で 100 コード単位を超える場合は先頭の 100 単位（100 番目が上位サロゲートなら 99 単位）を残し、末尾に `…` を付けます。
コメントは UTF-16 で 1〜280 コード単位です。

金額が 1 sat 未満、またはタイトルが空か取得できない場合は通常のコメントを送ります。
コメント、短縮前のタイトル、ラベルのいずれかに `://`、`nostr:`、`www.` が含まれる場合も同様です。
この検査では ASCII の英字だけを小文字に変換します。

### 署名と配信

先にノートに署名します。次に kind-5 の削除リクエスト `nostrNoteDeletion`（`NostrNoteDeletion`）に署名します。
本文は空で、タグは `[["e", "{noteId}"], ["k", "1"]]` です。両方に NIP-98 の送信者と同じ鍵を使います。
`id`、`pubkey`、`createdAt`、`kind`、`tags`、`content`、`sig` を送ります。イベント ID は NIP-01、署名は BIP-340 に従います。

`createdAt` は Unix 時刻（秒）です。ノートはサーバー時刻の 600 秒前以降、削除リクエストはノートと同時刻以降とします。
どちらもサーバー時刻の 60 秒後までです。ノートは 8,192 バイト以内、本文は UTF-16 で 1,200 コード単位以内です。
削除リクエストは 1,024 バイト以内です。

ペアの片方だけを送るか、ノートと通常のコメントを同時に送ると `400 order-invalid-request` になります。
ノートが拒否された場合は注文を再送しないでください。再試行が許可された場合はリクエスト本文を一切変更しません。
最初に受け付けた注文のノートが保持されます。

サーバーが配信先のリレーにノートを送るのは、最初の約定が確定した後だけです。配信の保証はありません。
上限または下限が確定取引額を許容範囲を超えて上回ると、配信されない場合があります。
コメント API はノートのコメント部分だけを返します。運営者がスーパーチャットを非表示にすると、
サーバーが署名済みの削除リクエストを送る場合があります。リレーにコピーが残ることがあります。

## Capability API のエラー

capability を読み取るルート、注文リクエスト、および廃止したステージのルートは、以下のエラーを返します。

capability API のアプリケーションエラーは、RFC 9457 の
`application/problem+json` で返ります。クライアントは HTTP ステータスと
`code` を使ってください。`title` や `detail` の文言で判定しないでください。
コードにはすべて `settlement-capability-` という接頭辞が付きます。
`type` は `/errors/` に完全なコードを続けた値です。

| HTTP | コードの接尾辞 | 意味 |
| --- | --- | --- |
| 400 | `invalid-request` | リクエスト項目が無効です。 |
| 400 | `invalid-artifact` | capability artifact が無効、または未対応です。 |
| 400 | `policy-rejected` | capability が受付ポリシーを満たしていません。 |
| 402 | `score-required` | Participation Score が不足しています。 |
| 404 | `not-found` | この呼び出し元は capability または結果を取得できません。 |
| 409 | `conflict` | capability の識別情報または状態が競合しています。 |
| 409 | `market-unavailable` | マーケットはこの capability を受け付けません。 |
| 410 | `stage-route-removed` | 廃止したステージのルートです。何も書き込みません。 |
| 413 | `request-too-large` | リクエストがサイズまたは件数の上限を超えています。 |
| 429 | `admission-limited` | 処理中の受付が上限に達しています。 |
| 429 | `capacity-exhausted` | このユーザー、このマーケット、またはサービス全体の capability の上限に達しています。 |
| 503 | `admission-unavailable` | 決済受付を一時的に利用できません。 |

容量不足の応答には、従来どおり `limitCode` と診断用の `traceId` が含まれます。
`limitCode` は上限の範囲と種類を示します（例：`owner-active-count`）。
存在しない結果と他のユーザーの結果は、同じ 404 応答になります。
認証、フレームワークの入力検証、リクエストサイズ制限、レート制限による応答は、
本文の形式が異なる場合があります。

これらは API リクエストのエラーです。決済グループの状態ではありません。
エラーだけを根拠に返金やローカル記録の削除を行わないでください。
応答が不確かな場合は、元の操作と capability を保持してください。
再試行では元のリクエストを変更しないでください。

capability を読み取れても、ウォレットの復旧が完了したとは限りません。
注文が受け付けられていない場合も、認可が終端状態になるまで復旧を継続してください。
未使用の認可は、元の有効期限を過ぎ、mint が必要な復旧情報を確認した後に返金できます。

## 注文送信エラー

単一注文の送信でも、アプリケーションエラーは Problem Details を返します。
`type` は `/errors/` に `code` を続けた値です。メッセージの文言ではなくコードを使用してください。

| HTTP | コード | 意味 |
| --- | --- | --- |
| 400 | `order-invalid-request` | 注文のリクエスト項目が無効です。 |
| 400 | `order-invalid-comment` | 添付コメントが無効です。 |
| 400 | `order-invalid-note` | ノートまたは削除リクエストが無効です。保存も Score の課金もありません。 |
| 403 | `market-closed` | 送信前にマーケットが閉鎖されています。 |
| 404 | `order-market-not-found` | マーケットが登録されていません。 |
| 404 | `order-capability-not-found` | この呼び出し元は capability を利用できません。 |
| 409 | `order-capability-route-mismatch` | ルートが紐付け済みの注文と異なります。 |
| 409 | `order-capability-not-current` | capability がこの注文の現在の認可ではありません。 |
| 409 | `order-book-conflict` | 元のリクエストを変更せずに再試行してください。 |
| 409 | `order-processing-conflict` | 送信内容が現在の注文状態と競合しています。 |
| 409 | `order-market-closed` | 送信中にマーケットが閉鎖されました。 |
| 410 | `order-reference-form-removed` | 本文が廃止した `settlementCapability` の参照だけを持ちます。 |
| 503 | `order-admission-unavailable` | 注文受付を一時的に利用できません。 |
| 503 | `order-processing-unavailable` | 注文処理を一時的に利用できません。 |
| 503 | `order-quotes-refreshing` | 提示価格の準備ができていません。注文は受け付け前に拒否されました。 |

注文リクエストでは、capability API の `settlement-capability-` のコードも返ることがあります。
たとえば `402` の `settlement-capability-score-required` や `409` の `settlement-capability-conflict` です。
400,000 バイトを超える本文は、認証の前に `413` になります。
`order-submit` のレート制限と受付の上限は `429` を返します。

クライアントは応答ごとに 1 つの結果を使います。

- 文書化された拒否は何も書き込みません。`400`、`402`、`404` の `order-market-not-found` と `settlement-capability-not-found`、
  `409` の `order-processing-conflict`、`order-market-closed`、`settlement-capability-conflict`、`settlement-capability-market-unavailable`、`413`、`429` です。
  ウォレットは拒否を記録します。予約済み資金は、認可の有効期限の後に返金で戻ります。
- `403` の `market-closed`、`404` の `order-capability-not-found`、`409` の `order-capability-route-mismatch` と `order-capability-not-current` は、
  注文がすでに存在する再送リクエストへの応答の場合もあります。クライアントはこれらを結果不明として扱います。
- `order-quotes-refreshing` と `order-book-conflict` は受け付け前の拒否で、何も確定しません。
  送信フローで待っている間だけ、クライアントは
  [気配値の更新を待つ](/ja/technical/architecture/trading-model/#気配値の更新を待つ)の上限内で同一のリクエストを再送します。
  待機が終わり、すべての送信がこれらの拒否を受けた場合、クライアントは拒否を記録します。
- その他の応答はすべて結果が不明です。たとえばタイムアウト、`order-admission-unavailable`、
  `order-processing-unavailable`、一般的な `503` です。クライアントは注文を再送しません。
  下記の注文照会で注文を読み取ります。

すべての競合にこの再送の規則を適用しないでください。
`order-quotes-refreshing` は、たとえばサービスの起動直後に返ることがあります。SDK は `403` と `503` に対して元の操作を保持します。
エラーは返金完了の証拠でも、ウォレット記録を削除する許可でもありません。
受付済みリクエストの同一再送には、以前の受付結果を返します。
存在しない capability と他のユーザーの capability は同じ応答になります。
板が表示されていても、注文をすぐに受け付けられるとは限りません。
提示価格の準備が一時的に整っていない場合、`order-processing-unavailable` を返すことがあります。
この応答だけでは、流動性不足や追加資金の必要性は判断できません。
注文が受け付けられていないことも証明しません。元の操作を保持し、状態を確認してください。
受付済みの注文でも、結果を返せない場合はこの応答になることがあります。
その注文の決済は進む可能性があります。この応答だけを理由に代わりの注文を作成しないでください。
CLI はこの応答の後に注文を自動で再送しません。
プロトコル上の再試行では、元のリクエスト、同意内容、認可の有効期限を保持する必要があります。

入金でも、共通のマーケット閉鎖チェックは `market-closed` を返します。
フレームワークのエラー本文は別の形式の場合があります。

## 注文照会

`GET /api/v1/conditions/{conditionId}/orders/by-client-order-id?clientOrderId=` は、
認証済みの所有者の受付済み注文を 1 件読み取ります。応答は `orderId`、`marketId`、
`status` (`accepted` または `processed`)、`settlementCapability`、`artifactDigest` を持ちます。
存在しない注文、他の所有者の注文、注文が受け付けられていない capability は、同じ `404` の `order-not-found` になります。
この照会はステージ、検証、受付を行いません。主体ごとの専用のレート制限 `order-lookup` (1 分あたり 30 回) があります。

結果が不明な応答の後や再起動の後、ウォレットはこの照会だけを使います。
注文を作成できるリクエストは送信しません。

- 見つかった注文は、`artifactDigest` がローカルの capability artifact のダイジェストと一致する場合だけ有効です。
  その場合、ウォレットは送信済みの注文として記録します。
- 認可の有効期限より前に見つからない場合は、最終結果ではありません。
  ウォレットは 5 秒後に再度読み取り、読み取るたびに待ち時間を 2 倍にします。上限は 60 秒です。
  照会への `429` は読み取りとして数えません。次の読み取りは少なくとも `Retry-After` まで待ちます。
- 認可の有効期限の時刻以降は、ウォレットはミントを照会し (NUT-09 と NUT-07)、未使用の入力を返金します。

## 取消しと読み取りのエラー

これらの注文エンドポイントも同じアプリケーション Problem Details 形式を使用します。

| HTTP | コード | 意味 |
| --- | --- | --- |
| 400 | `order-invalid-request` | ルート、条件、またはバッチ取消しのリクエストが無効です。 |
| 404 | `order-market-not-found` | バッチ取消しのマーケットが登録されていません。 |
| 404 | `order-not-found` | このリクエストでは注文を利用できません。 |
| 409 | `order-cancellation-conflict` | 取消し中に注文状態が変化しました。 |
| 429 | `order-batch-limited` | アプリケーションのバッチ取消しのレート制限に達しました。 |

取消しでは、存在しない注文、他のユーザーの注文、ルートが違う注文に同じ `404` を返します。
すでに終了した注文の取消しは成功します。マーケット閉鎖後もバッチ取消しを利用できます。
バッチ取消しの確定後に通知用の読み取りが失敗しても、取消しの成功結果は変わりません。

注文状態の読み取りでは、不在またはルート違いの注文に `404`、
他のユーザーが所有する注文に `403` を返します。後者は認可の応答であり、
`market-closed` エラーではありません。SDK は状態読み取りの `404` に `null`、
取消しの `404` に `false` を返します。マーケットが未登録の場合、注文一覧と板の読み取りは
引き続き空データを成功応答として返します。これは読み取り失敗とは異なります。
フレームワークのエラー本文は別の形式の場合があります。

capability をバインドしても、注文が受け付けられたことにはなりません。
注文が受け付けられるまで、注文状態の読み取りは `404` と `order-not-found` を返します。
この応答は早期返金を許可しません。元の認可と復旧ルールを保持してください。
注文送信の結果が確定して取得可能になった後は、ライブ通知が失敗しても、
その結果が注文送信エラーに変わることはありません。

## マーケット資金提供の配信エラー

`POST /api/v1/cashu-deliveries/{deliveryId}` は内容を固定した配信を送信します。
同じパスへの `GET` は保存済みの状態を読み取ります。リクエストの失敗は、資金を
受領していないことの証明ではありません。回復のため、元の配信 ID、トークン、
変更できないリクエストを保持してください。結果が不明な支払いを別の支払いで置き換えないでください。
クライアントが切断しても、受付済みの配信は取り消されません。後で状態を読み取ってください。

次のアプリケーションエラーは `application/problem+json` を使います。
`type` は `/errors/{code}` です。`detail` の文言ではなく、HTTP ステータスと `code` を使ってください。

| HTTP | Code | 意味 |
| --- | --- | --- |
| 400 | `cashu-delivery-invalid-request` | 配信 ID またはメタデータが無効です。 |
| 403 | `cashu-delivery-forbidden` | 認証済み主体はこの配信にアクセスできません。 |
| 409 | `cashu-delivery-conflict` | 保存済み状態と競合するか、Participation Score の配信が拒否されています。 |
| 409 | `market-funding-rejected` | この支払いは反映されません。エンジンがミントに送る前にマーケットが終了したか、別の操作が先に proof の 1 つを使用しました。この応答は最終的なものです。 |
| 400 | `market-funding-invalid-request` | 資金提供の金額、単位、ミントとの対応付け、または商品との対応付けが無効か、トークンが下記のトークンの条件を満たしていません。 |
| 404 | `market-funding-market-not-found` | 資金提供先のマーケットが見つかりません。 |
| 403 | `market-closed` | マーケットは新しい資金提供を受け付けていません。 |
| 503 | `market-funding-check-unavailable` | エンジンは今、新しい支払いを確認できないか、受け付けたかどうかを確認できません。同じ配信をもう一度送信してください。 |
| 503 | `cashu-delivery-state-unavailable` | 配信状態を読み取れませんでした。配信が存在しないことを示すものではありません。 |
| 502 | `cashu-delivery-recipient-unavailable` | 受領先を利用できないか、マーケットの取引終了後も支払いが未完了です。 |
| 502 | `cashu-delivery-invalid-receipt` | 受領先の受領記録を検証できませんでした。 |
| 404 | `cashu-delivery-not-found` | 状態ハンドラーが配信を見つけられませんでした。 |

エンジンは、新しい資金提供を受け付ける前にトークンを確認します。
トークンの条件は次のとおりです。

- エンジンのミントが発行した、通常の `msat` ecash の cashuB トークンであること。
- 各 proof に有効な NUT-12 DLEQ と、小文字の 16 進数 64 文字の secret があること。
- witness、P2PK のブラインドデータ、有効期限切れの keyset を持つ proof がないこと。
- proof が重複していないこと。合計が指定した金額と一致し、入力手数料が合計より小さいこと。
- トークンの完全なスワップリクエスト（NUT-03）が 65,536 バイト以下であること。
  小さい proof が多いトークンは、この上限を超えることがあります。
- ミントが各 proof を未使用と報告すること（NUT-07）。

条件を満たさないトークンには `400` を返します。この応答、`market-closed` の `403`、
`market-funding-market-not-found` の `404` の後、エンジンは支払いを保持しておらず、
後から別の応答が返ることもありません。再び使う前に、その proof をミントでスワップしてください。

支払いは、結果が出るまで `pending` のままです。`502` または `503` の後は、
元の配信を保持し、同じ配信をもう一度送信してください。
`pending` の間は、その proof を別の目的に使わないでください。
例外は、マーケットの結果が出た後に行う下記のスワップだけです。

エンジンより先に、ミントでの別の操作が proof の 1 つを使用すると、この支払いが反映されることは
ありません。エンジンは、送信を開始した支払いについてミントに確認します。proof が使用済みで、
この支払いの署名もないことをミントが示すと、取引中のマーケットでも、エンジンは支払いを拒否することが
あります。それまで、支払いは `pending` のままです。

マーケットの取引終了後、エンジンは新しい支払いを受け付けません。マーケットに検証済みの結果が
出た時点で、受付済みの支払いがまだ `pending` の場合があります。その後は次のどちらかになります。

- エンジンがミントへの送信を開始していない場合、支払いは結果が出てしばらくしてから
  拒否されます。その後、`POST` と `GET` は `409` と `market-funding-rejected` を返します。
  エンジンは同じ proof を別の支払いや注文で拒否することがあるため、再び使う前に
  ミントでスワップしてください。
- エンジンがミントへの送信を開始していた場合、ミントが支払いを受け入れたことを示すと
  `credited` になります。別の操作が proof の 1 つを使用していた場合、エンジンは
  支払いを拒否することがありますが、これは結果が出た後しばらくの間だけです。その後は、ミントが
  受け入れなかった支払いはずっと `pending` のままです。

支払いが未完了の間は、どちらの場合も `GET` は `pending`、`POST` は `502` を返します。
後で同じ配信をもう一度送信するか、同じ proof をミントでスワップしてください。

- スワップが成功した場合、この支払いが反映されることはありません。支払いは拒否されるか、
  `pending` のままになります。
- proof が使用済みだとミントが報告し、自分のスワップの出力も復元できない場合（NUT-09）は、
  同じ配信をもう一度送信してください。
- それ以外の応答や無応答は、何の証明にもなりません。同じスワップリクエストを
  もう一度送信してください。

スワップが完了するまで元のトークンを保持してください。ミントは入力手数料を差し引きます。

`market-funding-rejected` の後、エンジンは ecash を受け取っていません。各 proof の状態を
ミントに確認し（NUT-07）、未使用の proof は再び使う前にスワップしてください。

マーケットの締切だけを理由に、保存済み配信の同一内容での再試行が無効になることはありません。成功応答は
保存済みの配信状態を保持します。拒否済み配信の状態読み取りは `409` を返します。
存在しない配信は `404`、別の主体の配信は `403` を返します。
ルート制約、フレームワークの検証、認証、レート制限、Score 固有の失敗は別の
エラー本文を使う場合があります。同じ HTTP ステータスの全応答にこれらのコードが付くわけではありません。

SDK の配信メソッドは、マーケット資金提供の `market-funding-rejected` を専用の
エラー型で返します。それ以外のエラーではステータスだけを返します。受領先が
bearer トークンを応答に含める可能性があるためです。自動再試行は行いません。
SDK の各配信リクエストは、既定で最大 30 秒待ちます。
状態メソッドは `404` に対して `null` を返します。この SDK の動作は、
API の構造化エラー形式とは別です。

## マッチングとグループ化

エンジンはマッチした数量ごとに fill を作成します。`fillId` は 1 件の実際の fill を識別します。

エンジンは 1 件以上の fill をアトミック決済グループにまとめます。`groupId` は 1 件のアトミック決済グループを識別します。グループは fill の代替ではなく、fill もグループの代替ではありません。

`Prepared` 状態のグループには、1 回の注文受付で発生した fill が入ります。
エンジンはすぐにグループを確定できます。
エンジンは conversion を送信する前にグループを確定します。

エンジンはグループに対して 1 件の複数当事者 conversion をミントに送信します。現在のプロダクトは complementary conversion、mint conversion、merge conversion をサポートします。merge conversion は、売り注文と補集合のアウトカムの売り注文を担保に変換します。ミントが conversion の結果を決定します。

## 確定と回復

API と決済通知は、送信前に認可が期限切れになった場合に
`ExpiredBeforeSubmission` を返します。`RejectedBeforeSubmission` は、
別の理由でミントリクエストを確定する前にグループを停止したことを示します。
どちらも `frozenAt` は null です。ウォレットの回復完了や返金の許可を意味しません。
クライアントは権威のある注文状態を読み取ります。読み取りに失敗した場合は、
回復用の記録を保持します。確定結果の回復を開始する状態は `Confirmed` だけです。

全量を予約した FOK 注文の注文状態は、グループの決済中は `matched` です。
注文送信の応答も `matched` を返します。
`filledAmountSubunits` は予約済みの量で、`remainingAmountSubunits` は `0` です。
グループが `Confirmed` になると、注文状態は `filled` になります。
グループが別の終了状態になった場合、注文状態は `failed` です。
全量を予約できない FOK 注文は `cancelled` です。

確定時に、ミントはグループの正確な result entry を返します。クライアントは送信した operation と result を保存します。これにより、クライアントはクラッシュ後に正確な operation と result を回復できます。

クライアントまたはネットワークの障害後は、送信がない、または不確実な場合があります。この場合、クライアントは永続的なエンジンとミントの authority で照合します。ローカルのリクエストだけから成功を判断してはいけません。`PAY_TO_UNLOCK` capability は NUT の定義に従い、期限後も返金可能です。

認識済みの FOK operation は operation facts と result を保存します。これらの記録はサーバーの再起動後も残ります。同じ client order ID を意図的に同じ operation facts で再利用すると、保存済みの result を返します。facts が変わると conflict を返します。

## 信頼境界

ウォレットは、注文を認可する正確な `PAY_TO_UNLOCK` input proof を送信します。このため、エンジンはその proof と secret を確認します。公開された blinded-output manifest も確認します。ウォレット seed、output blinding factor、refund key、および他の wallet proof は取得しません。

エンジンは、ウォレットが認可した output だけを選択できます。output を unblind できません。manifest の外に値を移動できません。他の wallet proof を使用できません。有効期限を延長できません。エンジンが決済を保留した場合、認可された proof は refund path が有効になるまで使用できません。

ミントは conversion を実行し、確定した result entry を返します。ウォレットは proof と blinding を制御する材料を保持します。Nostr authentication は現在の adapter を通じて認証済みリクエストを識別します。これは決済鍵の交換でも、汎用的なウォレット identity でもありません。

## 対象範囲

このプロダクトは sat 建て資産をサポートします。USD 資産は提供しません。Cashu は HTLC または P2PK 条件などの機能を提供できますが、bitCaster は現在の決済モデルでこれらを使用しません。

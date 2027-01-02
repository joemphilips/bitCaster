---
title: 技術リファレンス
sidebar:
  order: 0
---

このセクションでは、bitCaster の公開技術動作を説明します。

このセクションは、AI エージェントとクライアント開発者のために書かれています。網羅的で正確であることを優先しているため、意図的に長くなっています。bitCaster を理解したい方は、まず [bitCaster 入門](/ja/user-guide/getting-started/overview/)を読んでください。

## リクエストボディの制限

ボディを持つリクエストは、同時アップロード数の上限に達すると、認証前に `429` を返される場合があります。
有効な認証情報があっても、この制限は適用されます。
同時リクエスト数を減らし、各エンドポイントの再試行・復旧ルールに従ってください。
この拒否では `limitCode: "request-body-concurrency"` と `Retry-After: 1` を返します。
1秒は再試行までの待機時間の目安であり、その後に空きがあることを保証しません。

申告したボディの長さがエンドポイントの上限を超える場合、認証前に `413` を返します。
受け付けたリクエストでは、ストリーミングされたボディや申告値より大きいボディも、エンドポイントの上限を超えると `413` を返します。

Nostr 認証が必要なエンドポイントでは、認証情報がない場合や形式が不正な場合、ボディを読み取る前に `401` を返すことがあります。
長さを申告しないチャンク転送のボディも対象です。申告した長さが上限を超える場合は、引き続き `413` を先に返します。
イベントの形式が正しくても、署名、リクエスト先、ボディのハッシュの検証に合格する必要があります。

## リクエスト URL の署名

REST リクエストでは、署名する `method` タグを、大文字・小文字も含めて HTTP メソッドと完全に一致させてください。
例えば、`GET` リクエストでは `get` ではなく `GET` に署名します。

NIP-98 では、クライアントが実際に送信する URL に署名してください。
大文字と小文字を区別しないのは、スキームとホストだけです。
パスと除外後のクエリは、大文字・小文字、パラメーターの順序、パーセントエンコーディングを含めて完全に一致する必要があります。
例えば、`+` と `%20`、`%2f` と `%2F` は異なります。
明示したポート番号も変更しないでください。不正なパーセントエスケープは拒否されます。

URL の比較では、デコード後のパラメーター名が `access_token`、`id`、`negotiateVersion` のものを除外します。
この名前は大文字と小文字を区別するため、`ID` は署名の対象に残ります。
パラメーター名の重複は拒否されます。`id` と `i%64`、または `id` と `ID` のようなエンコードや大文字・小文字の違いによる重複も対象です。
通信に使うパラメーターを重複して追加しないでください。
OrderHub の Bearer またはクエリトークン認証では、`/negotiate` を付けずに論理的な HTTP(S) の hub URL に署名します。
同じ署名済み URL をネゴシエーションと WebSocket 接続で使用できます。
これらの例外は、他の URL の変更を許可するものではありません。

署名の手順は[認証](/ja/technical/protocol/authentication/)を参照してください。

## 独自クライアントと自動化

独自の GUI や TUI、スクリプト、取引用 AI エージェントの操作用インターフェースとして
CLI を利用できます。コマンドは、プログラムが読み取れる JSON の結果を返します。
予測では `bitcaster-cli order book <market-id>` で公開注文板を取得します。先物の価格、履歴、購読、注文は[数値マーケットの取引](/ja/technical/reference/numeric-trading/)を参照してください。
`bitcaster-cli config set --engine-url <url> --trust-engine-url` でエンジンの URL を設定し、
信頼します。
環境変数とオプションは [CLI の設定](#cli-の設定)を参照してください。
デーモンは、そのプロファイルのウォレットのバックアップを書き込みます。バックアップの環境は
`bitcaster-cli config set --recovery-index-realm <realm>` で設定します。
`bitcaster-cli wallet backup status` は、デーモンの書き込みの状態を JSON で返します。
`realm`、`status`、および `pending` または `blocked` の場合の `reason` を含みます。
[CLI のウォレットのバックアップ](/ja/technical/reference/wallet-recovery/#cli-のウォレットのバックアップ)を参照してください。
`bitcaster-cli market comments <condition-id>` は公開コメントを JSON で取得します。
この読み取りにウォレットは不要です。

`bitcaster-cli market history <condition-id> --timeframe 7d` で価格履歴を取得します。
このコマンドは、反映済みの最新の履歴をすぐに返します。
コメントのコマンドは `--minimum-event-order <event-order>` と `--refresh` を受け付けます。
ソース位置は不透明な値です。値を変えずに渡してください。
現在のソース位置を対象に読み取るには、`--refresh` を使ってください。
JSON の結果は `snapshotEventOrder` を保持します。
価格履歴の結果は、サーバーの評価時刻 `asOf` も保持します。
ウォレット、署名者、デーモンは不要です。

```bash
bitcaster-cli market comments <condition-id> --minimum-event-order <event-order>
bitcaster-cli market history <condition-id> --timeframe 7d
```

コマンドの前にグローバルオプション `--dry-run` を付けると、実行せずに確認できます。

```bash
bitcaster-cli --dry-run market fund begin <condition-id> --amount-msat 8000 --max-wallet-debit-msat 8002
```

各コマンドの `--help` に、dry-run での動作を示します。
対応するコマンドは `{"dryRun": true, "method": ..., "params": ...}` を表示します。
`method` は予定する操作の名前です。`params` には、秘密の値を除いたリクエストが入ります。
資金の移動や、注文、マーケット、鍵、設定の変更は行いません。
読み取り専用のコマンドは通常どおり実行します。
資金、注文、マーケット、鍵、設定は変更しません。
dry-run はデーモンを起動しないため、`--dry-run` を使う前にデーモンを起動しておく必要があります。
拒否するコマンドは、何も実行せずに終了コード 2 で終了します。
`daemon init`、`daemon stop`、`daemon restart` は `--dry-run` を拒否します。
`--dry-run` は `--` より前に、値を付けずに指定してください。
それ以外の場合、CLI は終了コード 2 で終了します。
dry-run が成功しても、操作の成功は保証されません。

現在の対応状況は `bitcaster-cli --help` と各コマンドの `--help` で確認してください。
CLI は Web アプリの操作を提供します。
アプリケーションの全機能を同等に利用できる設計を目指しています。
ブラウザの描画や保存方式を CLI で再現するという意味ではありません。
CLI クライアントにも、同じ公開認可ルールと決済ルールが適用されます。

### CLI の設定

CLI の各設定には、`config.json` の `daemon` オブジェクトのキー、環境変数、グローバルオプションがあります。

| キー                                   | 環境変数                                             | オプション                                   | 値                                                                                | 既定値                  |
| -------------------------------------- | ---------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------- |
| `engineUrl`                            | `BITCASTER_ENGINE_URL`                               | `--engine-url`                               | https またはループバックの http の URL                                            | `http://localhost:5000` |
| `mintUrl`                              | `BITCASTER_MINT_URL`                                 | `--mint-url`                                 | https またはループバックの http の URL                                            | `http://localhost:8085` |
| `bitcoinNetwork`                       | `BITCASTER_BITCOIN_NETWORK`                          | `--bitcoin-network`                          | `bitcoin`、`testnet`、`signet`、または `regtest`                                  | `bitcoin`               |
| `assetMonitoringEnabled`               | `BITCASTER_ASSET_MONITORING_ENABLED`                 | `--asset-monitoring-enabled`                 | `true` または `false`                                                             | `false`                 |
| `autoRetireResolvedConditionInventory` | `BITCASTER_AUTO_RETIRE_RESOLVED_CONDITION_INVENTORY` | `--auto-retire-resolved-condition-inventory` | `true` または `false`                                                             | `true`                  |
| `recoveryIndexRealm`                   | `BITCASTER_RECOVERY_INDEX_REALM`                     | `--recovery-index-realm`                     | `bitcaster-production`、`bitcaster-staging`、`bitcaster-local`、または `disabled` | `bitcaster-production`  |

CLI は、値を設定している最も上の層の値を使います。層は、下から順に、組み込みの既定値、
`config.json`、環境変数、オプションです。例えば、`BITCASTER_ENGINE_URL` は
`config.json` の `engineUrl` に優先し、`--engine-url` はその両方に優先します。
いずれかの層に無効な値があると、コマンドは停止します。エラーは設定と層の名前を示します。
エンジンの URL の確認は、どの層の URL にも適用されます。例えば、マーケットの作成には、
信頼済みの https またはループバックのエンジンの URL が必要です。
エンジンとミントの URL には、表示可能な ASCII 文字だけを使えます。空白や、ホストの前の
ユーザー名とパスワードは使えません。

トークンのインポート時、デーモンはキーセットの取得先としてリダイレクトと非公開のミントアドレスを拒否します。
設定済みのミントがループバックの HTTP URL を使う場合だけ、ループバックアドレスを許可します。

`bitcaster-cli config set` は `config.json` だけに書き込みます。設定のオプションを
指定してください。例: `bitcaster-cli config set --engine-url <url>`。
`config set --asset-monitoring enabled` または `disabled` も
`assetMonitoringEnabled` を設定します。`bitcaster-cli config get <key>` は、
有効な値とその出所 (`default`、`file`、`environment`、`option`) を表示します。
`bitcaster-cli config list` はすべての設定を表示します。

データディレクトリは `config.json` を保持するため、`--datadir` または
`BITCASTER_DATADIR` だけがこれを選びます。オプションは環境変数に優先します。
既定値は `~/.bitcaster` です。
`daemon init` と `wallet recover-seed` は、`config.json` と既定値だけを使います。

CLI が起動したデーモンは、その CLI の環境変数とオプションの設定を使います。
実行中のデーモンは、環境変数またはオプションの設定が異なる CLI のコマンドを拒否します。
エラーコードは `daemon-settings-mismatch` です。エラーは、異なる各設定をオプションと
環境変数の名前で示します。値は示しません。この場合は、使いたい設定で
`bitcaster-cli daemon restart` を実行してください。

デーモンは、注文やウォレットのバックアップの書き込みなど、エンジンへの要求に署名します。
このため、デーモンは信頼済みのエンジンの URL でだけ起動します。信頼済みの URL は、既定の
URL、または `config.json` の `cli.trustedEngineUrls` にある URL です。CLI は、デーモンを
起動または再起動する前に、デーモンのエンジンの URL をどの層の値でも確認します。
それ以外の URL では、CLI はその URL を信頼するか確認します。確認なしで信頼するには、
グローバルオプション `--trust-engine-url` を付けてください。CLI はその URL を
`cli.trustedEngineUrls` に保存し、保存した URL を標準エラーに書き込みます。端末がない場合、
CLI は確認しません。終了コード 3 で停止し、エラーは URL を示します。URL の設定と信頼を
1 つのコマンドで行うには、`bitcaster-cli config set --engine-url <url> --trust-engine-url`
を使います。`config set` では、このオプションはそのコマンドが書き込む URL だけを信頼する
ため、`--engine-url` が必要です。`BITCASTER_ENGINE_URL` がその URL に優先する場合、
次のデーモンの起動では環境変数の URL を確認します。
デーモンも、信頼されていないエンジンの URL では起動しません。

### ネイティブウォレットのプロファイルを選択・インポートする

各コマンドの `--datadir` で、ネイティブウォレットのプロファイルを選びます。
既存のウォレットに上書きせず、新しいディレクトリにインポートしてください。

```bash
bitcaster-cli --datadir ./wallet-new daemon init --wallet-seed-hex-file ./wallet-seed.hex --nostr-secret-key-file ./nostr-secret-key.txt
bitcaster-cli --datadir ./wallet-new signer show
bitcaster-cli --datadir ./wallet-old signer show
```

シードファイルには、64 バイトを小文字の16進数128文字で記載します。
署名鍵ファイルには、32 バイトを小文字の16進数64文字で記載します。
サイズ制限内の通常ファイルを使い、所有者だけがアクセスできるようにしてください。
シンボリックリンクや、コマンド引数に書いた秘密情報は使用しません。
秘密情報のファイル操作には、POSIX の所有者・権限チェックが必要です。
古いプロファイルと未完了の処理は保持してください。
ディレクトリを選んでも、資金の移動や別のプロファイルの置き換えは行いません。
`daemon init` は鍵をインポートします。ミントから資金を復旧する操作ではありません。

決定的に生成されたプルーフを復旧する場合、先に選択中のプロファイルのデーモンを停止します。

```bash
bitcaster-cli --datadir ./wallet-new wallet recover-seed --recovery-phrase-file ./recovery-phrase.txt --recovery-id recovery-001 --mint https://mint.example --unit msat --acknowledge-seed-disclosure
```

seed recovery では `--recovery-phrase-file` または `--wallet-seed-hex-file` の
どちらか一方を指定します。どちらの file も所有者以外に読ませないでください。
マーケットのポジションも復元する場合は、`--all-conditions` を加えます。コマンドは
公開カタログの各マーケットを mint で確認します。失敗したマーケットがあってもコマンドは
止まりません。出力には、そのマーケットの復旧 ID と失敗した段階が表示され、`failed` は
そのようなマーケットの数を示します。この場合、コマンドは 0 以外の終了ステータスで終了します。
同じ復旧 ID でコマンドを再実行してください。
インポートしたシードで `daemon init` を実行すると、このコマンドを表示します。

プロファイルに設定されたミントを指定します。後の実行でも同じ復旧 ID を使ってください。
この確認オプションは、シードから生成したプルーフ候補をミントに開示することへの同意です。
実行中や未完了のウォレット処理がある場合、復旧を拒否することがあります。
既存ウォレットをその場で置き換える操作ではありません。
スキャンが完了しても、失ったすべてのトークンを復旧できた保証にはなりません。

### Nostr 署名鍵を管理し、プロフィールを読む

ログイン用署名鍵は、ウォレットシードや支払いの受取アドレスとは別です。
公開ステータスから現在のリビジョンを確認します。

```bash
bitcaster-cli signer show
bitcaster-cli signer disconnect --expected-revision <revision>
bitcaster-cli signer connect --expected-revision <revision>
bitcaster-cli signer export --output-file ./new-nostr-backup.txt
bitcaster-cli signer profile
bitcaster-cli signer profile --oracle <hex-or-npub>
```

秘密鍵やパスワードをコマンド引数に書かないでください。
エクスポートは、新しい所有者専用ファイルに秘密の `nsec` を保存します。上書きはしません。
通常の出力には公開ステータスを表示し、秘密鍵は表示しません。
署名鍵を接続または切断する前にデーモンを停止し、`signer show` のリビジョンを指定します。
プロファイルごとに署名鍵とウォレットシードを 1 組だけ保存します。別のアカウントには別の `--datadir` を使ってください。

`signer show` はオフラインで使えます。プロフィールを読む前にリレーを設定してください。
フラグなしで `signer profile` を実行すると、接続中の署名鍵の公開プロフィールを取得できます。
CLI は毎回、選択したリレーからプロフィールを取得します。
別の `signer refresh` コマンドはありません。
プロフィールが見つからない場合も、有効な結果です。表示名は本人確認の証明ではありません。

`signer profile --oracle <hex-or-npub>` で、選択したリレーからオラクルの公開プロフィールを取得します。
オラクルの公開鍵は 64 文字の 16 進数または `npub` で指定してください。
このオプションは読み取り専用です。CLI は `--oracle` と編集用フラグの併用を拒否します。

任意のプロフィール用フラグで、公開する kind-0 メタデータを編集できます。

```bash
bitcaster-cli signer profile --name "Alice" --about "About Alice" --picture "https://example.com/alice.png"
bitcaster-cli signer profile --display-name "Alice A."
bitcaster-cli signer profile --about ""
```

指定したフィールドだけを変更します。空文字列を指定すると、そのフィールドを空にします。
`--name` は正規の `name` を、`--display-name` は `display_name` を設定します。
もう一方の名前フィールドを含む、他のメタデータは変更しません。
プロフィールの編集時は、デーモンを停止する必要はありません。
署名前に、選択したすべてのリレーからの取得を完了する必要があります。
最新のプロフィールを解釈できない場合や取得が未完了の場合、編集を拒否します。
出力では、リレーの受け入れ、拒否、応答なしを区別します。
応答がないことは、そのイベントが拒否された証拠ではありません。
受け入れ後は、次の編集のために署名済みの公開プロフィールを保持します。
ローカルへの保存に失敗した場合は、公開の結果と区別して表示します。
保存が正常に完了した後は、再読み込み後も、リレーの古い応答によって次の編集で
保存済みの情報を失うことを防ぎます。他のクライアントからの同時変更は防げません。
プロフィール編集の `--dry-run` は、通信、秘密情報のロック解除、公開を行わず、入力を検証します。

`--dry-run` は、署名鍵の変更や秘密鍵の出力をせず、予定する操作を表示します。

### ミントとリレーの設定を保存する

```bash
bitcaster-cli mint list
bitcaster-cli mint add https://mint.example
bitcaster-cli mint select https://mint.example
bitcaster-cli mint remove https://other-mint.example
bitcaster-cli relay list
bitcaster-cli relay add wss://relay.example
bitcaster-cli relay remove wss://relay.example
```

ミントの追加は、そのミントの選択も行います。追加と選択では msat 単位への対応を確認します。
最後のミントを削除することはできません。
ミント URL を保存しても、そのミントでの取引に対応するという意味ではありません。
初回リリースの取引には、対応する bitCaster のミントを使います。
変更するのは保存済みの設定です。保有資金や復旧先は変更しません。
CLI が起動したデーモンが動作中なら、再起動して適用します。
それ以外の場合は、デーモンを自分で再起動してください。
設定結果の `--expected-revision` を指定すると、古い状態に対する編集を拒否できます。
`--dry-run` は編集内容を検証・表示します。設定の保存やデーモンの再起動は行いません。

リレー一覧を明示的に `[]` にすると、Nostr リレー通信を行わない設定になります。
代わりの公開リレーは選びません。ミントやエンジンとの通信を無効にする設定ではありません。
公開プロフィールの再取得と、リレー経由の受け取りには、設定済みリレーが必要です。

### ブックマーク、フォロー、通知を管理する

```bash
bitcaster-cli market liked
bitcaster-cli market like <condition-id>
bitcaster-cli market unlike <condition-id>
bitcaster-cli account follows
bitcaster-cli account follow <pubkey>
bitcaster-cli account unfollow <pubkey>
bitcaster-cli account settings
bitcaster-cli account settings set creationNotices off
bitcaster-cli account notices
```

これらのコマンドは、選択した署名鍵に対応するマッチングエンジンのアカウントを使います。
ブックマークにはコンディション ID を指定します。フォローには npub または 16 進数 64 桁の公開鍵を指定できます。
`account follow` と `account unfollow` は署名済みの kind 3 連絡先リストを設定済みのリレーとアカウントの NIP-65 書き込みリレーに公開します。
リレーが公開を確認すると、CLI は `ok: true`、`result.pubkey`、`result.following` を返します。
`result.following` はフォロー時に `true`、解除時に `false` です。
エンジンがリストの取り込みに失敗した場合は、`result` に `engineSyncPending: true` と `code` も含まれます。
取り込みに成功するまで、マーケット作成通知には最後に取り込んだリストを使います。
たとえば、`account-list-full` は通知対象が上限の 5,000 アカウントを超えていることを、`account-contact-list-future` はタイムスタンプが 10 分を超えて未来の時刻を示していることを意味します。
通信障害の場合は `contact-list-transport`、コードのない拒否の場合は `contact-list-import-refused`、その他の取り込み失敗の場合は `contact-list-import-failed` を返します。
連絡先リストのエラーコードは `contact-list-no-answer`、`contact-list-too-large`、`contact-list-invalid`、`contact-list-missing`、`contact-list-stale`、`contact-list-unconfirmed` です。
`liked` は、マーケット情報を取得できなくても、保存済み ID の一覧を省略しません。
`account settings set <name> <state>` の状態には `on` または `off` を指定します。
変更時に `--dry-run` を指定すると、予定する操作を表示します。編集やネットワークリクエストは行いません。
設定名と通知の取得上限は[アカウント API](#アカウント-api)を参照してください。
ブックマークや設定は、ウォレットのプルーフや未完了の支払いのバックアップではありません。

### 保有資産とポートフォリオの見積もりを読む

設定済みのネイティブウォレットで、ローカルの保有資産と任意の評価額を確認します。

```bash
bitcaster-cli wallet positions
bitcaster-cli wallet portfolio --timeframe 1W --page-size 100
bitcaster-cli wallet assets --cursor <nextCursor> --page-size 100
```

`wallet positions` は、ウォレットのコンディショナルトークンの保有記録を読みます。
資産監視は既定で無効です。資産監視が無効な場合や `--offline` を指定した場合、daemon はエンジンに問い合わせません。
この場合、各行は `market: null` になります。取得に失敗した場合も `market: null` になります。
資産監視が有効な場合、問い合わせで保有するポジションの条件 ID をエンジンに送信します。
`market.closed` は取引が終了したかどうかを示します。`market.result` はポジションの状態を示します。
`market.claimableAmountMsat` は受取可能額を msat 単位の整数で示します。

`wallet portfolio` は、`localHoldings` と、それとは別の `monitoring` を返します。
監視状態は `available`、`disabled`、`unavailable` のいずれかです。
監視が無効または利用不可でも、ローカル残高がゼロになったわけではありません。
評価額を取得できても、支出の許可や売却代金の保証にはなりません。

ポートフォリオのレスポンスには、資産の最初のページが含まれます。
続きは、その `nextCursor` を `wallet assets` に渡して取得します。
カーソルは変更しないでください。`nextCursor` が `null` なら終了です。
名前が `Sats` で終わるフィールドの単位は sats です。`Msat` で終わるものは msat です。
金額を合計する前に単位をそろえてください。1,000 msat は 1 sat です。

### 最終期限の警告

条件付きキーセットには、NUT-02 の `final_expiry` を設定できます。
この時刻の後、ミントはそのキーセットの proof に応じる義務がありません。
ウォレットがキーセットの未使用の proof を持つとき、そのキーセットを保有しています。
未約定の注文や保留中の返金がロックしている proof も含みます。
保有するキーセットの `final_expiry` まで 7 日未満のとき、または過ぎているとき、
次の結果は `warnings` 配列を含みます。
`health`、`daemon status`、`wallet balance`、`wallet positions`、
`wallet portfolio`、`order submit`。

```json
{
  "ok": true,
  "result": {},
  "warnings": [
    {
      "code": "conditional-keyset-final-expiry-soon",
      "conditionId": "<condition-id>",
      "keysetId": "<keyset-id>",
      "finalExpiryAt": "2026-11-30T00:00:00.000Z"
    }
  ]
}
```

`code` は変わりません。`finalExpiryAt` は ISO 8601 形式の UTC 時刻です。
警告は金額も proof の秘密も含みません。
CLI は、警告ごとに 1 行を標準エラー出力にも書きます。
警告がない結果は `warnings` フィールドを持ちません。
結果に含まれる警告は最大 32 件で、期限の早いものから並びます。

CLI は、この警告にウォレットのデータだけを使います。ミントにもエンジンにも要求を送りません。
条件の注文は、その条件の各キーセットの `final_expiry` を記録します。
1 つのキーセットだけを使う操作、例えばトークンの受け取りや注文の返金も、これを記録します。
CLI は、完全セットへの分割で得たキーセットについても警告を表示します。
`finalExpiryAt` より前に、ポジションを売るか償還してください。

### Wallet Activity を読む

選択中のウォレットに保存された表示用履歴を取得します。

```bash
bitcaster-cli wallet activity --page-size 25
bitcaster-cli wallet activity --cursor <nextCursor> --page-size 25
```

このローカル読み取りはオフラインで動作します。ミント、エンジン、リレーには接続しません。
ページサイズの既定値は 25 件、最大値は 50 件です。
`nextCursor` は変更せずに渡してください。`null` なら終了です。
カーソルはこのウォレットとプロファイルに属します。別のプロファイルでは使用できません。
ページは追加順で、新しい項目から返します。最初のページで取得対象を固定します。
その後に追加された項目を取得するには、カーソルを指定せずに再開してください。
ページの取得中に、既存の項目の状態が変わる場合があります。

JSON レスポンスは次の形式です。

```json
{
  "ok": true,
  "result": {
    "items": [
      {
        "id": "example-deposit-id",
        "walletId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "type": "deposit",
        "amountSubunits": 1234,
        "baseAsset": "sat",
        "date": "2026-10-06T00:00:00.000Z",
        "status": "completed",
        "txId": null,
        "lightningInvoice": null
      }
    ],
    "nextCursor": null,
    "hasMore": false
  }
}
```

`amountSubunits` は msat 単位の整数です。`baseAsset` が `sat` の場合も同じです。
例の金額は 1.234 sats です。`id` は変化しない表示用の識別子です。
種類には `deposit`、`withdrawal`、`Buy`、`Sell`、`payout_claimed` があります。
状態は `pending`、`completed`、`Failed` です。大文字と小文字を区別します。
`txId` と `lightningInvoice` は、取得できない場合は `null` です。
該当する場合の任意フィールドには、`marketId`、`marketTitle`、`positionId`、
`failureReason`、`tradeDetails` があります。欠落した値を推測しないでください。
確定した取引の詳細には、既知の場合の `orderId`、`fillId`、`outcomeId`、
`tokenSide`、`faceAmountSubunits`、`divisibility` が含まれます。

完了した入金と Claim は、検証済みの受取額を表示します。
完了した Lightning 出金は、手数料を除いた支払い元本を表示します。
送信した Cashu トークンは、すべての proof が使用されるか、回収が完了するまで保留状態です。
トークン全体を回収すると、出金は元本ゼロの `Failed` になり、
理由は `Cancelled; funds reclaimed` と表示されます。
一部を回収した場合、完了金額は受取人が使用した元本だけです。
回収手数料はこの金額に含めません。自分の資金の回収では入金項目を作りません。
ボットへの資金提供と Score の送金は、この出金履歴の対象外です。
アクティビティには、反映済みの Score 購入を 1 件ずつ `score_purchase` として記録します。状態は `completed` です。
復旧では同じ操作の識別子を再利用します。再試行で項目は増えません。

「請求の払戻金を復元」は、新たにウォレットへ反映した払戻金の proof だけを表示します。
`claimRecovery` オブジェクトには、`kind: "retained-claim-payout"`、
`originalOperationId`、`originalStatus: "Failed"`、
`originalFailureCode: 13015` が含まれます。完了状態は復旧を表します。
元の Claim は失敗のままです。既に保持している proof や使用済みの proof では、
新たな受取項目を作りません。そのため、検証済みの過去の払戻金総額が、
復旧による受取額より大きい場合があります。
元の記録に支払い時刻がない場合、`date` は完了をローカルで初めて確認した時刻です。
ミントが処理した時刻の証明ではありません。

独自の GUI や TUI では、`wallet activity --page-size 25` を呼び出し、
`result.items` を `id` で識別して表示できます。
利用者が続きを要求したら `nextCursor` を渡してください。
新しい履歴を表示するには、最初のページから更新します。
`--wallet-id <wallet-id>` で、選択中のウォレットを明示的に確認できます。
ネイティブの履歴には、ブラウザーのキャッシュにある 500 件の制限はありません。
Activity は支出を許可する情報ではなく、全期間の完全な監査履歴でもありません。
資金や復旧状態は、ウォレット残高や操作のコマンドで確認してください。

### 暗号化した Activity をリレーと同期する

```bash
bitcaster-cli wallet activity-sync
bitcaster-cli wallet activity-sync --limit 50 --publish
```

既定のコマンドは、選択中のウォレットの Activity を取り込みます。
有効な Nostr 署名者と設定済みのリレーを使います。
`--wallet-id <wallet-id>` で対象のウォレットを明示的に確認できます。
ローカルの `wallet activity` コマンドはリレーに接続しません。

公開には `--publish` が必要です。ローカルの対象範囲と、
リレーで確認したスナップショットを統合します。
`--limit` はローカルの 1～500 件を選択します。既定値は 100 件です。
保持済みのローカル履歴は削除しません。
リレーの各エンベロープは最大 500 件です。設定できるリレーは最大 16 個です。

公開時には、確認済みの他のウォレットや旧形式の項目を保持します。
保持できないスナップショットは公開しません。
不明なフィールド、不完全なリレー応答、リモートイベントの変更、
公開時刻より古くないリモート時刻、統合後の上限超過は、公開を拒否する理由になります。
暗号化する平文の上限は 65,535 バイトです。
上限に収めるために他のウォレットの項目を削除しません。

`importedRows`、`queryComplete`、`window` と `publication` は別々に確認してください。
公開が拒否されたり失敗したりしても、取り込みは成功する場合があります。
`window.localTruncated` は選択した範囲を表し、ローカルデータの削除を意味しません。
`publication.status` は `not-requested`、`refused`、`acknowledged`、`partial`、
`failed` のいずれかです。`publication.reason` は拒否の理由を示します。
`publication.acknowledgedRelayCount` は受領応答を返したリレーの数です。
受領応答は、永続保存や履歴の完全性を証明しません。

最後の読み取りから公開までの間や、公開後に、別のクライアントがイベントを
置き換える可能性があります。公開を試みた場合は、
`publication.remainingReadPublishRace` がこの制限を示します。
`completeHistory` は常に false です。
この暗号化された表示用の履歴は、支出用 proof のバックアップでも、
資金の復旧を許可する情報でもありません。

### マーケットとウォレットの値を継続して読む

設定済みのデーモンを起動してから、次のいずれかを実行します。

```bash
bitcaster-cli market watch <condition-id> <another-condition-id>
bitcaster-cli market watch --liked
bitcaster-cli wallet watch
```

`market watch` は、異なるコンディション ID を最大 200 件受け付けます。
アウトカムルート ID は指定しません。
`market.snapshot` イベントには、マーケットと各アウトカムの注文板が含まれます。
`--liked` は監視の開始時にエンジンからアカウントのブックマークを取得します。
ブックマークを編集しても、監視対象は変わりません。変更を適用するには監視を再開してください。
`--liked` と明示的な ID は併用できません。ブックマークが 200 件を超える場合は最新の 200 件を監視します。
この場合、`market.liked.selection` に `bookmarkCount` と `warning` が含まれます。
保存済み一覧が空なら、`market.liked.selection` の `state: "empty"` を返して終了します。
open から closed への変化を観測すると、`market.closed` を返します。
観測した変化であり、すべての終了履歴や償還の完了を証明するものではありません。
マーケットの監視には、接続中の署名鍵が必要です。資産監視が無効なら、署名鍵が切断中でも
ローカルウォレットの監視を利用できます。
`wallet watch` は、選択中のウォレットの `wallet.snapshot` イベントを返します。
各スナップショットは、ローカルの保有資産と任意の評価額を分けて表示します。
監視が無効なら、ポートフォリオの取得や価格更新の購読リクエストを送りません。
監視が利用不可でも、ローカルの保有資産の変化は表示します。
評価額の更新購読には、200 コンディションの上限があります。
超過すると評価額は利用不可になります。保有資産を削除したり、一部だけのポートフォリオを最新として表示したりはしません。

出力の各行は 1 個の JSON オブジェクトです。
イベントには `type: "event"`、`event` 名、`data` が含まれます。
一部のイベントには、内部構造を解釈しない `sourceRevision` も含まれます。
接続イベントは `market.connection` または `wallet.connection` です。
状態は `connected` または `reconnecting` です。これは接続状態であり、決済完了ではありません。
再接続後は、新しいスナップショットを使ってください。古い価格を最新として使い続けないでください。
複数の更新が 1 個のスナップショットにまとめられることがあります。
このストリームは、すべての取引を記録するログではありません。

Ctrl+C で監視を終了します。注文やウォレット操作は取り消しません。
`type: "error"` の行が返ると、コマンドは終了コード 1 で終了します。
`type: "complete"` はストリームの終了を示します。支払いの完了ではありません。
出力にプルーフの秘密情報は含まれませんが、非公開のウォレット情報が含まれる場合があります。
保存した出力は、他のウォレット記録と同じように保護してください。

### オンチェーンで bitcoin を入金する

`--bitcoin-network` にミントのネットワークを指定してください。デーモンは別のネットワークのアドレスを拒否します。
すべてのコマンドで同じ設定を使ってください。

```bash
bitcaster wallet onchain deposit --amount <sat>
bitcaster wallet onchain show <quoteRecordId>
```

`deposit` は、sats 単位で指定した整数の金額がミントの制限内か確認します。
`address` を返します。bitcoin は送金しません。
`quoteRecordId` と `quoteId` を保存してください。`expiryUnixSeconds` に期限があれば、その期限までにアドレスに bitcoin を送金してください。
承認と残高への反映については[オンチェーンでの入出金](/ja/technical/reference/payments/#オンチェーンでの入出金)を参照してください。

見積もりの状態を確認するため、デーモンを起動したままにしてください。
`show` は `quoteRecordId` でローカルの記録を読みます。
その後、設定したミントに見積もりを 1 回だけ問い合わせます（上限 5 秒）。
ミントが検出した出力を報告すると `payments` を追加します。
各項目には `outpoint`、`amountMsat`、`confirmations`（0 は未承認）、`eligible` があります。
`payments` は表示専用です。
問い合わせに失敗した場合や、ミントが報告しない場合は含まれません。
`--json` を指定しない場合は、送金ごとに 1 行を標準エラー出力に書きます。
`amountPaid` と `amountIssued` の単位は msat です。`status` が `issued` なら、
ミントは記録済みの支払いの全額に対して ecash を発行済みです。
`pending` は入金が未完了であることを示します。未払いの見積もりは `unpaid` または `expired` になります。
ミントが見積もりを認識しない場合は `unknown` になります。

ミントに問い合わせて未発行分の ecash を要求するには、ミントの `quoteId` を使ってください。

```bash
bitcaster wallet onchain recover --quote <quoteId> [--counter-start <n>]
```

ローカルの記録がない場合、デーモンは同じウォレットのシードから導出した NUT-20 の見積もり用の鍵を最大 1,000 個調べます。
`--counter-start` は最初のカウンターを指定します（既定値は `0`）。
0 から 999 までに一致する鍵がなければ、`--counter-start 1000` を試してください。

### オンチェーンで bitcoin を出金する

```bash
bitcaster wallet onchain withdraw --address <address or BIP21> --amount <sat> [--fee <index>]
bitcaster wallet pay status <operationId>
```

Bitcoin アドレスまたは BIP21 の `bitcoin:` URI を使ってください。デーモンは `--bitcoin-network` の設定に合わないアドレスを拒否します。
金額は sats 単位で正の整数を指定してください。URI に金額があれば、その金額と一致する必要があります。

ミントが提示する手数料の選択肢が 1 つだけなら、CLI が自動で選びます。
選択肢が複数ある場合は `--fee` が必須です。
省略すると、CLI は `result.feeOptions` を標準出力（`stdout`）に表示し、支払い前に終了します。
一覧から `feeIndex` の値を 1 つ選び、`--fee` に指定して `withdraw` を再実行してください。
支払いの前に、CLI は `feeOptions`、`feeIndex`、`feeReserveMsat`、`totalWalletDebitMsat`、`operationId` を標準エラー出力（`stderr`）に書き出します。

`operationId` を保存してください。`wallet pay status` でローカルの記録を確認できます。
`state` が `pending` の間、ウォレットは ecash を確保したままにします。同じ出金を再実行しないでください。
デーモンは再起動後も、同じ出金の見積もりを自動で確認します。
ブロードキャスト後は、状態の確認時に `outpoint` が返ることがあります。これはトランザクション ID と出力番号（`txid:vout`）を示します。
支払いが確定するのは `paid` の場合だけです。`unpaid` は支払いが行われなかったことを示します。ウォレットは未使用の入力を解放し、使用済みの入力を削除済みです。

### 支払いリクエストで受け取る

`wallet request create` は、設定済みミント向けに、金額を固定しない msat のリクエストを保存します。
返された `encoded` を送信者に渡してください。受取アドレスはログイン用署名鍵ではなく、
ウォレットシードに属します。署名鍵が切断中でも、リクエストのコマンドは利用できます。
リレー経由の受け取りには、設定済みリレーと起動中のデーモンが必要です。
`wallet request status <request-id>` または `wallet request watch <request-id>` で確認します。
ウォレットへの反映が確定するのは `credited` の場合だけです。`pending` は完了ではありません。`failed` は確定した失敗です。
未完了の受取記録には `wallet request recover <request-id>` を使います。
監視を停止しても、リクエストや受信処理は取り消しません。
受け取りの手順は[入金・出金・ミント手数料](/ja/technical/reference/payments/)を参照してください。
支払いには [`wallet request pay`](/ja/technical/reference/payments/#cashu-の支払いリクエストに支払う) を使います。

### ウォレットなしで注文を見積もる

次のコマンドには、カタログが返す公開マーケット ID を指定します。

```bash
bitcaster-cli order capacity --market <market-id> --side Buy
bitcaster-cli order preview --market <market-id> --side Buy --amount-msat 1000
```

`--amount-msat` は注文の額面金額です。支払予算ではありません。
選択したアウトカムの No ポジションには `--token-side Complement` を追加します。
売却の見積もりには `--side Sell` を指定します。
明示的な価格上限または下限には、マーケットの価格単位で `--price` を指定します。
`--price` を省略すると、サーバーが Auto の制限価格を返します。
CLI はその価格を取得してから、指定数量の注文を見積もります。
注文板が変わっても、制限価格を緩めません。

プレビューの出力には `request` と `preview` が含まれます。
CLI は[注文枚数のヒント](/ja/technical/reference/orders/#注文のルール)がある場合、標準エラー出力に表示します。
標準出力の JSON は変わりません。
リクエストの公開フィールド `faceAmountSubunits` の単位は msat です。
Auto の制限価格を取得できない場合、`preview` は `null` です。
`capacity` には、利用可能な数量に関するサーバーのレスポンスが保持されます。
数量の見積もりコマンドは、公開 capacity レスポンスをそのまま返します。
これらの見積もりは流動性を予約しません。ウォレットの準備手数料も含みません。
ウォレットの資金やシェアが十分にあることも保証しません。

### 手数料を承認して注文を送信する

公開注文板の見積もりは、ウォレットを調べません。
`order fee-preview` を使うと、ウォレットの準備手数料と、任意のプルーフ統合手数料も確認できます。
このコマンドには設定済みのネイティブウォレットが必要です。資金は使いません。

```bash
bitcaster-cli order fee-preview --market <market-id> --outcome <outcome-id> --side Buy --price 420 --amount-msat 1000 > fees.json
```

`ok` が `true` であることを確認してください。
`result.request` と `result.feeFacts` を確認してください。
request は、同意した取引代金の制限を手数料とは別に保持します。
Buy は `maxQuotePaymentSubunits`、Sell は `minQuotePaymentSubunits` を使います。
反対側の値は `null` です。金額の単位は msat です。
制限を明示する場合は、手数料の見積もりと注文の送信の両方で、
Buy に `--max-quote-payment-msat`、Sell に `--min-quote-payment-msat` を指定します。
非負の安全な整数を使ってください。反対側のフラグは指定しないでください。
各手数料には対象資産が指定されています。異なる資産の手数料を、すべて通常の現金であるかのように合計しないでください。
成功した JSON 出力は、変更せずに保存してください。
その注文内容と手数料を承認するには、同じ注文にファイルを渡します。

```bash
bitcaster-cli order submit --market <market-id> --outcome <outcome-id> --side Buy --price 420 --amount-msat 1000 --fee-consent-file fees.json
```

価格と金額は例です。推奨する取引条件ではありません。
注文内容や手数料の計画が変わると、ウォレットは拒否します。
手数料の増加を自動で承認しません。拒否された場合は、新しい見積もりを確認してから承認してください。
明示的な `--price` は、指定した制限価格のままです。
省略すると、Auto が見積もり用の制限価格を決めます。その後の変化によって再承認が必要になることがあります。
見積もりは流動性の予約ではありません。送信時に拒否されることもあります。
約定ごとの制限価格だけでは、見積もりの合計額を保護できません。
承認した合計額の制限は、同じ額または有利な額を許可します。
不利な額になった場合は、FOK 注文全体を拒否します。手数料は、この制限とは別です。

ウォレットが Buy の代金を払えない場合、手数料の見積もりと注文の送信は
`code: "insufficient-funds"` を返します。ウォレットは何も予約せず、注文も送信しません。
`result.requiredMsat` は、手数料を含めて注文に必要な金額です。
`result.availableMsat` は、その注文にウォレットが使える金額です。

署名付き取引コメントを付けるには、`--comment` と `--market-url` を一緒に指定します。
クエリやフラグメントを含まない、正確な Web マーケット URL を使ってください。
コメントは注文に添付されます。独立したコメント投稿ではありません。
`--dry-run` は、デーモンへの接続や支払いをせずにリクエストを表示します。
注文が約定できることや、ウォレットが準備できることは保証しません。

送信結果が不確定な場合は、返された識別子を保存してください。
別の注文を開始する前に、状態や復旧状況を確認してください。
注文の失敗は、それ以前のウォレット準備が取り消されたことを意味しません。

### マーケットに資金を提供する

確定した資金提供額は、ウォレットなしで取得できます。

```bash
bitcaster-cli market funding <condition-id>
```

`ammBotBudgetSubunits` は、確定した資金提供額です。単位は msat です。
ボットの現金残高や、約定できる取引量ではありません。
`fundingRevision` は内部構造を解釈しない文字列、または `null` です。数値として解析しないでください。
このレスポンスは、ボットの新しい注文が利用可能になったことを保証しません。

設定済みのネイティブウォレットで、資金提供を見積もって実行します。

```bash
bitcaster-cli market funding-quote <condition-id> --amount-msat 8000
bitcaster-cli market fund begin <condition-id> --amount-msat 8000 --max-wallet-debit-msat 8002
```

金額は msat 単位の例です。8,000 msat は 8 sats です。
見積もりでは、資金の予約や送金を行いません。
`grossFundingMsat` は、受取側の受取手数料を差し引く前の送金額です。
`totalWalletDebitMsat` は、ウォレットの準備手数料を含む支払総額です。
`netFundingMsat` は、送金額から受取手数料の見積額を差し引いた資金提供額です。
見積もりを確認してから、支払総額の上限を指定してください。
ウォレットは、新しい支払いを準備する前にこの上限を再確認します。
`begin` は、実行するたびに新しい支払いを要求します。
資金提供は補助金です。ボットの資金を引き出す権利が得られる預金ではありません。

`ok` だけでなく、`result.delivery.state` を確認してください。
`pending` と `received` は資金提供の計上完了を示しません。`credited` が完了を示します。
`rejected` の場合は、拒否された支払いの送金 ID で `wallet reclaim <transfer-id>` を実行します。
`reclaim-quote` にはミントの手数料を差し引いた回収額が表示されます。
その手数料を承認するには、同じコマンドに `--fee-msat <fee>` を付けて再実行します。

結果が保留中または不確定の場合は、同じ送金を再開します。

```bash
bitcaster-cli market fund resume <condition-id> <transfer-id>
```

返された送金 ID、または不確定な結果の試行 ID を使ってください。
不確定な結果には `resumeCommand` も含まれます。
最初の支払いを再試行するために、新しい支払いを開始しないでください。
`market funding-head <condition-id>` は、現在のローカル送金を `result.head` に返します。
そのマーケットへの資金提供記録がウォレットにない場合、値は `null` です。
このローカル記録は、公開されている資金提供総額ではありません。

### Botの手数料の分配を換金する

資金を提供した各マーケットの[Botの手数料の分配](/ja/technical/reference/market-funding/#botの手数料の分配)を一覧表示し、換金します。

```bash
bitcaster-cli market funder-share list
bitcaster-cli market funder-share cash-out <condition-id>
```

`result.shares` には、マーケットごとの `state` と `amountMsat` が含まれます。
換金できるのは `payable` のものだけです。
`result.unfinished` には、このウォレットが開始し、まだ完了していない支払いが含まれます。
エンジンが応答しない場合、`ok` は `false` ですが、`result.unfinished` は確認できます。

`ok` だけでなく、換金の `result.state` を確認してください。

- `paid`: ウォレットがecashを受け取りました。
- `pending`: 結果が確定していません。同じコマンドをもう一度実行すると、同じ支払いを続けます。
  エラーの後も同じです。
- `not-payable`: 換金できる状態ではありません。進行中の支払いはありません。
- `paid-elsewhere`: エンジンは、このアカウントの別のウォレットに支払いました。

### 注文の結果を待つ

```bash
bitcaster-cli order wait <market-id> <order-id> --timeout-ms 30000
```

待機時間の既定値は 30 秒です。上限は 5 分です。
結果には、エンジンとローカルの最新注文状態が含まれます。
`wait.status: "terminal"` は、エンジンの注文が終了し、進行中の決済グループが
ないことを示します。約定、拒否、失敗の区別は、エンジンの状態で確認してください。
この結果はウォレットの復旧完了を保証しません。
`wait.status: "timed_out"` の場合、終了コードはゼロ以外になります。
タイムアウトは監視だけを停止します。注文の取消や準備の取消は行いません。
同じ注文 ID で再確認してください。
`failed` の注文では、`bitcaster-cli order settlement-failure <market-id> <order-id>` が、
出力がすでに使われていた場合の理由、または `null` を返します。
`bitcaster-cli score history` は、最近の Participation Score の変動を返します。

### 結果判定済みポジションを償還する

結果判定後に、設定済みのネイティブウォレットで選択したポジションを1件償還します。

```bash
bitcaster-cli wallet claim <condition-id> Alpha
bitcaster-cli wallet operations --kind ctf-redeem
```

保存済みポジションの正確な `outcomeCollection` を指定してください。
`Alpha` はラベルの例です。大文字と小文字を正確に保持してください。
`|` を含むコレクションは、`'Beta|Gamma'` のように引用符で囲んでください。
コマンドは、そのコンディションとアウトカムコレクションだけを選択します。
他のポジションの償還や、コンディション全体の廃止は行いません。

`ok` だけでなく、`result.legs` の各項目を確認してください。
各項目には `operationId`、`keysetId`、`state`、`payoutAmountSubunits` が含まれます。
状態は `completed`、`losing`、`pending` のいずれかです。
完了した項目の `payoutAmountSubunits` は、手数料を差し引いた通常の現金の受取額です。単位は msat です。
ミントの手数料は受取額を減らします。手数料によって償還が経済的に成立せず、拒否される場合があります。
ポジションの額面金額がそのまま受取額になる保証はありません。
`losing` の結果でも、保有記録とプルーフ履歴は残ります。
この claim コマンドは、負けたポジションの保有記録を削除しません。

コマンドはミントから結果を読みます。ミントに結果がない場合は、設定された Nostr リレーのオラクルアテステーションを読みます。エンジンは必要ありません。
まだ結果を読めない場合、コマンドはコード `position-claim-result-unavailable` で拒否し、何も保存しません。
オラクルが結果を公開した後に、もう一度実行してください。

結果が `pending` の場合やレスポンスを受け取れなかった場合は、同じ claim コマンドを再実行してください。
`bitcaster-cli wallet recover` でも、準備済みの償還を再開できます。
復旧は保存済みの操作を使います。別の償還を準備しません。
返された操作 ID を使い、`wallet operations --kind ctf-redeem` で状態を確認してください。
この状態出力には、プルーフ本体、秘密情報、アテステーションの witness は含まれません。

### 負けが検証済みの保有記録を除外する

最初に、正確なコンディションとアウトカムコレクションで `wallet claim` を実行してください。
除外する各プルーフには、負けを検証したミントの結果が保存されている必要があります。
エラー文、不確定な結果、経済的に成立しない償還は、除外の根拠になりません。
コレクションとラベルの大文字・小文字は、上の説明に従って正確に指定してください。

非公開のプレビューファイルを作成し、JSON 出力全体を確認します。

```bash
preview_file=$(mktemp)
bitcaster-cli wallet remove-preview <condition-id> Alpha > "$preview_file"
```

`ok` が `true` であることを確認してください。
`result.conditionId`、`result.outcomeCollection`、`result.mintUrl`、`result.targets` を確認してください。
外側の `ok` と `result` を含む出力全体を、変更せずに保存してください。
ファイルにプルーフの秘密情報は含まれませんが、非公開のウォレット情報が含まれます。
他の人がアクセスできない状態を保ってください。
`--preview-file` は、サイズ上限内の通常ファイルを必要とします。
グループとその他のユーザーには、アクセス権限を設定しないでください。
シンボリックリンクは拒否します。このファイル確認は Windows に対応していません。

損失を明示的に承認し、このバッチだけを除外します。

```bash
bitcaster-cli wallet remove --preview-file "$preview_file" --acknowledge-loss
```

プレビューは、ウォレットプロファイル、ミント、ポジション、正確なプルーフを指定します。
1 バッチの上限は 256 プルーフです。バイト数の上限で、これより小さくなる場合があります。
ウォレットは、保留中または予約済みのプルーフと、変更済みまたは不確定な対象を拒否します。
対象を変更する前に、バッチ全体を拒否します。
変更された保有記録から、代わりのプルーフを選びません。

`result.state`、`result.retiredProofCount`、`result.moreProofsRemain` を確認してください。
`state: "completed"` は、承認したバッチの除外完了を示します。
その他のプルーフは引き続き表示されます。
`moreProofsRemain` が `true` の場合は、新しいプレビューを作成してください。
後続のバッチごとに、別途承認してください。
除外済みのプルーフは、アクティブなポジションとプルーフ選択の対象から外れます。
ウォレットは、プルーフ本体と操作履歴をローカルに保持します。
再インポートしても、除外済みのプルーフはアクティブな利用に戻りません。
除外にはバックアップもネットワークリクエストも必要ありません。
監視は任意で、非同期に行います。プライバシーモードでは監視リクエストを送りません。
どちらのコマンドも、`--dry-run` で実行せずにデーモンへのリクエストを表示できます。
`remove` では、このオプションでもプレビューファイルを検証します。

## 公開契約

`GET /api/v1/market-tags` は、既定では掲載中で取引可能なマーケットのタグごとの件数を返します。
`bitcaster-cli market tags` では `--prefix` と `--state <Open|All>` を任意で指定できます。
`--state All` を指定すると、掲載中で取引が終了したマーケットも含みます。
サーバーは `prefix` または `limit` が無効なら `400`、リクエストが多すぎる場合は `429` を返します。
カタログを利用できない場合は `503`、リクエストがタイムアウトした場合は `504` を返します。

`GET /api/v1/markets/{conditionId}/comments` は各コメントに必須の `trade`
フィールドを返します。正確な確定 fill の座標がない場合、この値は `null` です。
座標がある場合、`fillId`、`outcomeId`、`executedAt`、`price`、
`priceDenominator` を含みます。座標には、公開取引履歴と同じ primitive outcome の
価格と時刻を使います。コメントの署名済み `createdAt` は別の値です。

注文の意図が分かる場合、`trade.authorTrade` はコメント投稿者の注文の意図を示します。
`side`（`Buy` または `Sell`）、`outcomeId`（選択したアウトカム）、
`tokenSide`（`Outcome` または `Complement`）を含みます。取引の説明文には、
これらの値を使います。`trade.outcomeId` と `trade.price` の primitive 価格座標を
置き換える値ではありません。同じ fill の両参加者で、注文の意図が異なる場合があります。
`authorTrade` がない場合、または `null` の場合、注文の意図は不明です。
価格座標から購入や選択したトークンを推測しないでください。

`trade.faceAmountSubunits` は、そのコメントに関連する確定 fill の数量です。
注文全体の数量やユーザーの支払額ではありません。`null` は数量が不明なことを示します。
この endpoint は最大 500 件のコメントを保持します。完全なコメント履歴ではありません。
`tradeValueSubunits` は、コメントが付いた注文の取引額で、単位は msat です。
`sort=top` は、この値で順位を付けたトップコメントを返します。運営者が非表示にしたコメントは、
すべての読み込みから消えます。これらのフィールドとチャットの操作は、
[チャットとコメント](/ja/technical/reference/market-chat/)を参照してください。
オラクルの結果説明は、有料の取引コメントとは別です。
確定した約定の座標を提供しません。
[結果の報告と報酬受取](/ja/technical/reference/resolution/)を参照してください。

### アカウント API

`/api/v1/account/` 以下のすべてのリクエストに [NIP-98](/ja/technical/protocol/authentication/) で署名します。
VAPID 公開鍵の取得には署名が不要です。

| 公開リクエスト | レスポンス |
| --- | --- |
| `GET /api/v1/web-push/vapid-public-key` | `publicKey`。非圧縮の P-256 公開鍵をパディングなしの base64url で表します。 |

#### ブックマーク、フォロー、設定

一括追加を含め、ブックマークの各 `conditionId` には 1 ～ 128 桁の 16 進数を使います。
パスの値または本文が無効な場合は `400`（`account-invalid-request`）を返し、何も変更しません。
未登録のマーケットへのブックマークの `PUT` は、自動追加の場合も `404`（`account-market-not-found`）を返すことがあります。
ブックマークとフォローの変更は冪等です。ブックマークの `PUT` と `DELETE` ではボディを空にします。

| 署名付きリクエスト | 動作 |
| --- | --- |
| `GET /api/v1/account/bookmarks` | `conditionIds` を新しい順に最大 1,000 件返します。 |
| `PUT /api/v1/account/bookmarks/{conditionId}` | 登録済みのマーケットを追加します。未登録の場合は `404` を返します。 |
| `DELETE /api/v1/account/bookmarks/{conditionId}` | ブックマークを削除します。 |
| `PUT /api/v1/account/bookmarks/{conditionId}/automatic` | 注文を受け付けるたびに送信します。`autoBookmark` がオンの場合だけマーケットを追加します。 |
| `POST /api/v1/account/bookmark-backfill` | ポジションがあるマーケットの ID を、新しいポジションから順に 1 ～ 1,000 件、`conditionIds` で送信します。 |
| `GET /api/v1/account/follows`                           | 最大 5,000 件の `pubkeys` と、初回取り込みまでは null の `createdAt`、`eventId` を返します。                                                                                        |
| `PUT /api/v1/account/follows`                           | `contactList` に認証者が署名した kind 3 イベントを指定します。上限は 512 KiB で、未来の時刻は 10 分先までです。新しいイベントだけを取り込み、同時刻なら ID が小さい方を採用します。 |
| `GET /api/v1/account/settings` | `autoBookmark`、`resolutionNotices`、`creationNotices` を返します。 |
| `PUT /api/v1/account/settings/{setting}` | このうち 1 つの設定名を指定します。`{"enabled":true}` または `{"enabled":false}` を送信します。 |

一括追加では、ブックマークの上限まで登録済みのマーケットを追加します。追加済みのものと削除したものは除きます。
このアカウントで一括追加を実行済みの場合や、`autoBookmark` がオフの場合は何も変更しません。
フォローの取り込みは変更 1 回として数え、`200` と現在の一覧を返します。他の変更は成功時に `204` を返します。
連絡先リストのタイムスタンプがサーバーの時刻より 10 分を超えて進んでいる場合は `400`（`account-contact-list-future`）を返します。
ブックマークの上限を超える場合、または自分を除く有効な `p` 鍵が重複を除いて 5,000 件を超える場合は `409`（`account-list-full`）を返します。

#### プッシュ通知の登録と最近の通知

購読の `applicationServerKey` に VAPID 公開鍵を使います。
鍵が変わった場合は購読し直します。`replacesRegistrationId` に以前の ID を指定して新しい購読を登録します。

| 署名付きリクエスト | 動作 |
| --- | --- |
| `POST /api/v1/account/push-registrations` | ブラウザーの購読情報から `endpoint`、`p256dh`、`auth` を送信します。`registrationId`（UUID）、`pushServiceHost`、`registeredAt` を返します。 |
| `GET /api/v1/account/push-registrations` | 有効な登録の一覧 `registrations` を古い順に返します。各項目には上記 3 つのレスポンスフィールドが含まれます。 |
| `DELETE /api/v1/account/push-registrations/{registrationId}` | ID が一致する有効な登録だけを終了します。無効な登録の ID では何も変更しません。 |
| `DELETE /api/v1/account/push-registrations` | 署名した `created_at` より古い、このアカウントのすべての登録を終了します。 |
| `GET /api/v1/account/notices` | 過去 30 日間の `notices` を新しい順に最大 100 件返します。ページ分割はありません。`numeric` には `exclude`（既定）、`include`、`only` を指定できます。数値マーケットの通知の種類は `ended` か `successor` で、`feed` と `slot` を含みます。`ended` には `reason`（`knock-out`、`end-date`、`outage`、または null）も含まれます。 |

対応するプッシュサービスの正規の HTTPS URL を使います。ポートは 443 です。ユーザー情報は含めません。
非圧縮の P-256 公開鍵（`p256dh`）と 16 バイトの秘密値（`auth`）はパディングなしの base64url で符号化します。
同じアカウントで同じエンドポイントと鍵を送ると、有効な登録を返します。
別のアカウントで同じエンドポイントを登録すると、以前の登録が終了します。
有効な登録はアカウントごとに 10 件までです。次に登録すると、最も古い登録が終了します。
プッシュサービスが `404` または `410` を返すと、そのエンドポイントの登録が終了します。

アプリの起動時と再表示時に通知を取得します。エンジンは現在のブックマーク、フォロー、通知設定を使います。
各通知には `noticeId`、`kind`、`conditionId`、`occurredAt` があります。
`creatorPubkey` は `created` の場合は作成者の公開鍵、`resolved` の場合は null です。
この読み取りと [Web Push](/ja/technical/reference/web-app/#ブックマークフォローweb-push) の重複は
`noticeId`（`{conditionId}-resolved` または `{conditionId}-created`）で判別します。
Web Push のペイロードには `noticeId`、`kind` と小文字の 16 進数 64 桁の `conditionId` を使います。
Web Push には必ず `title` と、`resolved` なら `outcome`、`created` なら `creatorName` が含まれます。

#### 競合とリクエストの制限

設定や登録の変更には、同じ対象の前回の変更より新しい NIP-98 の `created_at` を使います。
時刻の精度は 1 秒です。古い変更には `409`（`account-stale-change`）を返します。
アカウントごとの既定の上限は、読み取りが毎分 60 回、ブックマーク、フォロー、設定の変更が合計で毎分 30 回、
プッシュ通知の登録の変更が毎時 10 回です。送信元アドレスごとに、変更は毎分 120 回、公開情報の読み取りは毎分 60 回までです。
拒否された試行も数えます。`429` の場合は `Retry-After` が示す時間を待ちます。
通知と VAPID 公開鍵の取得先が利用できない場合は `503` を返すことがあります。

### Nostr の公開プロフィール

次の 3 つの操作には認証が不要です。プロフィール情報は信頼できないデータとして扱います。
429 または 503 の場合は `Retry-After` が示す時間を待ってから再試行します。

- `GET /api/v1/nostr-profiles?pubkeys=…`（`getNostrProfiles`）には、鍵を 1～50 個、カンマで区切って指定します。
  各鍵は小文字の 16 進数 64 桁です。`profiles` 配列はリクエスト順に `pubkey`、`name`、`picture` を返します。
  名前は表示前に無害化します。読み込み中は中立的なプレースホルダーを表示します。値が null の場合は短縮した npub と既定のアイコンを使います。
- `GET /api/v1/nostr-profiles/{pubkey}/picture?v=…`（`getNostrProfilePicture`）は最大 256 × 256 px の WebP を返します。
  返された `picture` の URL を変更せずに画像として使います。画像を読み込めない場合は既定のアイコンを表示します。
- `POST /api/v1/nostr-profiles`（`pushNostrProfile`）で、最大 30 分の反映待ち時間を短縮できます。
  リレーの受け入れ後、署名済みの kind-0 イベントを NIP-01 の JSON 形式（最大 128 KiB）で送信します。
  古いため更新できないイベントでも、有効なら 204 が返ります。

### プロフィール画像のアップロード

`POST /api/v1/nostr-media`（`uploadNostrMedia`）に PNG、JPEG、WebP のいずれかの画像を 1 枚（最大 5 MiB）送信します。
サーバーはファイルの先頭のバイト列で形式を判定し、Blossom サーバーを選びます。
両方のイベントに同じアカウントの鍵で署名します。

- NIP-98 の `payload` タグには送信するバイト列の SHA-256 を指定します。
- `X-Blossom-Authorization` には `Nostr`、空白 1 文字、署名済み BUD-02 イベントの JSON を base64url で符号化した文字列を順に指定します。
  kind は 24242、`t` は `upload`、`x` は小文字の 16 進数の SHA-256、`expiration` は現在より後で 1 時間以内の Unix 時刻（秒）です。

200 の場合は `url`（認証情報、クエリ、フラグメントのない HTTPS）、`sha256`、`size`（バイト）、`type`、`uploaded`（Unix 時刻、秒）を確認します。
パスは `/<sha256>` または `/<sha256>.<ext>` です。拡張子は画像形式と一致する必要があります（`png`、`jpg`、`jpeg`、`webp`）。
URL を kind 0 の `picture` として公開し、上記の手順でイベントを送信します。
サーバーは画像が無効なら `400`（`invalid-nostr-media`）、認証失敗なら `401` を返します。
アップロード許可が無効なら `403`（`nostr-media-unauthorized`）、サイズ超過なら `413` を返します。
アカウントごとに 1 時間に 10 回までです。送信元アドレスとサービス全体の上限もあります。
`429`（`nostr-media-rate-limited`）の場合は `Retry-After` が示す時間を待ちます。
アップロードに失敗した場合や画像の記述情報が無効な場合は `502`（`nostr-media-upstream-failed`）を返します。

### マーケットの購読

公開 market hub の `JoinMarket` には、API が返す登録済みの正確なマーケット ID を指定します。
認証は不要です。接続ごとに最大200件のマーケットを購読できます。
この上限はポートフォリオの購読上限とは別です。
また、接続ごとに10秒間の区間につき最大200回の `JoinMarket` 呼び出しを受け付けます。
重複した ID、不正な ID、未登録の ID を指定した呼び出しも、この回数に含みます。

重複した購読要求が成功すると、購読数を増やさずに現在のスナップショットを返します。
拒否された購読要求は、購読の成立を意味しません。即時再試行を繰り返さないでください。
不要になった購読は `LeaveMarket` で解除してください。
再接続後は、引き続き必要な ID に対して `JoinMarket` を送信してください。

### コメントと価格履歴の更新

`GET /api/v1/markets/{conditionId}/price-history` は、反映済みの最新の履歴をすぐに返します。
source position は受け付けず、新しい取引を待ちません。サーバーは、履歴に取引が
反映された後に `ConfirmedTradeRecorded` を送信します。この待機には制限時間があります。
制限時間を過ぎた場合も、サーバーは通知を送信します。通知を受け取るたびと再接続後に、
履歴を再取得してください。

コメント endpoint は `minimumEventOrder` と `refresh=true` を受け付けます。取得したイベント位置を
変更せずに `minimumEventOrder` に渡してください。再接続後は `refresh=true` を使います。
サーバーは現在の source position を一度だけ取得します。その位置まで反映した後に
snapshot を返します。今後発生するすべてのイベントを待つわけではありません。

どちらのレスポンスも `snapshotEventOrder` を含みます。
これは、その snapshot に反映済みと確認した source position です。
このフィールドは `null` を許容します。コメントの snapshot が `null` の場合、次の
`minimumEventOrder` リクエストに使える位置はありません。代わりに `refresh=true` を使ってください。
イベント位置は不透明な値として扱ってください。クライアント側で解析や比較をしないでください。
コメントの読み取りは、読み取り期限内に必要な位置までの反映を確認できない場合に `503` を返します。
価格履歴の読み取りは、履歴を提供できない場合にだけ `503` を返します。
これは、サーバーが履歴を作成または再開している間か、サーバーの障害の後に発生します。
前の表示を保持し、更新できないことを示してください。
このレスポンスを空のリストや価格ゼロとして扱わないでください。

価格履歴は、サーバーの評価時刻 `asOf` も含みます。
選択した履歴期間には、この時刻を使ってください。
更新後は、選択した期間のデータ全体を置き換えてください。
古い sample を新しいレスポンスに結合しないでください。
確定価格がないアウトカムは、価格不明のままです。
指定した日時には、その日時以前の最後に保持された確定価格を使ってください。
最初の確定取引より前の価格を作らないでください。
別のアウトカムのサンプルがない場合も、新しい価格は発生しません。
既存のカテゴリカル価格のステップも削除しません。

SignalR の `MarketCommentsChanged { conditionId, eventOrder }` は、
公開コメントの source が変更されたことを示します。
`ConfirmedTradeRecorded` も `latestConfirmedTrade.eventOrder` に source position を含みます。
`MarketCommentsChanged` は、コメントの snapshot の準備完了を保証しません。
どちらの位置も、次の上限付きのコメント読み取りに渡してください。
`ConfirmedTradeRecorded` は通常、価格履歴に取引が反映された後に届きます。
サーバーの待機が制限時間に達した場合は、通知が先に届くことがあります。
その場合、後の読み取りまで履歴に取引が含まれないことがあります。
配信は best effort です。
再接続後は、最終取引価格が変わっていない場合も更新してください。

初回と通常のイベントによる読み取りは、すぐに開始します。読み取りが失敗した場合は、
コメントの source の下限を保持します。現在の snapshot を適用するまで、上限付きバックオフとジッターで
再試行します。次のイベントを待たないでください。復旧中は既存の表示を保持します。
ルートが変わった場合、または読み取りが成功した場合は再試行を停止します。
正常な表示を定期的に取得する処理ではありません。

単一注文の受付レスポンスは、表示通知の配信を待ちません。通知は HTTP レスポンスの前にも
後にも届く場合があります。進捗は注文状態と確定した決済状態で確認してください。
表示の更新だけでは決済の完了を証明しません。レスポンスを受け取れなかった場合は、
別の注文を送信する前に元の注文を確認してください。

両方の hub は、表示の更新を復旧するために `ResyncRequired` を送信できます。
market hub の `{ token, conditionId }` は、購読中の該当 condition の再取得を要求します。
`conditionId` が `null` の場合は、現在購読中のすべての condition が対象です。
認証済み order hub の `{ token }` は、現在のユーザーの処理中の注文状態を再取得します。
マーケットへの資金提供が反映されたときも、order hub は支払者に `ResyncRequired` を送信し、
クライアントは保留中の支払いの状態を再取得します。
token は小文字の16進数32文字です。イベント位置ではなく、不透明な再取得識別子として扱います。
condition ID は小文字の16進数64文字です。不正な通知は拒否してください。

再取得中は既存の表示を保持します。現在の注文板、価格履歴、コメント、影響を受ける
Portfolio の評価額を通常の API から再取得します。source position がないコメントには
`refresh=true` を使います。価格履歴にオプションは不要です。必要な読み取りがすべて成功し、現在のルートまたはウォレットに
適用された後にだけ復旧を完了します。後続の通知がなくても、失敗した復旧は上限付きの
バックオフとジッターで再試行します。重複した要求をまとめます。復旧中に別の通知が来た場合は、
次の復旧要求を1つ保持します。古いルートやウォレットの処理は中止します。
復旧に成功した後はポーリングしません。再接続時の再取得も維持します。
この通知は残高、支出権限、custody state を含みません。

`GET /api/v1/markets/{conditionId}/registration` は、コンディション1件の公開登録情報を
返します。マーケット作成のレスポンスを受け取れなかった場合に、登録を確認するために使います。
`404` は登録がないことを示します。それ以外のエラーを未登録として扱わないでください。
フィールドとクライアント側の確認方法は
[Market Catalogue API](/ja/technical/protocol/market-catalogue/) を参照してください。

マーケット作成とカタログのレスポンスに含まれるアウトカムIDと省略可能な表示メタデータは、
[Market Catalogue API](/ja/technical/protocol/market-catalogue/) を参照してください。

読み取り専用の取引見積もり、約定可能な数量、個別の手数料計算については、
[公開 FOK プレビュー](/ja/technical/architecture/trading-model/#公開-fok-プレビュー)
を参照してください。

公開注文は FOK のみです。GUI と CLI のどちらでも、各注文には 1 回限りの承認を使います。数値マーケットではオラクルの読み取り値、それ以外では注文受付時の注文板に基づいて、全量を約定するか注文全体を取り消します。公開 FAK、GTC、GTD、継続、および残余注文の再認可は利用できません。

## 決済グループ

注文は `PAY_TO_UNLOCK` capability を使用します。注文受付ではミントへのネットワーク呼び出しは行いません。エンジンは 1 件以上の fill をアトミック決済グループにまとめ、そのグループに対して 1 件の複数当事者ミント conversion を送信します。

`fillId` は 1 件の実際の fill を識別します。`groupId` は 1 件のアトミック決済グループを識別します。確定したグループは正確なミント result entry を返します。クライアントは送信した operation と確定した result を保存して回復します。認識済みの FOK operation は operation facts と result を保存します。これらの記録はサーバーの再起動後も残ります。同じ client order ID を意図的に同じ operation facts で再利用すると、保存済みの result を返します。facts が変わると conflict を返します。

エンジンは、注文に対してウォレットが認可した正確な input proof と公開 output manifest だけを受け取ります。ウォレット seed、output blinding factor、refund key、および通常の proof inventory は取得しません。プロトコル詳細は [NUT-CTF Range Settlement](/ja/technical/protocol/atomic-swap/) を参照してください。

## ポートフォリオ監視 API

認証済みの `GET /api/v1/portfolio` endpoint は、最初のポートフォリオ表示用の表示専用データを返します。レスポンスには、選択したウォレットの概要、最初の asset page、選択された value history が含まれます。これはカストディの証明や支出の承認には使用しません。

認証済みアカウントと `walletId` の組ごとに、独立した監視区間を持ちます。
同じ Nostr キーと異なるウォレットシードを持つクライアントは、それぞれの
ポートフォリオを報告して読み取れます。一方の報告で、他方のウォレットが
無効になることはありません。同じウォレットシードを持つクライアントからの
同時支出を許可するものではありません。

保有資産全体のスナップショットを `POST /api/v1/asset-monitoring/reports` に送信します。
最初の報告には `startsNewInterval: true` が必要です。その後に新しい区間を始めても、
対象のアカウントとウォレットの組だけに影響します。最新の報告を同じ内容で再試行しても、
別の区間は始まりません。受理済みの報告がない組には、`asOf` の値を持たない、
空で古い状態の概要を返します。他のウォレットの保有資産は引き継ぎません。

報告が競合すると、`ProblemDetails.code` を含む `409` を返します。
`asset-monitoring-baseline-required` は、その組に最初の報告が必要であることを示します。
送信済みで未完了の注文がない場合だけ、`startsNewInterval: true` で再試行できます。
`asset-monitoring-report-conflict` は、最新の受理済み報告との競合を示します。
このコードや未知の競合コードに対して、自動で新しい区間を始めないでください。

各監視資産は `cashuUnit: "msat"` と `displayBaseAsset: "sat"` を使います。
通信上の金額は msat です。表示するときだけ sats に変換します。
未対応の単位がある場合、ウォレットのレポート全体が無効になります。
その保有資産だけを除外して、一部の資産による置換レポートを送信しないでください。

後続の page を読むには、返された asset cursor を `GET /api/v1/asset-monitoring/assets` と一緒に使用します。後続 page に portfolio endpoint を呼び出さないでください。private response は `Cache-Control: no-store` を使用します。API は無効な query には `400`、history read limit が上限の場合は `429`、監視データを読み取れない場合は `503` を返します。
カーソルは、選択したアカウント、ウォレット、監視区間に属します。
一方のウォレットで新しい区間を始めても、他方のカーソルは無効になりません。

Portfolio と履歴の読み取りでは、`429` の応答に `Retry-After` ヘッダーと `limitCode` フィールドが含まれます。
`Retry-After` が示す秒数だけ待ってから再試行してください。
`asset-monitoring-history-rate-window` は、リクエスト数が上限に達したことを示します。
`asset-monitoring-history-concurrency` は、同時に実行中の読み取りが多すぎることを示します。

決済が確定した後、owner-filtered の `SettlementGroupStateChanged` update はアクティブな portfolio を更新できます。このベストエフォートの表示 update は、カストディの証明や支出の承認には使用しません。

先物には `JoinNumericMarket` を使います。予測で価格と取引終了の更新を受け取るには、market hub の `SetPortfolioValuationSubscriptions` に購読するコンディションIDを渡します。その接続の購読対象を置き換えます。重複を含めて最大200件を受け付けます。APIが返す正確なコンディションIDを使ってください。空の配列で購読を解除できます。再接続後は購読対象を再送してください。

この購読では `ConfirmedTradeRecorded` と `MarketStatusChanged` を受け取ります。注文板のスナップショットや板の厚さの更新は受け取りません。購読、再接続、または対象の通知を受信した後に、Portfolioのレスポンスを再取得してください。更新要求をまとめ、`429` の応答に従ってください。通知を受け取っても、直後のPortfolio読み取りに反映されている保証はありません。

## デプロイ ID

`GET /api/deployment-identity` は、実行中の API パッケージの ID を返します。
`GET /deployment-identity` は、実行中のフロントエンドサーバーパッケージの ID を返します。
どちらの endpoint も公開されており、認証は不要です。

成功レスポンスのフィールドは3つだけです。`schemaVersion` は `1` です。
`component` は対応する endpoint に応じて `api` または `frontend` です。
`buildId` は64文字の小文字16進数で表す不透明な ID です。
サーバーは起動時にこの ID を1回だけ読み取ります。
ファイルを置き換えても、実行中のプロセスのレスポンスは変わりません。

成功時と失敗時の両方で `Cache-Control: no-store` を返します。
パッケージの ID がない場合、または無効な場合、endpoint は HTTP `503` と
`{"error":"deployment-identity-unavailable"}` を返します。
この ID がなくても、他のサーバー機能は起動できます。

両方のレスポンスを使って、実行中のパッケージを期待するデプロイと比較します。
この ID は操作を承認するものではなく、暗号学的な完全性を証明するものでもありません。
1つのレスポンスから、すべてのサーバーインスタンスが同じパッケージを使用しているとは確認できません。

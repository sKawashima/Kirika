# Discord ブリッジ

Slack のチャンネルと Discord のチャンネルを 1 対 1 で繋ぎ、片方の発言をもう片方へ流す機能。
Slack のメンバーと Discord のメンバーが、それぞれの場所にいたまま会話できるようにする。

## 構成

Kirika のプロセスに `discord.js` を同居させている。別のサーバーやプロセスは要らない。

| 向き | 受け取り方 | 送り方 |
|---|---|---|
| Slack → Discord | Bolt の `message` イベント | チャンネルの Webhook（`username` と `avatarURL` を発言者に差し替え） |
| Discord → Slack | Gateway の `messageCreate` | `chat.postMessage`（`username` と `icon_url` を発言者に差し替え） |

Discord への接続は Kirika からの外向き WebSocket なので、受信用の URL やポート開放は要らない。
その代わりプロセスが常時起動している必要がある。スリープする環境では Discord → Slack が止まる。

| ファイル | 役割 |
|---|---|
| `src/bridge/config.ts` | チャンネルペアと添付サイズ上限 |
| `src/bridge/discordClient.ts` | Discord への接続と Webhook の用意 |
| `src/bridge/slackToDiscord.ts` | Slack の発言を Discord へ転送 |
| `src/bridge/discordToSlack.ts` | Discord の発言を Slack へ転送 |
| `src/bridge/format.ts` | メンション・リンク・装飾の記法変換 |
| `src/bridge/messageLinks.ts` | 転送元と転送先のメッセージの対応表 |
| `src/bridge/index.ts` | 初期化 |

## セットアップ

### Discord

1. [Developer Portal](https://discord.com/developers/applications) でアプリケーションと Bot を作る。
2. Bot の設定で **Message Content Intent** を有効にする。
3. 次の権限を付けてサーバーに招待する: View Channels、Send Messages、Read Message History、Manage Webhooks、Create Public Threads。
4. Bot のトークンを環境変数 `DISCORD_BOT_TOKEN` に設定する。

### Slack

1. Bot Token Scopes に次を追加してアプリを再インストールする。
   - `chat:write.customize`（発言者の名前とアイコンで投稿する）
   - `users:read`（発言者の表示名とアイコンを取得する）
   - `files:read`（添付を取得する）
   - `files:write`（Discord の添付をアップロードする）
2. 繋ぎたいチャンネルに Kirika を参加させる。
3. プライベートチャンネルを繋ぐ場合は Event Subscriptions に `message.groups` を追加する。

### チャンネルペアの追加

`src/bridge/config.ts` の `bridgePairs` に 1 行足してデプロイする。

```ts
export const bridgePairs: BridgePair[] = [
  { slackChannelId: 'C0123456789', discordChannelId: '123456789012345678' },
]
```

Discord 側の Webhook は、最初の転送時に Kirika が `Kirika Bridge` という名前で自動作成する。
`DISCORD_BOT_TOKEN` が未設定、またはペアが空のときはブリッジだけが無効になり、ほかの機能は通常どおり動く。

## 名前の表示

転送した発言は、名前の後ろに出どころのラベルが付く。ラベルは `src/bridge/config.ts` で変えられる。

| 出どころ | 相手側での表示 | 設定 |
|---|---|---|
| Slack の発言 | `たろう [ハマ帝国]` | `SLACK_SOURCE_LABEL` |
| Discord の発言 | `はなこ [特別自治区]` | `DISCORD_SOURCE_LABEL` |

## 転送されるもの

- 人が投稿した新規メッセージの本文
- 添付ファイル（取得して相手側へ上げ直す）
- 転送済みメッセージの本文の編集と、メッセージの削除
- スレッドと返信の関係
- メンション、チャンネル参照、リンク、太字、取り消し線（相手側の記法に変換する）

メンションは表示名のテキストに変換するだけで、相手側で通知は飛ばない。
`@everyone` や `@channel` も同様に発火しない。

## 転送されないもの・制限

- **bot の発言**: Kirika 自身の返答を含め、bot と Webhook の投稿は転送しない。ループ防止も兼ねている。
- **Kirika の機能**: Discord 側の発言には slot などの機能は反応しない。
- **リアクション**: 転送されない。
- **Slack 側の添付の見え方**: Slack のファイル投稿は名前とアイコンを差し替えられないため、Kirika の投稿として「はなこ [特別自治区] の添付」のようなコメント付きで表示される。
- **添付のサイズ上限**: Slack → Discord は 1 件 10MB で、1 発言の合計は 24MB まで。Discord → Slack は 1 件 25MB。超えたものは「添付を転送できませんでした」という一文だけが流れる。上限は Discord 側の制限と、Kirika が動く環境のメモリに合わせて決めている。
- **カスタム絵文字**: `:name:` のテキストとして流れる。相手側に同名の絵文字があるときだけ表示される。

## 編集と削除

転送したメッセージを元の場所で編集・削除すると、相手側の投稿にも反映される。

| 操作 | 相手側 |
|---|---|
| 本文を編集 | 対応する投稿の本文を書き換える |
| 削除 | 対応する投稿を消す。添付も一緒に消す |

どのメッセージがどの投稿に対応するかは、`src/bridge/messageLinks.ts` の対応表で覚えている。
対応表はメモリ上にあるので、次の制限がある。

- **再起動より前のメッセージ**: プロセスの再起動（Heroku では約 24 時間ごと）で対応表が消える。それより前に転送したメッセージの編集と削除は反映されない。
- **件数の上限**: 向きごとに直近 5000 件まで覚える。それより古いものは反映されない。
- **添付の編集**: 反映するのは本文だけ。編集で添付を足したり外したりしても相手側は変わらない。
- **長文の編集**: Discord で複数の投稿に分かれた長文は、編集後の長さに合わせて後ろの投稿を消したり、足りない分を新しく投稿したりする。足した分はチャンネルの最後に出るので、間に別の発言があると並びが離れる。

## スレッドと返信

スレッドや返信は、相手側でも同じ発言にぶら下がる。

| 元の操作 | 相手側 |
|---|---|
| Slack でスレッドに返信 | 対応する Discord の投稿にスレッドを作り、その中に投稿する |
| Discord でスレッド内に発言 | 対応する Slack の投稿のスレッドに返信する |
| Discord で「返信」 | 返信先に対応する Slack の投稿のスレッドに返信する |

Discord 側は常にスレッドになる。Webhook の投稿は Discord の「返信」機能を使えないため。

Discord でスレッドを作るには、Bot に **Create Public Threads**（公開スレッドの作成）の権限が要る。
サーバー設定のロールで Bot 用ロールに追加する。権限がないときは、通常の発言として流れる。

対応する投稿が分からないときも、通常の発言として流れる。次の場合に起きる。

- **再起動より前に始まったスレッド**: 対応表が消えているので、続きの返信はスレッドに入らない。
- **ブリッジ導入前の発言へのスレッド**: 相手側に対応する投稿がない。
- **添付だけの発言へのスレッド**: Slack 側の添付の投稿は対応表に入らない。

そのほかの挙動:

- **親のない Discord のスレッド**: 発言から作ったのではないスレッドは、最初の発言を Slack 側の親として投稿し、以降をそのスレッドに入れる。
- **Slack の「チャンネルにも投稿」**: Discord ではスレッドの中にだけ出る。
- **Discord のスレッド名**: Slack から作るときは、親の発言の冒頭 50 文字を付ける。

過去のメッセージすべてを対象にしたい場合は、`createLinkStore` の中身を DB に差し替える。
リアクションの同期も、同じ対応表を使えば実装できる。

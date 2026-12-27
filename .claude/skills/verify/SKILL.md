---
name: verify
description: GG Tennis Shuffle を実際に操作して変更を確かめる。src/ や supabase/migrations/ を変えたあと、コミットやPRの前に使う。本番DBには触れず、偽のDBにつないだアプリをブラウザーで動かし、組み合わせ・勝敗・途中離脱を判定する。文書やテストだけの変更では不要。
---

# verify — アプリを動かして確かめる

単体テストは「部品が正しいか」、これは「コートで使えるか」を見る。過去の不具合（途中離脱で全ラウンドが組み直される、「前」で戻ると勝敗が消える）は、続けて操作して初めて出た。

## 守ること

- **`npm run dev` で確認しない。** 手元の接続設定によっては本番DBと本物のLINEにつながる。必ず下の `serve.mjs` を使う。
- 本番のURLで試さない。`supabase` コマンドも使わない。
- このリポジトリは公開。実在のメンバー名、本物のPIN、接続情報をスクリプトや報告に書かない。
- NG を消すために `check.mjs` の条件を緩めない。仕様が変わったなら、その理由を報告に書く。

## 1. 起動

バックグラウンドで動かし、`VERIFY_READY` が出るまで待つ。`VERIFY_ABORT` なら理由を直す。

```bash
node .claude/skills/verify/scripts/serve.mjs
```

- アプリ http://127.0.0.1:5199 ／ 偽DB http://127.0.0.1:54399 ／ テスト用PIN `000000`
- 新しい worktree では先に `npm ci`。
- 偽DBはメモリ上だけ。止めると消える。LINE は送られず、件数だけ数える。
- 会員は「選手01〜14」（GG）と「Player 1〜6」（英語クラブ `/c/verify-en`）。

## 2. 基本の一晩を通す

どんな変更でも必ず行う。ブラウザーで http://127.0.0.1:5199/ を開き（スマホ幅 375x812）、ページ内で実行する。

```js
await (await import("/.claude/skills/verify/scripts/smoke-flow.js")).run()
```

```bash
node .claude/skills/verify/scripts/check.mjs
```

続けて `run()` を `finish()` に変えて実行し、`check.mjs` をもう一度動かす。終了すると未実施のラウンドは捨てられるので、**終了の前後で2回**判定する。

やり直すときは `check.mjs reset` のあと、ページを http://127.0.0.1:5199/ で開き直す。

## 3. 変えたところを自分の手で触る

スクリプトは画面の崩れや、わかりにくい文言には気づかない。変えた画面を実際にクリックし、スクリーンショットで見る。

- 正しい操作だけでなく、**壊すつもりで**触る：連打、「前」で戻ってから変更、途中でページを再読み込み、2人同時に離脱、休憩が足りない人数（8人2面から1人離脱など）、キャンセル。
- 勝敗が残るべき操作の前には `check.mjs mark`。そのあとの `check.mjs` が、消えた勝敗や変わった勝敗を NG にする。
- 文言や画面を変えたら、英語クラブ http://127.0.0.1:5199/c/verify-en も見る。
- 端末完結版（`VITE_FLAVOR=local`）に関わる変更は `npm run build:local` も通す。

## 4. 判定の読み方

| 出力 | 意味 |
|---|---|
| `NG` | 直すまで完了にしない |
| `WARN ペアの重複` | 同じ夜に同じペア。人数の都合で避けられないこともある。避けられたはずなら不具合として報告 |
| `NG 偽 Supabase が未対応の操作` | アプリが新しいDB操作を使った。`fake-supabase.mjs` に、マイグレーションの権限と同じ動きで足す |

コンソールの `realtime/v1/websocket` の失敗は正常（偽DBは再現しない）。それ以外のエラーは調べる。

## 5. 自動テスト

```bash
npm run typecheck && npm run lint && NODE_OPTIONS=--no-experimental-webstorage npm test
```

Node 20 では `NODE_OPTIONS` は不要。

## 6. 報告

起動した `serve.mjs` を止めてから、次を短く書く。

1. 実際に操作したこと（自分で触った分も）
2. `check.mjs` の結果（NG・WARN はそのまま載せる）
3. 確認していないこと

## ここでは確認できないこと

本物のDBの権限（RLS）と PIN のロック、LINEの実送信、複数の端末の同時表示、PWAの更新、Android版。関係する変更なら「未確認」と必ず書く。

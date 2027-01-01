<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>DeepSeek Harness の会話のためのプラン枯渇ポリシー：別のモデルに切り替えるか、プランのウィンドウが戻るのを待つ。</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · [简体中文](../zh-Hans/README.md) · [繁體中文](../zh-Hant/README.md) · <strong>日本語</strong> · [한국어](../ko/README.md) · [Français](../fr/README.md) · [Español](../es/README.md) · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy` は [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）の web profile 向けプラグインです。コーディングプランのクォータウィンドウを監視し、ウィンドウを使い切ったときに各会話をどうするかを決めます。並べ替え可能なフォールバックレーンを下って従量課金のモデルへ移るか、プランがリセットされるまで会話を待機させるか。どちらの場合でも、プランのモデルを離れた会話は、プランが回復すると自動で元のモデルに戻ります。

このリポジトリは、現在 `dsh-mobile-upgrade` に同梱されているプラン枯渇ポリシーの新しい家です。分割が完了すれば、あちらはモバイル UI の修正だけを担います。ポリシーは振る舞いを変えずに TypeScript へ移植済みで、新しい作業はその上から始まります。

## 収録内容

- **プラン枯渇ポリシー** — ひとつのスイッチが、プランを使い切ったときにすべての会話（メインセッションもサブエージェントも同様に）をどう扱うかを決めます。扱いは現在有効なレーンから導出され、別の設定ではありません。ルートを持つレーンはそのレーンを**降格**して進み（ドラッグで並べ替え可能）、空のレーンは監視対象のプランがリセットされるまで**待機**します — 終日空のレーンは終日待ち続けます。プランの状態は cost-meter のコーディングプランのウィンドウから読みます。それ以外のクォータ表示（残高、go クォータ、カスタム残高、ゲートウェイクォータ）は参照しません。
- **自動復帰** — 従量課金のモデルへ降格された会話は、プランが回復してからひとつのパトロール以内に、開始時のモデルへ戻ります。この選択はセッションに記録され、再起動でも失われません。復帰は段階的です。各パトロールは最大 `wakeBatch` 件の会話を解放するため、回復したプランが一気に叩かれることはありません。
- **スケジュールプロファイル** — 時間帯ウィンドウ（`21:00-07:00`。午前0時をまたげます。開始と終了が同じウィンドウは**終日**、終了の `24:00` はその日の最後の1分）を持つ名前付きプロファイルがレーンを交代で駆動します。最後に追加されたものが優先され、プロファイルのレーンの次には、終日のレーンのうちカバーしていない部分が続きます。プロファイルは2つの任意条件を持てます。`modelClasses`（会話の現在のモデルがそのうちの1つに一致するときだけ適用 — プロバイダーが同一、またはモデル名・`provider/model` 名がクラス名で始まる。大小文字を区別しない。空ならすべてのモデルに適用）と `buckets`（プロファイル有効中に監視する `provider:window` のリスト。グローバルのリストを置き換えます。空ならグローバルの `conversationModeBuckets` を引き継ぐ）。期間の境界をまたぐとき、アイドル中の会話を一度だけ再計算します。プラン待ちの会話は新しい期間にレーンがあれば解放され、降格されていた会話は新しい期間のレーンが空なら元のプランモデルへ戻って待機し、ターンが飛行中の会話は次のターンに委ねられます。
- **フォールバックレーンページ**（プラグイン → フォールバックレーン → 設定）— ポリシーのスイッチ、導出された扱い（読み取り専用の状態：レーンが空なら待機、ルートがあれば降格）、レーン、プロファイルのタブとエディタ、そして現在の状態です。従量課金のモデルに留まっているすべての会話（タイトル、元のルート → 現在のルート、降格してからの時間）、待機キュー、選択した件数または全部の手動復帰、異常な会話への wake を載せます。
- **再起動リカバリ** — 再起動後、ファストレーンが最近の会話を具体化してポリシーに引き渡し、永続化されたログを有界に掃いて、再起動で孤児になった降格エピソードを引き取ります。
- **フォールバックモデル項目**（コンポーザーの隣のモデルメニュー）— エージェントチームの項目の下に3つの項目が追加されます。「フォールバックモデルを使う」スイッチは、いつでもこのセッションを今すぐフォールバックモデルへ降格し（または今すぐ元のモデルへ戻し）、モデル行のラベルはスイッチに合わせて反転します — 未降格ではフォールバックモデル、降格中は元モデルを示し、開くとホスト自身の「他のモデル」と同じモデル一覧が現れます。編集するのは常に現在効いていない側なので、モデルを選んでも実行中のモデルは乱れません。変更はセッションの記録を通して再起動の向こうまで生き残ります。 隣には3つ目の項目——「自動続行（1回）」再生キーがあります。セッションがアイドルのとき「続けて」の一言をキューに入れ、実行中のときは自動的に隠れます。文言は自動続行プラグインと同じものを、同じキューメッセージ経路で送ります。
- **DS Bot 対応**（DS Bot 入力欄の下のモデルバー）— DS Bot はホストのモデルメニューを隠すため、そのページでは同じスイッチ・値行・再生キーをコンパクトなバーとして入力カードの下に並べます。現在有効なモデルとその状態（プラン中／フォールバック中／リセット待ち）、「フォールバックモデルを使う」スイッチ、ホストのモデル一覧を開くフォールバック／元モデル行、続行キー。メニュー行と同じ 2 つの書き込みだけで、それ以上はありません。Bot 自身のモデルは引き続き詳細パネルで変更します。それ以外のページはそのままです（バーはそこには描かれません）。
- **通常のレート制限**は専用のバックオフを持ちます — 連続した失敗で遅延が最大1分まで倍増し、健全なターンで解消されます — 持続するストームは固定のリズムで打ち続けるのではなく、自ら減速します。
- このページは Host 自身の UI キット（`@deepseek-ai/dsh-client-ui-primitives`）で描かれるため、置かれるプラグインのページと調和します。キットがない環境では同等のネイティブコントロールへフォールバックします。

## クイックスタート

npm からプラグインをインストールします（ホストが読み込むクライアントバンドルとパッチマニフェストも一緒に取得されます）：

```sh

dsh plugin --profile web add dsh-understudy

```

`dsh web` を再起動し、プラグイン → フォールバックレーン → 設定 を開いてください。

## 現状

- **完了。** ポリシー本体、その操作ツール（wake、revive、archive、unarchive、rename、brief）と設定ページ。`dsh-mobile-upgrade` の `01926ec` から移植しました。最初のブートでそちらで行った設定を取り込み、あちらのポリシーをオフにします。現在有効なレーンからのモード判定とスケジュール変更時の再計算は完了しています。
- **未完了。** 現時点で該当なし。

## ドキュメント

- [English](../../README.md)
- [简体中文](../zh-Hans/README.md)
- [繁體中文](../zh-Hant/README.md)
- [한국어](../ko/README.md)
- [Français](../fr/README.md)
- [Español](../es/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## 開発

```sh
npm ci
npm run check
```

`npm run check` は四つのゲートをこの順に走らせます。マニフェスト検査（`scripts/check_manifest.py`）、ソース検査（`scripts/check_sources.ts`。テキスト照合ではなく TypeScript の AST を読みます）、再ビルド比較ゲート（`scripts/check_build.py`。型検査も兼ねます。コミット済みの `dist/` はソースのコンパイル結果とバイト単位で一致しなければなりません）、テストスイート（`tests/smoke.ts` は Host が読み込むやり方で両半分を実行します。`tests/engine.ts` は偽クロックと偽 Host でエンジンを駆動します。`tests/client-pins.ts` は設定ページの実関数をソースから切り出して走らせます。`tests/legacy-takeover.ts` は偽の settings 面で設定の引き継ぎを駆動します）。`check` のどのステップも `dist/` を書き換えません。ソースを変えたら `npm run build` を走らせ、その出力をコミットしてください。Node 24 以降が必要です。テストは TypeScript で、Node 自前の型剥がしで動きます。このリポジトリのスクリプトは Python 3 か TypeScript だけで書かれ、`.js` ファイルはビルド成果物として `dist/` の下にしか現れません。

## 設定

| キー | 既定値 | 意味 |
|---|---|---|
| `conversationModeEnabled` | `true` | ポリシーのスイッチ |
| `conversationModeLane` | GLM と DeepSeek の2ルート | 終日のレーン。1行に1件の `provider/model[/effort]`。空でも構いません — 空のレーン（プロファイルのウィンドウ内の空のレーンも）はプランの回復待ちを意味します |
| `conversationModeProfiles` | 空 | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`。ウィンドウが一致した（そして `modelClasses` が未設定、または会話の現在のモデルに一致する）最後に追加されたプロファイルが効きます。開始と終了が同じウィンドウは終日、終了の `24:00` はその日の最後の1分。`modelClasses` はプロバイダー同一、またはモデル名・`provider/model` 名がクラス名で始まる一致（大小文字を区別しない）です。空 = すべてのモデル。`buckets` はプロファイル有効中に監視する `provider:window` のウィンドウです。空 = グローバルの `conversationModeBuckets` を引き継ぐ |
| `conversationModeBuckets` | `zai:fiveHour` | 監視するプランのウィンドウ。1行に1件の `provider:window` |
| `conversationModeWakeBatch` | `1` | パトロールごとに解放される会話数（1–20） |
| `conversationModeWakeIntervalMs` | `4000` | パトロール間の間隔（250–600000 ミリ秒） |
| `conversationModeResumeText` | 空 | 待機中の会話を再開させるときに送るテキスト。空なら内蔵の文言を使います |
| `conversationModeBootFastLane` | `true` | 再起動後にまず最近の会話を具体化する |
| `conversationModeReviveWindowMin` | `720` | 再起動から何分以内に終わった会話が、再起動前にアクティブだったと数えられるか |

`dsh-mobile-upgrade` がまだインストールされた profile では：このプラグインの行にまだポリシーのキーがひとつもない最初のブート（その profile での初回起動）に、このプラグインはそちらで設定したポリシーのキーを取り込み、以後の毎ブートであちらのポリシーをオフにします。ふたつのエンジンがひとつの profile を渡ると、同じ会話を二重に降格・解放するからです。取り込みは一度だけ起こります。以後ここで消したキーは取り込まれません。取り込みに失敗すると旧プラグインは動いたままになり、そのことが報告されます。`dsh-mobile-upgrade` をポリシーを持たないバージョンへ上げる**前に**この引き継ぎを行ってください。あちらが schema からキーを落とすと Host はもうそれらを表示せず、取り込むものがなくなります。`GET /plugins/dsh-understudy/conversation-mode/state` は `legacyTakeover` の下に最新のブートが何をしたかを報告します。

## ライセンス

[Synthetic Source License 1.0](../../LICENSE)（SySL-1.0）で公開されています。

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## 名前について

Understudy（アンダースタディ）は劇場の代役です。主演が舞台上に立てなくなったとき、代役が舞台に立ち、主演が戻った瞬間に役を手渡します。それがひとつの言葉にしたポリシーの全体です — プランのモデルが使えない間はフォールバックのモデルが会話を支え、プランが回復したら返します。
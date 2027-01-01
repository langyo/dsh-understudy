<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>DeepSeek Harness 對話的方案耗盡策略：換一個模型頂上，或者等方案視窗恢復。</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · [简体中文](../zh-Hans/README.md) · <strong>繁體中文</strong> · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Français](../fr/README.md) · [Español](../es/README.md) · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy` 是面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）web profile 的外掛。它盯著一個方案額度視窗，並為每個對話決定視窗用完之後怎麼辦：沿一條可排序的備援泳道滑到按量計費的模型，或者讓對話暫停、等方案重置。無論哪一種，離開了方案模型的對話都會在方案恢復後自動回到原模型。

它是「方案耗盡策略」的新家——這套策略目前仍隨 `dsh-mobile-upgrade` 發布，拆分完成後後者只承載手機端 UI 修復。策略以 TypeScript 原樣移植到這裡、行為不變，新的改進從這之上開始。

## 你會得到

- **方案耗盡策略** — 一個開關決定每個對話（主會話與子代理一視同仁）在方案耗盡時怎麼做。處理方式由生效的泳道自動感知，不是另一個設定：泳道裡有路線就**降級**（可拖曳排序）；泳道為空就**暫停**等被監視的方案重置——全時段空泳道即全天等待。方案狀態取自 cost-meter 的 coding-plan 視窗；該外掛的其他額度面（餘額、go 額度、自訂餘額、閘道額度）不在此列。
- **自動回到原模型** — 被降級到按量計費模型的對話，在方案恢復後的一個巡檢週期內回到最初選擇的模型。該選擇記錄在會話上，重啟也不會丟。恢復是漸進的：每次巡檢至多放行 `wakeBatch` 個對話，恢復的方案不會被一波請求砸中。
- **分時設定檔** — 命名設定檔帶時段視窗（`21:00-07:00`，可跨午夜；起訖相同即**全天**，結束可寫 `24:00` 表示當天最後一分鐘），輪流驅動泳道；後新增者優先，設定檔泳道之後接全時段泳道裡未被它覆蓋的部分。設定檔還可帶兩個可選條件：`modelClasses`（只有對話目前模型命中其中之一時該設定檔才生效——provider 全等，或模型名、`provider/model` 名以類名開頭，大小寫不敏感；空 = 對所有模型生效）與 `buckets`（設定檔生效期間監視的 `provider:window` 清單，替掉全域清單；空 = 沿用全域 `conversationModeBuckets`）。跨時段邊界時對閒置對話重算一次：等待方案恢復的對話在新時段有泳道時被放行，降級中的對話在新時段泳道為空時切回方案模型並暫停等待，正在執行中的對話留給它的下一輪。
- **降級路線頁**（外掛 → 降級路線 → 設定）— 策略開關、自動感知的處理方式（唯讀狀態：泳道為空即等待，有路線即降級）、泳道、設定檔分頁與編輯器，以及目前狀態：逐行列出還停在按量計費模型上的對話（標題、原路線 → 現路線、已降級多久）、等待佇列、按數量或全部手動切回、喚醒異常對話。
- **重啟恢復** — 快通道在重啟後具體化最近的對話並交給策略；有界掃描持久化日誌，收養被重啟中斷的降級 episode。
- **備援模型條目**（輸入框旁的模型選單）—「智能体团队协作（執行期顯示為簡體）」下方的三個條目：「是否進入備援模型」開關，任何時候都能立即把本會話降到備援模型或切回原模型；以及一個模型列，它的標籤隨開關翻轉——未降級時顯示備援模型，降級中顯示原模型——點開即是宿主「更多模型」同款的模型清單。你編輯的永遠是當前沒有在生效的那一側，所以選模型不會打斷正在執行的模型；變更經會話的記錄持久化，重啟不會丟。 旁邊還有第三個條目——「自動繼續一次」播放鍵：會話空閒時排入一句「請繼續」，會話執行中時自動隱藏；措辭與自動繼續外掛的同一句，走同一條排隊訊息通道。
- **DS Bot 適配**（DS Bot 輸入框下的模型欄）— DS Bot 隱藏了宿主的模型選單，因此在它的頁面上，同一個開關、數值行與播放鍵改以一條緊湊的模型欄排在輸入框卡片下方：當前生效的模型及其狀態（套餐中 / 兜底中 / 等待重置）、「是否進入兜底模型」開關、點開宿主模型列表的兜底/原模型行，以及繼續鍵。只有與選單行相同的兩條寫入，不多不少；Bot 自己的模型仍在它的詳情面板裡改。其它頁面原樣不動（模型欄在那裡不渲染）。
- **普通限流**有自己的遞增延遲——連續失敗依次翻倍、上限一分鐘、健康回合即清零——持續風暴會自己慢下來，而不是以固定節奏猛打。
- 本頁由宿主自己的 UI 元件（`@deepseek-ai/dsh-client-ui-primitives`）繪製，與它所在的外掛頁同樣式；宿主不提供該元件庫時降級為等效的原生控制項。

## 快速開始

從 npm 安裝外掛（會一併抓取宿主載入的用戶端套件與修補清單）：

```sh

dsh plugin --profile web add dsh-understudy

```

隨後重啟 `dsh web`，開啟 外掛 → 降級路線 → 設定。

## 狀態

- **已完成。** 策略本體、其操作工具（喚醒、復活、封存、解除封存、重新命名、簡報）與設定頁，自 `dsh-mobile-upgrade` 的 `01926ec` 移植而來。首次啟動時會匯入你在那邊做過的策略設定，並關閉舊外掛的策略。由泳道自動感知模式與換檔重算已完成。
- **未完成。** 目前沒有。

## 文件

- [English](../../README.md)
- [简体中文](../zh-Hans/README.md)
- [日本語](../ja/README.md)
- [한국어](../ko/README.md)
- [Français](../fr/README.md)
- [Español](../es/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## 開發

```sh
npm ci
npm run check
```

`npm run check` 依次跑四道門檻：清單檢查（`scripts/check_manifest.py`）、原始碼檢查（`scripts/check_sources.ts`，讀 TypeScript AST 而不是比對文字）、重新建置比對（`scripts/check_build.py`，同時完成型別檢查：提交的 `dist/` 必須與原始碼編譯結果逐位元組一致）、測試套件（`tests/smoke.ts` 按宿主的載入方式執行兩半；`tests/engine.ts` 用假時鐘與假宿主驅動引擎；`tests/client-pins.ts` 把設定頁的真實函式從原始碼裡切出來跑；`tests/legacy-takeover.ts` 用假 settings 面驅動設定接管）。`check` 的任何一步都不改寫 `dist/`：改完原始碼請執行 `npm run build` 並提交其產物。需要 Node 24 或更新版本：測試是 TypeScript，靠 Node 自身的型別剝離執行。本倉庫的腳本只用 Python 3 或 TypeScript；`.js` 檔案只作為建置產物出現在 `dist/` 底下。

## 設定

| 鍵 | 預設值 | 意義 |
|---|---|---|
| `conversationModeEnabled` | `true` | 策略開關 |
| `conversationModeLane` | GLM 與 DeepSeek 兩條路由 | 全時段泳道，每行一條 `provider/model[/effort]`；可以為空——空泳道（或設定檔時段內的空泳道）意味著等待方案恢復 |
| `conversationModeProfiles` | 空 | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`；最後一個視窗命中（且 `modelClasses` 未設或命中對話目前模型）的設定檔生效。起訖相同的視窗為全天；結束可寫 `24:00` 表示當天最後一分鐘。`modelClasses` 按 provider 全等或模型名、`provider/model` 名以類名開頭比對（大小寫不敏感）；空 = 對所有模型生效。`buckets` 為設定檔生效期間監視的 `provider:window` 視窗；空 = 沿用全域 `conversationModeBuckets` |
| `conversationModeBuckets` | `zai:fiveHour` | 監視的方案視窗，每行一條 `provider:window` |
| `conversationModeWakeBatch` | `1` | 每次巡檢放行的對話數（1–20） |
| `conversationModeWakeIntervalMs` | `4000` | 巡檢間隔（250–600000 毫秒） |
| `conversationModeResumeText` | 空 | 喚醒暫停對話時傳送的文案；空則用內建措辭 |
| `conversationModeBootFastLane` | `true` | 重啟後先具體化最近的對話 |
| `conversationModeReviveWindowMin` | `720` | 重啟後多少分鐘內結束的對話算作重啟前活躍 |

若 profile 裡還裝著 `dsh-mobile-upgrade`：在本外掛這一側還沒有任何策略鍵的那次啟動（也就是它在該 profile 的首次啟動），本外掛會匯入你在那邊設過的策略鍵；之後每次啟動都會關閉舊外掛的策略——兩個引擎同時跑會把同一批對話降級、放行各做一遍。匯入只發生一次：此後你在這裡清掉的鍵不會再被匯回。匯入失敗時舊外掛保持執行，並如實上報。請在把 `dsh-mobile-upgrade` 升級到不含策略的版本**之前**完成這一步——舊外掛一旦從 schema 刪掉這些鍵，宿主就不再顯示它們，也就無從匯入了。`GET /plugins/dsh-understudy/conversation-mode/state` 的 `legacyTakeover` 欄位報告最近一次啟動做了什麼。

## 授權

以[合成原始碼授權條款 1.0 版](../../LICENSE)（SySL-1.0）發布。

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## 名字的由來

Understudy 是劇團裡的替補演員：主角無法登台時由替補頂上，主角一回來就把角色交還。一個詞說盡了整套策略——方案模型不可用時由備援模型撐住對話，方案恢復後再交還給原模型。
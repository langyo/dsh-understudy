<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>DeepSeek Harness 对话的套餐耗尽策略：换一个模型顶上，或者等套餐窗口恢复。</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · <strong>简体中文</strong> · [繁體中文](../zh-Hant/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Français](../fr/README.md) · [Español](../es/README.md) · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy` 是面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）web profile 的插件。它盯着一个套餐额度窗口，并为每个对话决定窗口用完之后怎么办：沿一条可排序的兜底泳道滑到按量计费的模型，或者让对话暂停、等套餐重置。无论哪一种，离开了套餐模型的对话都会在套餐恢复后自动回到原模型。

它是「套餐耗尽策略」的新家——这套策略目前仍随 `dsh-mobile-upgrade` 发布，拆分完成后后者只承载手机端 UI 修复。策略以 TypeScript 原样移植到这里、行为不变，新的改进从这之上开始。

## 你会得到

- **套餐耗尽策略** — 一个开关决定每个对话（主会话与子代理一视同仁）在套餐耗尽时怎么做。处理方式由生效的泳道自动感知，不是另一个设置：泳道里有路线就**降级**（可拖拽排序）；泳道为空就**暂停**等被监视的套餐重置——全时段空泳道即全天等待。套餐状态取自 cost-meter 的 coding-plan 窗口；该插件的其他额度面（余额、go 额度、自定义余额、网关额度）不在此列。
- **自动回到原模型** — 被降级到按量计费模型的对话，在套餐恢复后的一个巡检周期内回到最初选择的模型。该选择记录在会话上，重启也不丢。恢复是渐进的：每次巡检至多放行 `wakeBatch` 个对话，恢复的套餐不会被一波请求砸中。
- **分时方案** — 命名方案带时段窗口（`21:00-07:00`，可跨午夜；起止相同即**全天**，结束可写 `24:00` 表示当天最后一分钟），轮流驱动泳道；后添加者优先，方案泳道之后接全时段泳道里未被它覆盖的部分。方案还可带两个可选条件：`modelClasses`（只有对话当前模型命中其中之一时该方案才生效——provider 全等，或模型名、`provider/model` 名以类名开头，大小写不敏感；空 = 对所有模型生效）与 `buckets`（方案生效期间监视的 `provider:window` 列表，替掉全局列表；空 = 沿用全局 `conversationModeBuckets`）。跨时段边界时对空闲对话重算一次：等待套餐恢复的对话在新时段有泳道时被放行，降级中的对话在新时段泳道为空时切回套餐模型并挂起等待，正在运行的对话留给它的下一轮。
- **降级路线页**（插件 → 降级路线 → 设置）— 策略开关、自动感知的处理方式（只读状态：泳道为空即等待，有路线即降级）、泳道、方案标签栏与编辑窗口，以及当前状态：逐行列出还停在按量计费模型上的对话（标题、原路线 → 现路线、已降级多久）、等待队列、按数量或全部手动切回、唤醒异常对话。
- **重启恢复** — 快通道在重启后物化最近的对话并交给策略；有界扫描持久化日志，收养被重启打断的降级 episode。
- **兜底模型条目**（输入框旁的模型菜单）—「智能体团队协作」下方的三个条目：「是否进入兜底模型」开关，任何时候都能立即把本会话降到兜底模型或切回原模型；以及一个模型行，它的标签随开关翻转——未降级时显示兜底模型，降级中显示原模型——点开即是宿主「更多模型」同款的模型列表。你编辑的永远是当前没有在生效的那一侧，所以选模型不会打断正在运行的模型；改动经会话的记录持久化，重启不丢。 旁边还有第三个条目——「自动继续一次」播放键：会话空闲时排入一句「请继续」，会话运行中时自动隐藏；措辞与自动继续插件的同一句，走同一条排队消息通道。
- **DS Bot 适配**（DS Bot 输入框下的模型栏）— DS Bot 隐藏了宿主的模型菜单，因此在它的页面上，同一个开关、数值行与播放键改以一条紧凑的模型栏排在输入框卡片下方：当前生效的模型及其状态（套餐中 / 兜底中 / 等待重置）、「是否进入兜底模型」开关、点开宿主模型列表的兜底/原模型行，以及继续键。只有与菜单行相同的两条写入，不多不少；Bot 自己的模型仍在它的详情面板里改。其它页面原样不动（模型栏在那里不渲染）。
- **普通限流**有自己的递增延迟——连续失败依次翻倍、上限一分钟、健康回合即清零——持续风暴会自己慢下来，而不是以固定节奏猛打。
- 本页由宿主自己的 UI 组件（`@deepseek-ai/dsh-client-ui-primitives`）绘制，与它所在的插件页同样式；宿主不提供该组件库时降级为等效的原生控件。

## 快速开始

从 npm 安装插件（会一并拉取宿主加载的客户端包与补丁清单）：

```sh

dsh plugin --profile web add dsh-understudy

```

随后重启 `dsh web`，打开 插件 → 降级路线 → 设置。

## 状态

- **已完成。** 策略本体、其操作工具（唤醒、复活、归档、取消归档、改名、简报）与设置页，自 `dsh-mobile-upgrade` 的 `01926ec` 移植而来。首次启动时会导入你在那边做过的策略设置，并关闭旧插件的策略。由泳道自动感知模式与换档重算已完成。
- **未完成。** 暂无。

## 文档

- [English](../../README.md)
- [繁體中文](../zh-Hant/README.md)
- [日本語](../ja/README.md)
- [한국어](../ko/README.md)
- [Français](../fr/README.md)
- [Español](../es/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## 开发

```sh
npm ci
npm run check
```

`npm run check` 依次跑四道门禁：清单检查（`scripts/check_manifest.py`）、源码检查（`scripts/check_sources.ts`，读 TypeScript AST 而不是匹配文本）、重构建比对（`scripts/check_build.py`，同时完成类型检查：提交的 `dist/` 必须与源码编译结果逐字节一致）、测试套件（`tests/smoke.ts` 按宿主的加载方式执行两半；`tests/engine.ts` 用假时钟与假宿主驱动引擎；`tests/client-pins.ts` 把设置页的真实函数从源码里切出来跑；`tests/legacy-takeover.ts` 用假 settings 面驱动设置接管）。`check` 的任何一步都不改写 `dist/`：改完源码请运行 `npm run build` 并提交其产物。需要 Node 24 或更新版本：测试是 TypeScript，靠 Node 自身的类型剥离运行。本仓的脚本只用 Python 3 或 TypeScript；`.js` 文件只作为构建产物出现在 `dist/` 下。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `conversationModeEnabled` | `true` | 策略开关 |
| `conversationModeLane` | GLM 与 DeepSeek 两条路由 | 全时段泳道，每行一条 `provider/model[/effort]`；可以为空——空泳道（或方案时段内的空泳道）意味着等待套餐恢复 |
| `conversationModeProfiles` | 空 | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`；最后一个窗口命中（且 `modelClasses` 未设或命中对话当前模型）的方案生效。起止相同的窗口为全天；结束可写 `24:00` 表示当天最后一分钟。`modelClasses` 按 provider 全等或模型名、`provider/model` 名以类名开头匹配（大小写不敏感）；空 = 对所有模型生效。`buckets` 为方案生效期间监视的 `provider:window` 窗口；空 = 沿用全局 `conversationModeBuckets` |
| `conversationModeBuckets` | `zai:fiveHour` | 监视的套餐窗口，每行一条 `provider:window` |
| `conversationModeWakeBatch` | `1` | 每次巡检放行的对话数（1–20） |
| `conversationModeWakeIntervalMs` | `4000` | 巡检间隔（250–600000 毫秒） |
| `conversationModeResumeText` | 空 | 唤醒暂停对话时发送的文案；空则用内置措辞 |
| `conversationModeBootFastLane` | `true` | 重启后先物化最近的对话 |
| `conversationModeReviveWindowMin` | `720` | 重启后多少分钟内结束的对话算作重启前活跃 |

若 profile 里还装着 `dsh-mobile-upgrade`：在本插件这一侧还没有任何策略键的那次启动（也就是它在该 profile 的首次启动），本插件会导入你在那边设过的策略键；之后每次启动都会关闭旧插件的策略——两个引擎同时跑会把同一批对话降级、放行各做一遍。导入只发生一次：此后你在这里清掉的键不会再被导回。导入失败时旧插件保持运行，并如实上报。请在把 `dsh-mobile-upgrade` 升级到不含策略的版本**之前**完成这一步——旧插件一旦从 schema 删掉这些键，宿主就不再显示它们，也就无从导入了。`GET /plugins/dsh-understudy/conversation-mode/state` 的 `legacyTakeover` 字段报告最近一次启动做了什么。

## 许可

以[合成源代码许可证 1.0 版](../../LICENSE)（SySL-1.0）分发。

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## 名字的由来

Understudy 是剧团里的替补演员：主角无法登台时由替补顶上，主角一回来就把角色交还。一个词说尽了整套策略——套餐模型不可用时由兜底模型撑住对话，套餐恢复后再交还给原模型。

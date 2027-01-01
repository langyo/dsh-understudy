<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>A plan-exhaustion policy for DeepSeek Harness conversations: fall back to another model, or wait for the plan window to come back.</strong></div>
<p align="center">
  <a href="LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><strong>English</strong> · [简体中文](docs/zh-Hans/README.md) · [繁體中文](docs/zh-Hant/README.md) · [日本語](docs/ja/README.md) · [한국어](docs/ko/README.md) · [Français](docs/fr/README.md) · [Español](docs/es/README.md) · [Русский](docs/ru/README.md) · [العربية](docs/ar/README.md)</p>

`dsh-understudy` is a plugin for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) web profile. It watches a coding-plan quota window and decides, for every conversation, what happens when that window runs out: slide down a reorderable fallback lane to a pay-as-you-go model, or park the conversation until the plan resets. Either way a conversation that left its plan model goes back to it on its own once the plan recovers.

It is the new home of the plan-exhaustion policy that ships inside `dsh-mobile-upgrade` today; that plugin will carry only mobile UI fixes once the split is complete. The policy was ported here in TypeScript without a behaviour change, and the new work starts on top of it.

## What ships

- **Plan-exhaustion policy** — one switch decides what every conversation (main session and subagent alike) does when the plan runs out. The handling is derived from the lane in force, not a second setting: a lane with routes **degrades** down it (drag-sortable), an empty lane **pauses** until the watched plan resets — an all-day empty lane waits all day. Plan status is read from cost-meter's coding-plan windows; its other quota surfaces (balance, go quota, custom balance, gateway quota) are not consulted.
- **Automatic return** — a conversation degraded to a pay-as-you-go model goes back to the model it started on within one patrol after the plan recovers. The choice is recorded on the session and survives a restart. The return is gradual: each patrol releases at most `wakeBatch` conversations, so a recovered plan is not hit by a burst.
- **Scheduled profiles** — named profiles with time windows (`21:00-07:00`, crossing midnight; a window whose start equals its end is **all day**, and an end of `24:00` is the day's last minute) take turns driving the lane; the last added wins, and a profile's lane is followed by the part of the all-day lane it does not cover. A profile may also carry two optional conditions: `modelClasses` (it applies only while the conversation's current model matches one — the provider equal, or the model or `provider/model` name starting with the class, case-insensitive; empty means every model) and `buckets` (the `provider:window` list watched while the profile is in force, replacing the global list; empty inherits the global list). Crossing a boundary between periods recomputes the idle conversations once: a conversation waiting on the plan is released when the new period has a lane, a demoted one goes back to its plan model and parks when the lane empties, and a conversation with a turn in flight is left to its next turn.
- **Fallback lane page** (Plugins → Fallback lane → Settings) — the policy switch, the derived handling mode (read-only status: an empty lane waits, a lane with routes degrades), the lane, the profile tabs and editor, and the current state: every conversation still on a pay-as-you-go model (title, original route → current route, how long it has been down), the waiting queue, a manual restore of a chosen count or all at once, and a wake for abnormal conversations.
- **Restart recovery** — a fast lane materializes the most recent conversations after a restart and hands them to the policy, while a bounded sweep of the persisted logs adopts demotion episodes the restart orphaned.
- **Fallback model entries** (the model menu beside the composer) — three entries under the agent-team entry: a「use the fallback model」switch that demotes this session right now or switches it back now, at any time, and a model row whose label flips with that switch — it names the fallback model while nothing is demoted and the original model once one is — opening the same model list the host's own「more models」menu uses. The row you edit is always the side that is NOT running, so picking a model never disturbs the one in effect, and a change survives a restart through the session's records. A third row beside them — the auto-continue play key — queues one「please continue」into the conversation when it is idle, and hides itself while the session is running; it says continue in the same words the auto-continue plugin uses, through the same queued-message path.
- **DS Bot arm** (a model bar under DS Bot's composer) — DS Bot hides the host's model menu, so on its pages the same switch, value row and play key ride a compact bar below the input card: the model in effect with its status (on plan / on fallback / waiting), the「use the fallback model」switch, the fallback-or-original row opening the host model list, and the continue key. The same two writes as the menu rows, nothing more; a Bot's own model still lives in its details panel. Every other page is untouched (the bar answers nothing there).
- **Plain rate limits** get their own backoff — consecutive failures double the delay up to a minute, and a healthy turn clears it — so a sustained storm slows down instead of hammering at a fixed rhythm.
- The page is drawn with the Host's own UI kit (`@deepseek-ai/dsh-client-ui-primitives`), so it matches the plugin page it sits in; without that kit it falls back to equivalent native controls.

## Quick start

Install the plugin from npm (this also fetches the client bundle and the patch manifest the Host loads):

```sh

dsh plugin --profile web add dsh-understudy

```

Restart `dsh web`, then open Plugins → Fallback lane → Settings.

## Status

- **Done.** The policy, its operator tools (wake, revive, archive, unarchive, rename, brief) and its settings page, ported from `dsh-mobile-upgrade` at `01926ec`. On the first boot the settings you made there are imported and that plugin's policy is switched off. Mode sensing from the lane in force and the schedule-shift recompute are done.
- **Not done.** Nothing currently open.

## Documentation

- [简体中文](docs/zh-Hans/README.md)
- [繁體中文](docs/zh-Hant/README.md)
- [日本語](docs/ja/README.md)
- [한국어](docs/ko/README.md)
- [Français](docs/fr/README.md)
- [Español](docs/es/README.md)
- [Русский](docs/ru/README.md)
- [العربية](docs/ar/README.md)

## Development

```sh
npm ci
npm run check
```

`npm run check` runs four gates in order: the manifest checks (`scripts/check_manifest.py`), the source checks (`scripts/check_sources.ts`, which read the TypeScript AST instead of matching text), the rebuild-and-compare gate (`scripts/check_build.py`, which also type-checks: the committed `dist/` must equal what the sources compile to, byte for byte), and the test suites (`tests/smoke.ts` executes both halves the way the Host loads them; `tests/engine.ts` drives the engine against a fake clock and a fake Host; `tests/client-pins.ts` runs the settings page's real functions cut out of the source; `tests/legacy-takeover.ts` drives the settings takeover against a fake settings face). Nothing in `check` rewrites `dist/`: after changing a source, run `npm run build` and commit its output. Node 24 or newer is required: the tests are TypeScript and run on Node's own type stripping. Scripts in this repository are Python 3 or TypeScript; `.js` files appear only under `dist/`, as build artifacts.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `conversationModeEnabled` | `true` | The policy switch |
| `conversationModeLane` | two GLM and DeepSeek routes | The all-day lane, one `provider/model[/effort]` per line; MAY be empty — an empty lane (or an empty one inside a profile's window) means wait for the plan |
| `conversationModeProfiles` | empty | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`; the last added profile whose window matches (and whose `modelClasses`, when set, admit the conversation's current model) wins. A window with equal start and end is all day; an end of `24:00` is the day's last minute. `modelClasses` match by provider equal or by model / `provider/model` name starting with the class (case-insensitive); empty = every model. `buckets` are the `provider:window` windows watched while the profile is in force; empty = the global `conversationModeBuckets` list |
| `conversationModeBuckets` | `zai:fiveHour` | The plan windows watched, one `provider:window` per line |
| `conversationModeWakeBatch` | `1` | Conversations released per patrol (1–20) |
| `conversationModeWakeIntervalMs` | `4000` | Pause between patrols (250–600000 ms) |
| `conversationModeResumeText` | empty | The text sent to resume a parked conversation; empty uses the built-in wording |
| `conversationModeBootFastLane` | `true` | Materialize recent conversations first after a restart |
| `conversationModeReviveWindowMin` | `720` | Minutes after a restart during which a conversation counts as active before it |

A profile that still has `dsh-mobile-upgrade` installed: on the boot that finds no policy key on this plugin's row yet (its first one in that profile), this plugin imports the policy keys you set there, and on every boot it switches that plugin's policy off, because two engines over one profile would demote and release the same conversations twice. The import happens once: from then on a key cleared here stays cleared. A failed import leaves the old plugin running and is reported. Do this before upgrading `dsh-mobile-upgrade` to a version without the policy — once that plugin drops the keys from its schema, the Host no longer shows them and there is nothing left to import. `GET /plugins/dsh-understudy/conversation-mode/state` reports what the latest boot did under `legacyTakeover`.

## License

Released under the [Synthetic Source License 1.0](LICENSE) (SySL-1.0).

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## The name

An understudy is the theatre's stand-in: when the lead cannot go on, the understudy takes the stage, and hands the role back the moment the lead returns. That is the whole policy in one word — a fallback model holds the conversation while the plan model is unavailable, and gives it back when the plan recovers.

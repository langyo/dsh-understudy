<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>DeepSeek Harness 대화를 위한 플랜 소진 정책: 다른 모델로 전환하거나, 플랜 창이 돌아올 때까지 기다립니다.</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · [简体中文](../zh-Hans/README.md) · [繁體中文](../zh-Hant/README.md) · [日本語](../ja/README.md) · <strong>한국어</strong> · [Français](../fr/README.md) · [Español](../es/README.md) · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy`는 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)(`dsh`) 웹 프로파일용 플러그인입니다. 코딩 플랜의 쿼터 창을 지켜 보다가, 창이 다 쓰이면 각 대화를 어떻게 할지 결정합니다: 정렬 가능한 폴백 레인을 따라 내려가 종량제 모델로 이동하거나, 플랜이 리셋될 때까지 대화를 대기시킵니다. 어느 쪽이든 플랜 모델을 떠난 대화는 플랜이 회복되면 자동으로 원래 모델로 돌아옵니다.

이 저장소는 현재 `dsh-mobile-upgrade`에 들어 있는 플랜 소진 정책의 새로운 집입니다. 분리가 끝나면 그 플러그인은 모바일 UI 수정만 담당합니다. 정책은 동작을 바꾸지 않고 TypeScript로 이식되었으며, 새 작업은 그 위에서 시작합니다.

## 제공되는 것

- **플랜 소진 정책** — 스위치 하나로 플랜이 소진될 때 모든 대화(메인 세션과 서브에이전트 모두)를 어떻게 처리할지 결정합니다. 처리 방식은 다른 설정이 아니라 현재 적용 중인 레인에서 도출됩니다. 루트가 있는 레인은 그 레인을 따라 **강등**되고(드래그로 정렬 가능), 빈 레인은 감시 중인 플랜이 리셋될 때까지 **대기**합니다 — 하루 종일 빈 레인은 하루 종일 기다립니다. 플랜 상태는 cost-meter의 코딩 플랜 창에서 읽습니다. 그 밖의 쿼터 표시(잔액, go 쿼터, 사용자 지정 잔액, 게이트웨이 쿼터)는 참조하지 않습니다.
- **자동 복귀** — 종량제 모델로 강등된 대화는 플랜이 회복된 후 한 번의 순찰 안에 처음 사용하던 모델로 돌아갑니다. 이 선택은 세션에 기록되어 재시작 후에도 남습니다. 복귀는 점진적입니다. 순찰 한 번에 최대 `wakeBatch`개의 대화를 풀어 주므로, 회복된 플랜이 요청 폭풍에 한꺼번에 맞지 않습니다.
- **스케줄 프로파일** — 시간대 창(`21:00-07:00`, 자정을 넘을 수 있음; 시작과 끝이 같은 창은 **종일**, 끝의 `24:00`은 그날의 마지막 1분)을 가진 이름 붙은 프로파일이 번갈아 레인을 구동합니다. 마지막에 추가된 것이 이기며, 프로파일의 레인 뒤에는 자신이 덮지 않은 종일 레인의 나머지 부분이 이어집니다. 프로파일은 두 개의 선택적 조건을 가질 수 있습니다. `modelClasses`(대화의 현재 모델이 그중 하나와 일치할 때만 적용 — provider가 동일하거나, 모델 이름 또는 `provider/model` 이름이 클래스 이름으로 시작하는 경우, 대소문자 구분 없음; 비어 있으면 모든 모델에 적용)과 `buckets`(프로파일이 적용되는 동안 감시하는 `provider:window` 목록, 전역 목록을 대체; 비어 있으면 전역 `conversationModeBuckets`를 상속)입니다. 기간 경계를 넘을 때 유휴 대화를 한 번 재계산합니다. 플랜을 기다리던 대화는 새 기간에 레인이 있으면 풀려나고, 강등된 대화는 새 기간의 레인이 비어 있으면 플랜 모델로 돌아와 대기하며, 진행 중인 턴이 있는 대화는 다음 턴에 맡겨집니다.
- **폴백 레인 페이지**(플러그인 → 폴백 레인 → 설정) — 정책 스위치, 도출된 처리 방식(읽기 전용 상태: 레인이 비면 대기, 루트가 있으면 강등), 레인, 프로파일 탭과 편집기, 그리고 현재 상태: 아직 종량제 모델에 있는 모든 대화(제목, 원래 루트 → 현재 루트, 강등된 지 얼마나 되었는지), 대기열, 지정한 수 또는 전체 수동 복귀, 비정상 대화에 대한 wake를 담습니다.
- **재시작 복구** — 재시작 후 패스트 레인이 최근 대화를 구체화해 정책에 넘기고, 저장된 로그를 유한하게 훑어 재시작이 고아로 만든 강등 에피소드를 입양합니다.
- **폴백 모델 항목**(입력 상자 옆 모델 메뉴) — 에이전트 팀 항목 아래에 세 항목이 추가됩니다. 「폴백 모델 사용」스위치는 언제든지 이 세션을 지금 즉시 폴백 모델로 강등하고(또는 지금 즉시 원래 모델로 되돌리며), 모델 행의 레이블은 스위치에 따라 뒤집힙니다 — 강등되지 않았을 때는 폴백 모델을, 강등 중에는 원래 모델을 가리키며, 열면 호스트의 「더 많은 모델」과 같은 모델 목록이 펼쳐집니다. 편집하는 쪽은 항상 현재 적용되지 않은 쪽이므로 모델을 골라도 실행 중인 모델은 흔들리지 않습니다. 변경은 세션의 기록을 통해 재시작을 넘어 유지됩니다. 옆에는 세 번째 항목—「자동 계속(1회)」재생 버튼—이 있습니다. 세션이 유휴일 때 「계속」 한 마디를 큐에 넣고, 실행 중일 때는 스스로 숨습니다. 문구는 자동 계속 플러그인과 같은 말을 같은 큐 메시지 경로로 보냅니다.
- **DS Bot 지원**(DS Bot 입력창 아래 모델 바) — DS Bot은 호스트의 모델 메뉴를 숨기므로, 그 페이지에서는 같은 스위치·값 행·재생 키가 입력 카드 아래의 간결한 바로 놓입니다. 현재 적용 중인 모델과 그 상태(플랜 중/폴백 중/초기화 대기), "폴백 모델 사용" 스위치, 호스트 모델 목록을 여는 폴백/원본 모델 행, 계속 키. 메뉴 행과 같은 두 가지 쓰기만 있으며 그 이상은 아닙니다. Bot 자체 모델은 여전히 상세 패널에서 바꿉니다. 다른 페이지는 그대로입니다(바는 거기에 그려지지 않음).
- **일반 속도 제한**에는 전용 백오프가 있습니다 — 연속 실패마다 지연이 최대 1분까지 두 배로 늘고, 정상적인 턴이 이를 지웁니다 — 지속되는 폭풍은 고정된 리듬으로 두드리는 대신 스스로 느려집니다.
- 이 페이지는 Host 자체 UI 키트(`@deepseek-ai/dsh-client-ui-primitives`)로 그려져, 놓이는 플러그인 페이지와 어울립니다. 키트가 없으면 동등한 네이티브 컨트롤로 폴백합니다.

## 빠른 시작

npm에서 플러그인을 설치합니다(호스트가 로드하는 클라이언트 번들과 패치 매니페스트도 함께 가져옵니다):

```sh

dsh plugin --profile web add dsh-understudy

```

`dsh web`을 재시작한 뒤 플러그인 → 폴백 레인 → 설정을 여세요.

## 상태

- **완료.** 정책 본체, 그 운영 도구(wake, revive, archive, unarchive, rename, brief)와 설정 페이지. `dsh-mobile-upgrade`의 `01926ec`에서 이식했습니다. 첫 부팅 때 그곳에서 만든 설정을 가져오고, 그 플러그인의 정책을 끕니다. 적용 중인 레인에서 모드를 감지하는 것과 일정 변경 시 재계산은 완료되었습니다.
- **미완료.** 현재 없음.

## 문서

- [English](../../README.md)
- [简体中文](../zh-Hans/README.md)
- [繁體中文](../zh-Hant/README.md)
- [日本語](../ja/README.md)
- [Français](../fr/README.md)
- [Español](../es/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## 개발

```sh
npm ci
npm run check
```

`npm run check`는 네 개의 게이트를 이 순서로 실행합니다. 매니페스트 검사(`scripts/check_manifest.py`), 소스 검사(`scripts/check_sources.ts`, 텍스트 매칭 대신 TypeScript AST를 읽음), 재빌드 비교 게이트(`scripts/check_build.py`, 타입 검사도 겸함: 커밋된 `dist/`는 소스를 컴파일한 결과와 바이트 단위로 일치해야 함), 테스트 스위트(`tests/smoke.ts`는 Host가 로드하는 방식으로 두 부분을 실행합니다. `tests/engine.ts`는 가짜 시계와 가짜 Host로 엔진을 구동합니다. `tests/client-pins.ts`는 설정 페이지의 실제 함수를 소스에서 잘라 내어 실행합니다. `tests/legacy-takeover.ts`는 가짜 settings 면으로 설정 인계를 구동합니다). `check`의 어느 단계도 `dist/`를 다시 쓰지 않습니다. 소스를 바꾼 뒤에는 `npm run build`를 실행하고 그 결과를 커밋하세요. Node 24 이상이 필요합니다. 테스트는 TypeScript이며 Node 자체의 타입 제거로 실행됩니다. 이 저장소의 스크립트는 Python 3 또는 TypeScript만 사용하며, `.js` 파일은 빌드 산출물로서 `dist/` 아래에만 나타납니다.

## 설정

| 키 | 기본값 | 의미 |
|---|---|---|
| `conversationModeEnabled` | `true` | 정책 스위치 |
| `conversationModeLane` | GLM과 DeepSeek 두 루트 | 종일 레인. 한 줄에 하나의 `provider/model[/effort]`; 비워 둘 수 있음 — 빈 레인(프로파일 창 안의 빈 레인 포함)은 플랜을 기다린다는 뜻 |
| `conversationModeProfiles` | 비어 있음 | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`; 창이 일치하는(그리고 `modelClasses`가 설정되지 않았거나 대화의 현재 모델과 일치하는) 마지막으로 추가된 프로파일이 적용됩니다. 시작과 끝이 같은 창은 종일이고, 끝의 `24:00`은 그날의 마지막 1분입니다. `modelClasses`는 provider 동일 또는 모델 / `provider/model` 이름이 클래스 이름으로 시작하는 일치(대소문자 구분 없음)입니다. 비어 있음 = 모든 모델. `buckets`는 프로파일이 적용되는 동안 감시하는 `provider:window` 창입니다. 비어 있음 = 전역 `conversationModeBuckets` 목록 상속 |
| `conversationModeBuckets` | `zai:fiveHour` | 감시하는 플랜 창. 한 줄에 하나의 `provider:window` |
| `conversationModeWakeBatch` | `1` | 순찰당 해제되는 대화 수(1–20) |
| `conversationModeWakeIntervalMs` | `4000` | 순찰 사이 간격(250–600000 밀리초) |
| `conversationModeResumeText` | 비어 있음 | 대기 중인 대화를 재개시킬 때 보내는 텍스트. 비어 있으면 내장 문구를 사용합니다 |
| `conversationModeBootFastLane` | `true` | 재시작 후 먼저 최근 대화를 구체화합니다 |
| `conversationModeReviveWindowMin` | `720` | 재시작 후 몇 분 안에 끝난 대화까지 재시작 전 활성으로 간주하는지 |

`dsh-mobile-upgrade`가 아직 설치된 profile에서: 이 플러그인의 행에 아직 정책 키가 하나도 없는 부팅(그 profile에서의 첫 부팅)에 이 플러그인은 그곳에서 설정한 정책 키를 가져오고, 매 부팅마다 그 플러그인의 정책을 끕니다. 두 엔진이 하나의 profile을 두면 같은 대화를 두 번 강등하고 두 번 풀어 주기 때문입니다. 가져오기는 한 번만 일어납니다. 그 뒤에 여기서 지운 키는 다시 가져오지 않습니다. 가져오기가 실패하면 이전 플러그인이 계속 동작하며 그 사실이 보고됩니다. `dsh-mobile-upgrade`를 정책이 없는 버전으로 올리기 **전에** 이 작업을 하세요. 그 플러그인이 schema에서 키를 내려 버리면 Host는 더 이상 그 키들을 표시하지 않고, 가져올 것이 남지 않습니다. `GET /plugins/dsh-understudy/conversation-mode/state`는 `legacyTakeover` 아래에 최근 부팅이 무엇을 했는지 보고합니다.

## 라이선스

[Synthetic Source License 1.0](../../LICENSE)(SySL-1.0)로 배포됩니다.

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## 이름 유래

Understudy는 극장의 대역 배우입니다. 주연이 무대에 오를 수 없게 되면 대역이 무대에 서고, 주연이 돌아오는 순간 역할을 돌려줍니다. 한 단어가 정책 전체를 말합니다 — 플랜 모델을 쓸 수 없는 동안은 폴백 모델이 대화를 받쳐 주고, 플랜이 회복하면 돌려줍니다.
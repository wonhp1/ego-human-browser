# ego-human-browser API 레퍼런스

`ego_human_browser.mjs`가 제공하는 프리셋, 세션 래퍼, 개별 헬퍼 함수의 시그니처와 반환값 명세다.

---

## 1. 프리셋 (`BEHAVIOR_PRESETS`)

동결 객체(`Object.freeze`)로 제공되는 3종 프리셋이다.

| 항목 | `strict` | `balanced` (기본값) | `fast` |
| --- | --- | --- | --- |
| 권장 용도 | 신중한 인터랙션이 필요한 웹 작업 | 일반 웹 폼 입력·예약·조회 | 빠른 UI 조작 |
| `speedMultiplier` | `1.0` | `0.85` | `0.55` |
| `isTrusted === true` | 100% | 100% | 100% |

---

## 2. 세션 래퍼: `createHumanSession`

```js
createHumanSession(page, {
  task = null,
  preset = "balanced",
  tempo = "random",
  profileOverrides = {},
  securityExtraRules = [],
} = {})
```

`createSessionRhythmProfile({ preset, tempo, ...profileOverrides })`를 생성해 `page`·`task`·`profile`·`securityExtraRules`가 바인딩된 세션 객체를 반환한다.

| 메서드 / 속성 | 대응 개별 함수 | 설명 |
| --- | --- | --- |
| `profile` | `createSessionRhythmProfile(...)` 결과 | 세션 프로파일 객체 |
| `preset` | 선택된 프리셋 이름 | `"strict"` \| `"balanced"` \| `"fast"` |
| `move(targetX, targetY, opts?)` | `humanMoveMouse(page, targetX, targetY, opts)` | 포인터 좌표 이동 |
| `click(selectorOrCoords, opts?)` | `humanClick(page, selectorOrCoords, opts)` | 셀렉터 또는 `{ x, y }` 클릭 |
| `hover(selectorOrCoords, opts?)` | `humanHover(page, selectorOrCoords, opts)` | 요소 호버 |
| `wheel(totalDeltaY, opts?)` | `humanWheelScroll(page, totalDeltaY, opts)` | 세로 휠 스크롤 |
| `readPage(opts?)` | `humanReadPage(page, opts)` | 페이지 스크롤 탐색 |
| `type(selector, text, opts?)` | `humanType(page, selector, text, opts)` | 텍스트 입력 |
| `fillForm(fields, opts?)` | `humanFillForm(page, fields, opts)` | 다중 폼 필드 입력 |
| `composeBlocks(blocks, opts?)` | `humanComposeBlocks(page, blocks, opts)` | 에디터 블록 입력 |
| `reviewBeforeSubmit(opts?)` | `humanReviewBeforeSubmit(page, opts)` | 제출 전 화면 검토 |
| `cooldown(minSec?, maxSec?, opts?)` | `humanCooldown(minSec, maxSec, opts)` | 작업 간 대기 |
| `captureRegion(outputPath, opts?)` | `captureRegionWithJitter(page, outputPath, opts)` | 영역 캡처 |
| `checkSecurity(taskOrOpts?, maybeOpts?)` | `checkSecurityChallengeAndHandOff(page, task, opts)` | 보안 인증 화면 감지 |
| `getCursor()` | `getCursorPosition(page)` | 마지막 포인터 좌표 조회 |
| `resetCursor(coords?)` | `resetCursorPosition(page, coords)` | 포인터 좌표 초기화 |

---

## 3. 개별 함수 목록 (21 Exports)

### 세션 · 유틸리티
- `BEHAVIOR_PRESETS`: `{ strict, balanced, fast }`
- `createSessionRhythmProfile({ preset = "balanced", tempo = "random", ...overrides } = {})`: 세션 프로파일 객체 생성
- `randomInt(min, max)`: `[min, max]` 폐구간 정수 반환 (`node:crypto`)
- `randomWait(minMs, maxMs, { dryRun = false } = {})`: 구간 내 대기 후 경과 `ms` 반환
- `shuffleArray(items)`: 원본을 변경하지 않고 요소를 재배열한 배열 반환
- `getCursorPosition(page)` / `resetCursorPosition(page, coords?)`: 페이지별 포인터 좌표 관리

### 포인터 · 스크롤 · 페이지 탐색
- `humanMoveMouse(page, targetX, targetY, opts?)`: 지정 좌표로 포인터 이동
- `humanClick(page, selectorOrCoords, opts?)`: 셀렉터 또는 좌표에 네이티브 클릭 수행 (`isTrusted: true`)
- `humanHover(page, selectorOrCoords, opts?)`: 셀렉터 또는 좌표에 네이티브 호버 수행 (`isTrusted: true`)
- `humanWheelScroll(page, totalDeltaY, opts?)`: 세로 휠 스크롤 수행
- `humanReadPage(page, opts?)`: 지정 시간 동안 페이지 스크롤 탐색 수행

### 입력 · 폼 · 에디터 · 검토
- `humanType(page, selector, text, opts?)`: 입력 필드에 텍스트 입력 (`clearExisting`, `waitBeforeSubmit`, `dryRun` 등 지원)
- `humanFillForm(page, fields, opts?)`:
  - `fields`: `Array<{ selector, value?, type?: "text" | "select" | "checkbox" | "radio" | "click", clearExisting?, orderGroup?, label? }>`
  - `orderGroup` 오름차순으로 단계 실행
- `humanComposeBlocks(page, blocks, opts?)`:
  - `blocks`: `Array<{ type: "text" | "html" | "heading" | "quote" | "divider" | "image" | "pause", text?, html?, mode?, filePath?, caption?, minPauseMs?, maxPauseMs? }>`
- `humanReviewBeforeSubmit(page, opts?)`: 제출 직전 화면 스크롤 검토 수행

### 대기 · 캡처
- `humanCooldown(minSec = 10, maxSec = 30, opts?)`: 작업 간 대기 수행
- `randomScheduleJitter({ minMin = 1, maxMin = 8, dryRun = false } = {})`: 스케줄 시작 지연 대기
- `captureRegionWithJitter(page, outputPath, opts?)`: 화면 캡처 및 영역 크롭 + `sha256` 반환 (macOS `sips` 우선, Python Pillow 폴백)

### 보안 인증 감지 및 `handOff`
- `checkSecurityChallengeAndHandOff(page, task, { autoHandOff = true, extraRules = [] } = {})`
  - **공통 카테고리**: `captcha`, `two_factor_auth`, `login_reauth` 및 추가 접근 확인 화면
  - **오탐 방지**: `<article>`, `[role="article"]`, `<script>`, `<style>`, `<pre>`, `<code>` 및 비가시(`display:none`, `visibility:hidden`, `opacity:0`, `aria-hidden="true"`) 요소 텍스트 제외
  - **감지 시 동작**: `autoHandOff === true`이고 `task.handOff`가 존재하면 즉시 `await task.handOff()` 호출 후 `{ blocked: true, reason, category, url, signals, handedOff }` 반환

#### `extraRules` 플러그인 예시

```js
const check = await checkSecurityChallengeAndHandOff(page, task, {
  extraRules: [
    {
      category: "two_factor_auth",
      label: "custom_site_verify",
      urlPatterns: ["/security/check", /\/verify\/device/i],
      selectors: ["#custom-verify-modal", "[data-testid='verify-challenge']"],
      textPatterns: ["추가 본인 확인", /confirm your identity/i],
    },
  ],
});

if (check.blocked) {
  throw new Error(`HANDOFF_REQUIRED: ${check.reason}`);
}
```

---
name: ego-human-browser
description: ego-browser로 외부 웹사이트(웹 폼, 리치 에디터, 일반 웹 애플리케이션 등)를 조작할 때 네이티브 입력 기반 고수준 인터랙션 헬퍼와 보안 handOff를 사용하기 위해 ego-browser 스킬과 함께 로드하는 도메인 중립 동반 스킬. (Companion skill for ego-browser providing high-level native input helpers, presets, form/editor actions, and security handOff across any website.)
metadata:
  version: "1.0.0"
---

# ego-human-browser

`ego-browser`로 외부 웹사이트를 조작할 때 네이티브 입력(`isTrusted === true`) 기반의 고수준 인터랙션 헬퍼를 제공하는 전 웹 범용 동반 스킬(Companion Skill)이다.

- **도메인 중립**: 웹 폼, 리치 에디터, 대시보드 등 어떤 웹사이트에서도 동일하게 사용한다.
- **`ego-browser`를 대체하지 않고 함께 조합한다**:
  - **브라우저 수명주기·탐색·관찰 (`ego-browser`)**: `taskSpace`, `page.goto`, `page.snapshot`, `page.waitForSelector`, `page.setInputFiles`, `task.handOff`, `task.finish`
  - **고수준 UI 인터랙션 (`ego-human-browser`)**: `createHumanSession`, `humanClick`, `humanHover`, `humanMoveMouse`, `humanWheelScroll`, `humanReadPage`, `humanType`, `humanFillForm`, `humanComposeBlocks`, `humanReviewBeforeSubmit`, `humanCooldown`, `captureRegionWithJitter`, `checkSecurityChallengeAndHandOff`

---

## 프리셋 선택 기준

| 상황 / 작업 유형 | 권장 모드 | 비고 |
| --- | --- | --- |
| 신중한 인터랙션이 필요한 웹 페이지 활동·입력·탐색 | `strict` | 가장 여유로운 속도 및 전체 인터랙션 옵션 활성 |
| 일반 외부 웹사이트에서의 폼 입력·예약·조회·작성 | `balanced` (기본값) | 속도와 안정성의 기본 균형 모드 |
| 빠른 속도가 필요한 가벼운 UI 조작 | `fast` | 최소 지연, 네이티브 입력(`isTrusted=true`) 100% 유지 |
| 로컬 개발 서버(`localhost` / `127.0.0.1`) QA·디버깅, 단순 1회 조회 | **생략** (`ego-browser` 단독) | 이 스킬을 로드하지 않고 기본 `ego-browser` API만 직접 사용 |

---

## 필수 실행 규칙 (`ego-browser nodejs`의 `cwd="/"` 대응)

`ego-browser nodejs`는 내부 작업 디렉토리가 `/`이며 셸 환경변수(`process.env`)를 상속하지 않는다.

1. **항상 셸에서 절대경로를 먼저 확장한 뒤 `pathToFileURL(...).href`로 동적 `import()`한다.**
   - 프로젝트 워크스페이스 설치 시: `$PWD/.agents/skills/ego-human-browser/scripts/ego_human_browser.mjs`
   - 전역 스킬 설치 시: `$HOME/.gemini/config/skills/ego-human-browser/scripts/ego_human_browser.mjs` (또는 `$HOME/.agents/skills/ego-human-browser/scripts/ego_human_browser.mjs`)
2. **상대경로 동적 import나 stdin 파이프 리다이렉션은 사용하지 않는다.** 항상 `ego-browser nodejs -e "..."` 형태로 실행하고, `try { ... } finally { await task.finish({ keep: [] }); }`로 태스크스페이스와 탭을 정리한다.

### 빠른 시작 (`createHumanSession` 패턴)

```bash
HELPER="$PWD/.agents/skills/ego-human-browser/scripts/ego_human_browser.mjs"
ego-browser nodejs -e "
const { pathToFileURL } = await import('node:url');
const { createHumanSession } = await import(pathToFileURL('$HELPER').href);
const task = await taskSpace('web-interaction-session');
const page = task.page('p1');
const human = createHumanSession(page, { task, preset: 'balanced' });
try {
  await page.goto('https://example.com');
  if ((await human.checkSecurity()).blocked) throw new Error('HANDOFF_REQUIRED');
  await human.readPage({ minScrolls: 1, maxScrolls: 2 });
  await human.click('a', { label: 'open article link' });
} finally {
  await task.finish({ keep: [] });
}
"
```

> 전역 스킬로 설치한 경우 첫 줄만 `HELPER="$HOME/.gemini/config/skills/ego-human-browser/scripts/ego_human_browser.mjs"`로 바꾸면 어느 디렉토리에서나 동일하게 실행된다.

---

## 주요 세션 메서드 (`createHumanSession`)

- `human.click(selectorOrCoords, opts)` — 요소 클릭
- `human.hover(selectorOrCoords, opts)` — 요소 호버 (드롭다운·툴팁 열기)
- `human.move(targetX, targetY, opts)` — 포인터 좌표 이동
- `human.wheel(totalDeltaY, opts)` — 세로 휠 스크롤
- `human.readPage(opts)` — 페이지 스크롤 탐색
- `human.type(selector, text, opts)` — 텍스트 입력
- `human.fillForm(fields, opts)` — 다중 폼 필드 입력 (`orderGroup` 순서 제어 지원)
- `human.composeBlocks(blocks, opts)` — 리치 에디터 블록 입력
- `human.reviewBeforeSubmit(opts)` — 제출 전 화면 검토
- `human.cooldown(minSec, maxSec, opts)` — 작업 간 대기
- `human.captureRegion(outputPath, opts)` — 화면 영역 캡처
- `human.checkSecurity(opts)` — 보안 인증 화면 감지 및 `task.handOff()`

---

## 보안 / 인증 화면 즉시 `handOff` 원칙

- 페이지 이동 직후, 로그인 직후, 폼 제출 전후에 `await human.checkSecurity()`(또는 `checkSecurityChallengeAndHandOff(page, task, { extraRules })`)를 호출한다.
- 공통 보안 확인 화면(CAPTCHA, 2단계 인증, 로그인 재인증 등)을 URL + 가시 DOM(iframe 포함) + UI 텍스트로 감지하며, `<article>`/`<main>` 본문 내 단순 단어 언급 등 오탐을 방지한다.
- 특정 웹사이트의 커스텀 인증 모달은 `extraRules` 플러그인 배열로 확장한다.
- **감지 즉시 자동 진행을 중단하고 `await task.handOff()`로 사용자에게 제어권을 넘긴다.**

---

## 기본 준수 사항

1. **네이티브 입력 전용**: 페이지 평가 스크립트에서 DOM 합성 클릭이나 합성 이벤트 주입을 사용하지 않고 `isTrusted === true`인 브라우저 네이티브 입력만 사용한다.
2. **Playwright 미지원 API 호출 금지**: `ego-browser`는 Playwright가 아니다. `locator()`, `getByRole()`, `context()`, `expect()`, `route()` 등 미지원 메서드를 호출하지 않는다.
3. **`label` 옵션 스코프 준수**: `label` 옵션은 `click`, `dblclick`, `hover`, `dragAndDrop`, `mouse.click`, `mouse.move`, `mouse.wheel` 같은 포인터 액션에만 전달한다.
4. **보안·인증 화면 자동 통과 시도 금지**: reCAPTCHA, hCaptcha, Cloudflare Turnstile, 2FA 등 추가 보안 확인 화면은 자동 통과를 시도하지 않고 즉시 `task.handOff()`로 사용자에게 제어권을 넘긴다.
5. **탭·태스크스페이스 정리**: 실행 완료 또는 오류 발생 시 `task.finish({ keep: [] })`로 탭을 정리한다.

---

## 상세 레퍼런스

- 전체 함수 시그니처, 옵션, 반환값 및 `extraRules` 예시는 [references/presets_and_api.md](references/presets_and_api.md)를 참고한다.

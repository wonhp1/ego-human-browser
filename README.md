# ego-human-browser

`ego-browser`와 함께 조합해 사용하는 **범용 브라우저 인터랙션 헬퍼 및 에이전트 스킬(v1.0)**입니다.

---

## `ego-browser`와의 관계

`ego-human-browser`는 별도의 브라우저 자동화 프레임워크나 상위 오케스트레이터가 아닙니다.  
**기존 `ego-browser` 스킬을 그대로 사용하면서, 같은 `ego-browser nodejs -e` 스크립트 안에서 고수준 UI 액션 헬퍼를 `import`해 조합하는 동반 스킬(Companion Skill)**입니다.

| 담당 영역 | 사용 도구 | 예시 |
| --- | --- | --- |
| 브라우저 실행 · 탭 · 스냅샷 · 파일업로드 · 네비게이션 | **`ego-browser`** | `taskSpace`, `page.goto`, `page.snapshot`, `page.waitForSelector`, `page.setInputFiles`, `task.finish` |
| 고수준 포인터 · 스크롤 · 입력 · 폼 · 블록 작성 · 보안 `handOff` | **`ego-human-browser`** | `createHumanSession`, `humanClick`, `humanHover`, `humanReadPage`, `humanFillForm`, `humanType`, `checkSecurityChallengeAndHandOff` |

- 로컬 개발 서버(`localhost`) QA/디버깅이나 단순 1회 조회에서는 이 스킬을 생략하고 기본 `ego-browser`만 단독 사용하면 됩니다.

---

## 설치 방법

### 방법 1. 전역 스킬 심볼릭 링크 + `GEMINI.md` 자동 적용 룰 (권장)

한 번 연결해 두면 어떤 프로젝트에서 작업하든 에이전트가 필요할 때 자동으로 스킬을 로드할 수 있습니다.

```bash
# 이 저장소 루트에서 실행
mkdir -p "$HOME/.gemini/config/skills" "$HOME/.agents/skills"
ln -sfn "$PWD/.agents/skills/ego-human-browser" "$HOME/.gemini/config/skills/ego-human-browser"
ln -sfn "$PWD/.agents/skills/ego-human-browser" "$HOME/.agents/skills/ego-human-browser"
```

전역 `GEMINI.md`(또는 에이전트 글로벌 룰 파일)에 아래 규칙을 추가해 두면 외부 웹사이트 작업 시 자동으로 `ego-browser`와 함께 적용됩니다.

```markdown
## 외부 웹사이트 브라우저 인터랙션 규칙
- `ego-browser`로 일반 웹페이지·폼 작성·리치 에디터 등 외부 웹사이트를 조작할 때는 `ego-browser` 스킬과 함께 `ego-human-browser` 스킬을 로드한다.
- 작업 성격에 따라 `preset: "strict"` / `"balanced"` / `"fast"`를 선택한다.
- 로컬 개발 서버(`localhost` / `127.0.0.1`) QA나 단순 1회 정보 조회는 기본 `ego-browser`만 단독 사용한다.
- CAPTCHA, 2FA, 로그인 재인증 등 추가 보안 확인이 나타나면 즉시 `task.handOff()`로 사용자에게 제어권을 넘긴다.
```

### 방법 2. 특정 프로젝트 로컬 복사

프로젝트 저장소 안에 스킬을 독립적으로 포함시키고 싶다면 폴더를 그대로 복사합니다.

```bash
mkdir -p "/path/to/your-project/.agents/skills"
cp -R ".agents/skills/ego-human-browser" "/path/to/your-project/.agents/skills/ego-human-browser"
```

---

## 5줄 빠른 시작 (`createHumanSession` + `pathToFileURL`)

> **중요**: `ego-browser nodejs`는 내부 작업 디렉토리가 `/`이며 셸 환경변수를 상속하지 않습니다. 따라서 상대경로 import나 stdin 파이프 대신, **셸에서 절대경로를 확장한 뒤 `pathToFileURL(...).href`로 동적 `import()`**하세요.

```bash
# 워크스페이스 설치 기준 (전역 설치 시 $HOME/.gemini/config/skills/ego-human-browser/scripts/ego_human_browser.mjs 사용)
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
  await human.click('a', { label: 'open link' });
} finally {
  await task.finish({ keep: [] });
}
"
```

---

## 프리셋 (`BEHAVIOR_PRESETS`)

| 항목 | `strict` | `balanced` (기본값) | `fast` |
| --- | --- | --- | --- |
| 권장 용도 | 신중한 인터랙션이 필요한 웹 작업 | 일반 웹 폼 작성·페이지 작업 | 가벼운 UI 조작 |
| 상대 속도 | `~1.0x` | `~0.85x` | `~0.55x` |
| 네이티브 입력 (`isTrusted === true`) | 100% | 100% | 100% |

전체 API 시그니처와 `extraRules` 보안 플러그인 예시는 [.agents/skills/ego-human-browser/references/presets_and_api.md](.agents/skills/ego-human-browser/references/presets_and_api.md)에서 확인할 수 있습니다.

---

## 저장소 구조

```text
ego-human-browser/
├── .gitignore
├── README.md
├── .agents/
│   └── skills/
│       └── ego-human-browser/
│           ├── SKILL.md
│           ├── references/
│           │   └── presets_and_api.md
│           └── scripts/
│               ├── ego_human_browser.mjs
│               └── test_engine.mjs
└── tests/
    ├── test_package.mjs
    ├── live_human_telemetry_test.mjs
    └── record_live_tests.mjs
```

---

## 테스트 실행 방법

```bash
# 1. 엔진 단위 검증
node .agents/skills/ego-human-browser/scripts/test_engine.mjs

# 2. 스킬 패키징 · API 계약 통합 검증
node tests/test_package.mjs

# 3. 실제 ego-browser 라이브 검증 (로컬 격리 서버 사용, 종료 시 탭 0개 자동 정리)
node tests/live_human_telemetry_test.mjs
```

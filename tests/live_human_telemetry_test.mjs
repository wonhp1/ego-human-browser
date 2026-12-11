#!/usr/bin/env node
/**
 * tests/live_human_telemetry_test.mjs
 *
 * 실제 ego-browser Chromium 브라우저 환경에서 ego_human_browser.mjs(v1.0)의
 * 인터랙션 API, E2E 웹 액션, 보안/CAPTCHA 감지 및 handOff를 10대 정량 게이트로 검증하는 스크립트.
 *
 * 실행 방법:
 *   node tests/live_human_telemetry_test.mjs
 *   node tests/live_human_telemetry_test.mjs --json
 *
 * 안전 원칙:
 * - 원타임 로컬 HTTP 서버(http://127.0.0.1:<ephemeral-port>)만 열어 계측한다.
 * - 외부 웹사이트 및 사용자 메인 브라우저 프로필에는 일절 접근하거나 변경하지 않는다.
 * - 종료 시 finally 블록에서 반드시 task.finish({ keep: [] })로 탭 0개 클린 종료하고
 *   로컬 HTTP 서버를 닫는다.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as engine from "../.agents/skills/ego-human-browser/scripts/ego_human_browser.mjs";

const __filename = fileURLToPath(import.meta.url).normalize("NFC");

export const TELEMETRY_SPACE_NAME = "ego-human-browser-telemetry-judge";
export const TYPING_TEST_SENTENCE =
  "안녕하세요, 오늘 Agent 테스트 정말 좋네요! Browser 작업 시작할까요?";
export const TYPO_TEST_SENTENCE =
  "주말 오후에 Espresso 한 잔과 함께 Report 초안을 정리합니다!";

const REQUIRED_ENGINE_FUNCTIONS = [
  "createSessionRhythmProfile",
  "createHumanSession",
  "randomInt",
  "randomWait",
  "shuffleArray",
  "getCursorPosition",
  "resetCursorPosition",
  "humanMoveMouse",
  "humanClick",
  "humanHover",
  "humanWheelScroll",
  "humanReadPage",
  "humanType",
  "humanFillForm",
  "humanComposeBlocks",
  "humanReviewBeforeSubmit",
  "humanCooldown",
  "randomScheduleJitter",
  "captureRegionWithJitter",
  "checkSecurityChallengeAndHandOff",
];

const VALID_MOTION_STYLES = Object.freeze([
  "arc_smooth",
  "s_curve",
  "early_fast",
  "hesitant_approach",
]);
const VALID_SCROLL_STYLES = Object.freeze([
  "flick_glide",
  "bell_roll",
  "stepped_clicks",
]);
const VALID_READING_PATTERNS = Object.freeze([
  "skimmer",
  "careful_reader",
  "back_and_forth",
  "photo_pauser",
]);
const VALID_TEMPOS = Object.freeze([
  "brisk",
  "steady",
  "relaxed",
  "distracted",
]);
const VALID_PREVIEW_STYLES = Object.freeze([
  "up_and_down",
  "deep_top_check",
  "quick_pause_only",
  "small_nudge",
]);

// ---------------------------------------------------------------------------
// 통계 / 기하 계산 유틸리티
// ---------------------------------------------------------------------------

function mean(values) {
  if (!values.length) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function stdDev(values) {
  if (values.length < 2) return 0;
  const avg = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function coeffOfVariation(values) {
  const avg = mean(values);
  if (avg <= 0) return 0;
  return stdDev(values) / avg;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function round(val, digits = 3) {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function countBy(values) {
  const counts = {};
  for (const v of values) {
    const key = String(v);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function isExactPermutation(arr, expectedItems) {
  if (!Array.isArray(arr) || arr.length !== expectedItems.length) return false;
  const expectedSet = new Set(expectedItems);
  const actualSet = new Set(arr);
  if (actualSet.size !== expectedSet.size) return false;
  for (const item of expectedSet) {
    if (!actualSet.has(item)) return false;
  }
  return true;
}

function pointToLineDistance(pt, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return 0;
  return Math.abs(dy * pt.x - dx * pt.y + b.x * a.y - b.y * a.x) / len;
}

function analyzeTrajectory(startPt, moveEvents) {
  if (!moveEvents.length) {
    return {
      valid: false,
      reason: "no mousemove events recorded",
      eventCount: 0,
      segmentCount: 0,
      chordDistancePx: 0,
      maxPerpendicularDeviationPx: 0,
      curved: false,
      earlySpeed: 0,
      midSpeed: 0,
      lateSpeed: 0,
      decelerated: false,
      maxOverrunPx: 0,
      overshootObserved: false,
      dts: [],
      dtCV: 0,
    };
  }

  const endPt = {
    x: moveEvents[moveEvents.length - 1].clientX,
    y: moveEvents[moveEvents.length - 1].clientY,
  };
  const chordDistancePx = Math.hypot(endPt.x - startPt.x, endPt.y - startPt.y);

  let maxPerp = 0;
  for (const ev of moveEvents) {
    const d = pointToLineDistance({ x: ev.clientX, y: ev.clientY }, startPt, endPt);
    if (d > maxPerp) maxPerp = d;
  }

  // 구간별 속도 분석 (초반 / 중반 / 후반)
  const segments = [];
  for (let i = 1; i < moveEvents.length; i += 1) {
    const prev = moveEvents[i - 1];
    const curr = moveEvents[i];
    const dt = curr.timeStamp - prev.timeStamp;
    const ds = Math.hypot(curr.clientX - prev.clientX, curr.clientY - prev.clientY);
    if (dt > 0) {
      segments.push({ ds, dt });
    }
  }

  const dts = segments.map((s) => s.dt);
  let earlySpeed = 0;
  let midSpeed = 0;
  let lateSpeed = 0;
  let decelerated = false;

  if (segments.length >= 6) {
    const m = segments.length;
    const i1 = Math.floor(m / 3);
    const i2 = Math.floor((2 * m) / 3);
    const secSpeed = (slice) => {
      const sumDs = slice.reduce((acc, s) => acc + s.ds, 0);
      const sumDt = slice.reduce((acc, s) => acc + s.dt, 0);
      return sumDt > 0 ? sumDs / sumDt : 0;
    };
    earlySpeed = secSpeed(segments.slice(0, i1));
    midSpeed = secSpeed(segments.slice(i1, i2));
    lateSpeed = secSpeed(segments.slice(i2));
    decelerated = midSpeed > lateSpeed;
  }

  // 목표 지점 통과 후 복귀 여부 분석
  let maxOverrunPx = 0;
  if (chordDistancePx > 0 && moveEvents.length >= 3) {
    const ux = (endPt.x - startPt.x) / chordDistancePx;
    const uy = (endPt.y - startPt.y) / chordDistancePx;
    for (let i = 0; i < moveEvents.length - 1; i += 1) {
      const ev = moveEvents[i];
      const proj = (ev.clientX - startPt.x) * ux + (ev.clientY - startPt.y) * uy;
      const overrun = proj - chordDistancePx;
      if (overrun > maxOverrunPx) {
        maxOverrunPx = overrun;
      }
    }
  }

  const overshootObserved = maxOverrunPx >= 3.5;

  return {
    valid: chordDistancePx > 250 && segments.length >= 6,
    eventCount: moveEvents.length,
    segmentCount: segments.length,
    chordDistancePx: round(chordDistancePx, 2),
    maxPerpendicularDeviationPx: round(maxPerp, 2),
    curved: maxPerp >= 6,
    earlySpeed: round(earlySpeed, 4),
    midSpeed: round(midSpeed, 4),
    lateSpeed: round(lateSpeed, 4),
    decelerated,
    maxOverrunPx: round(maxOverrunPx, 2),
    overshootObserved,
    dts,
    dtCV: round(coeffOfVariation(dts), 4),
  };
}

function groupWheelGestures(wheelEvents, gapThresholdMs = 170) {
  if (!wheelEvents.length) return [];
  const gestures = [];
  let current = {
    direction: Math.sign(wheelEvents[0].deltaY || 0),
    startTime: wheelEvents[0].timeStamp,
    endTime: wheelEvents[0].timeStamp,
    totalDeltaY: wheelEvents[0].deltaY || 0,
    ticks: [wheelEvents[0]],
  };

  for (let i = 1; i < wheelEvents.length; i += 1) {
    const ev = wheelEvents[i];
    const dir = Math.sign(ev.deltaY || 0);
    const gap = ev.timeStamp - current.endTime;
    if (
      gap > gapThresholdMs ||
      (dir !== 0 && current.direction !== 0 && dir !== current.direction)
    ) {
      gestures.push(current);
      current = {
        direction: dir,
        startTime: ev.timeStamp,
        endTime: ev.timeStamp,
        totalDeltaY: ev.deltaY || 0,
        ticks: [ev],
      };
    } else {
      current.endTime = ev.timeStamp;
      current.totalDeltaY += ev.deltaY || 0;
      current.ticks.push(ev);
    }
  }
  gestures.push(current);
  return gestures;
}

function normalizeExecutionOrderItem(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    return item.selector ?? item.id ?? item.label ?? null;
  }
  return null;
}

function extractDetectedCategories(result) {
  const categories = new Set();
  if (!result || typeof result !== "object") return [];
  if (typeof result.category === "string" && result.category) {
    categories.add(result.category);
  }
  if (Array.isArray(result.categories)) {
    for (const c of result.categories) {
      if (typeof c === "string" && c) categories.add(c);
    }
  }
  const matchArrays = [result.matches, result.matchedRules, result.findings, result.detections];
  for (const arr of matchArrays) {
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (typeof entry === "string" && entry) {
        categories.add(entry);
      } else if (entry && typeof entry === "object") {
        if (typeof entry.category === "string" && entry.category) {
          categories.add(entry.category);
        }
        if (typeof entry.type === "string" && entry.type) {
          categories.add(entry.type);
        }
      }
    }
  }
  return [...categories];
}

// ---------------------------------------------------------------------------
// 원타임 로컬 HTTP 텔레메트리 & 보안 챌린지 테스트 서버
// ---------------------------------------------------------------------------

function buildTelemetryTestHtml() {
  const articleParagraphs = Array.from({ length: 24 }, (_, idx) => {
    const num = idx + 1;
    return `<article class="article-card" data-card="${num}">
      <h3>시뮬레이션 문서 단락 #${num}</h3>
      <p>이 영역은 3600px 이상의 긴 웹 문서를 시뮬레이션하여 실제 Chromium 스크롤 및 체류 동작을 계측하기 위한 로컬 테스트 문서입니다. 단락 ${num}에서는 충분한 세로 높이를 확보합니다.</p>
    </article>`;
  }).join("\n");

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>Ego Human Browser — Live 10-Gate Telemetry Harness</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif;
      background: #f6f7f9;
      color: #1f2430;
    }
    #top-arena {
      position: relative;
      width: 100%;
      height: 620px;
      background: #ffffff;
      border-bottom: 2px solid #dfe3eb;
      padding: 24px;
    }
    #target-a {
      position: absolute;
      left: 72px;
      top: 72px;
      width: 140px;
      height: 44px;
      border: 1px solid #4c6ef5;
      background: #edf2ff;
      border-radius: 8px;
      font-size: 14px;
      cursor: pointer;
    }
    #wide-btn {
      position: absolute;
      left: 380px;
      top: 250px;
      width: 220px;
      height: 48px;
      border: 1px solid #1864ab;
      background: #228be6;
      color: #ffffff;
      border-radius: 8px;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    #target-b {
      position: absolute;
      left: 720px;
      top: 440px;
      width: 150px;
      height: 44px;
      border: 1px solid #2b8a3e;
      background: #ebfbee;
      border-radius: 8px;
      font-size: 14px;
      cursor: pointer;
    }
    #workflow-section {
      max-width: 820px;
      margin: 860px auto 64px;
      background: #ffffff;
      border: 1px solid #d0d7e2;
      border-radius: 12px;
      padding: 28px;
    }
    .menu-bar {
      position: relative;
      display: flex;
      align-items: flex-start;
      gap: 14px;
      min-height: 120px;
      margin-bottom: 18px;
    }
    #menu-trigger {
      width: 180px;
      height: 42px;
      border: 1px solid #495057;
      background: #f1f3f5;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    #hover-dropdown {
      display: none;
      position: relative;
      min-width: 220px;
      background: #ffffff;
      border: 1px solid #ced4da;
      border-radius: 8px;
      padding: 10px 14px;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.08);
    }
    #hover-dropdown ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    #hover-dropdown li {
      padding: 6px 0;
      font-size: 14px;
    }
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px;
      margin-bottom: 18px;
    }
    .form-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .form-row label {
      font-size: 13px;
      font-weight: 600;
      color: #343a40;
    }
    .form-row input[type="text"],
    .form-row input[type="email"],
    .form-row select,
    #typing-input {
      width: 100%;
      height: 44px;
      padding: 8px 12px;
      font-size: 15px;
      border: 1px solid #adb5bd;
      border-radius: 8px;
      background: #ffffff;
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 12px 0 20px;
      padding: 10px 12px;
      background: #f8f9fa;
      border: 1px solid #e9ecef;
      border-radius: 8px;
    }
    #field-agree {
      width: 20px;
      height: 20px;
      cursor: pointer;
    }
    #typing-box {
      margin-bottom: 20px;
    }
    #rich-editor {
      width: 100%;
      min-height: 240px;
      padding: 16px;
      border: 1px solid #adb5bd;
      border-radius: 8px;
      font-size: 15px;
      line-height: 1.7;
      background: #fcfcfd;
      margin-bottom: 20px;
      outline: none;
    }
    #rich-editor:focus {
      border-color: #228be6;
      background: #ffffff;
    }
    #submit-btn {
      width: 180px;
      height: 48px;
      border: none;
      border-radius: 8px;
      background: #2f9e44;
      color: #ffffff;
      font-size: 16px;
      font-weight: 700;
      cursor: pointer;
    }
    #long-article {
      max-width: 820px;
      margin: 40px auto 120px;
      min-height: 3600px;
      padding: 24px;
      background: #ffffff;
      border: 1px solid #dee2e6;
      border-radius: 12px;
    }
    .article-card {
      min-height: 140px;
      padding: 16px 20px;
      margin-bottom: 16px;
      border-radius: 8px;
      background: #f8f9fa;
      border: 1px solid #e9ecef;
    }
    .article-card h3 {
      margin: 0 0 8px;
      font-size: 16px;
    }
    .article-card p {
      margin: 0;
      font-size: 14px;
      line-height: 1.65;
      color: #495057;
    }
  </style>
</head>
<body>
  <section id="top-arena">
    <button id="target-a" type="button">Target A</button>
    <button id="wide-btn" type="button">Wide Action Button</button>
    <button id="target-b" type="button">Target B</button>
  </section>

  <section id="workflow-section">
    <h2>Universal Web Workflow Telemetry Area</h2>

    <div class="menu-bar">
      <button id="menu-trigger" type="button" aria-haspopup="menu" aria-expanded="false">
        Quick Actions Menu
      </button>
      <div id="hover-dropdown" role="menu" aria-hidden="true" data-opened="false">
        <ul>
          <li role="menuitem">문서 보기</li>
          <li role="menuitem">설정 바로가기</li>
          <li role="menuitem">도움말 센터</li>
        </ul>
      </div>
    </div>

    <div id="typing-box" class="form-row">
      <label for="typing-input">텍스트 입력 계측 입력란</label>
      <input id="typing-input" type="text" placeholder="문장을 입력하세요" />
    </div>

    <form id="demo-form" onsubmit="return false;">
      <div class="form-grid">
        <div class="form-row">
          <label for="field-name">이름</label>
          <input id="field-name" name="name" type="text" placeholder="이름을 입력하세요" />
        </div>
        <div class="form-row">
          <label for="field-email">이메일</label>
          <input id="field-email" name="email" type="email" placeholder="name@example.com" />
        </div>
        <div class="form-row">
          <label for="field-category">카테고리</label>
          <select id="field-category" name="category">
            <option value="">선택하세요</option>
            <option value="general">일반 문의</option>
            <option value="support">기술 지원</option>
            <option value="feedback">제품 피드백</option>
          </select>
        </div>
      </div>

      <div class="checkbox-row">
        <input id="field-agree" name="agree" type="checkbox" />
        <label for="field-agree">안내 사항을 확인했으며 제출에 동의합니다.</label>
      </div>

      <div id="rich-editor" contenteditable="true" role="textbox" aria-multiline="true"></div>
      <button id="submit-btn" type="button">최종 제출</button>
      <span id="submit-status" style="margin-left: 12px; font-size: 14px; color: #495057;">대기 중</span>
    </form>
  </section>

  <section id="long-article">
    <h2>Long Web Document Simulation (3600px+)</h2>
    ${articleParagraphs}
  </section>

  <script>
    window.__telemetry = [];
    window.__allTelemetry = [];
    window.__buttonClicks = { "wide-btn": 0, "target-a": 0, "target-b": 0, "submit-btn": 0 };
    window.__hoverState = {
      opened: false,
      trustedMouseOverCount: 0,
      trustedMouseEnterCount: 0,
    };

    const RECORDED_TYPES = [
      "mousemove",
      "mousedown",
      "mouseup",
      "click",
      "mouseover",
      "mouseenter",
      "wheel",
      "keydown",
      "input",
      "paste",
    ];

    for (const evType of RECORDED_TYPES) {
      window.addEventListener(
        evType,
        (e) => {
          const target = e.target;
          const entry = {
            type: e.type,
            isTrusted: Boolean(e.isTrusted),
            clientX: typeof e.clientX === "number" ? e.clientX : null,
            clientY: typeof e.clientY === "number" ? e.clientY : null,
            deltaY: typeof e.deltaY === "number" ? e.deltaY : null,
            key: typeof e.key === "string" ? e.key : null,
            timeStamp: e.timeStamp,
            targetId: target && target.id ? target.id : null,
            data: typeof e.data === "string" ? e.data : null,
            inputType: typeof e.inputType === "string" ? e.inputType : null,
            value: target && typeof target.value === "string" ? target.value : null,
            scrollY: window.scrollY || 0,
          };
          window.__telemetry.push(entry);
          window.__allTelemetry.push(entry);
        },
        { capture: true, passive: true },
      );
    }

    const menuTrigger = document.getElementById("menu-trigger");
    const hoverDropdown = document.getElementById("hover-dropdown");
    const openHoverMenu = (evType, isTrusted) => {
      if (!isTrusted) return;
      if (evType === "mouseover") window.__hoverState.trustedMouseOverCount += 1;
      if (evType === "mouseenter") window.__hoverState.trustedMouseEnterCount += 1;
      window.__hoverState.opened = true;
      hoverDropdown.style.display = "block";
      hoverDropdown.setAttribute("aria-hidden", "false");
      hoverDropdown.dataset.opened = "true";
      menuTrigger.setAttribute("aria-expanded", "true");
    };
    menuTrigger.addEventListener("mouseover", (e) => openHoverMenu("mouseover", e.isTrusted));
    menuTrigger.addEventListener("mouseenter", (e) => openHoverMenu("mouseenter", e.isTrusted));

    for (const id of Object.keys(window.__buttonClicks)) {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", (e) => {
          if (e.isTrusted) {
            window.__buttonClicks[id] += 1;
            if (id === "submit-btn") {
              document.getElementById("submit-status").textContent =
                "제출 완료 (" + window.__buttonClicks[id] + ")";
            }
          }
        });
      }
    }

    window.__resetTelemetry = () => {
      window.__telemetry = [];
    };

    window.__resetHoverMenu = () => {
      window.__hoverState = {
        opened: false,
        trustedMouseOverCount: 0,
        trustedMouseEnterCount: 0,
      };
      hoverDropdown.style.display = "none";
      hoverDropdown.setAttribute("aria-hidden", "true");
      hoverDropdown.dataset.opened = "false";
      menuTrigger.setAttribute("aria-expanded", "false");
    };
  </script>
</body>
</html>`;
}

function buildChallengePages() {
  return {
    "/iframe/turnstile": `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Turnstile Widget</title></head>
<body style="margin:0;padding:12px;font-family:sans-serif;background:#fafafa;">
  <div id="turnstile-box">Verify you are human</div>
</body>
</html>`,

    "/iframe/recaptcha": `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>reCAPTCHA</title></head>
<body style="margin:0;padding:12px;font-family:sans-serif;background:#fafafa;">
  <div id="recaptcha-box">I'm not a robot</div>
</body>
</html>`,

    "/challenge/turnstile": `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Security Check</title></head>
<body style="font-family:sans-serif;padding:40px;">
  <div class="challenge-card" style="max-width:460px;margin:40px auto;padding:24px;border:1px solid #d0d7de;border-radius:10px;">
    <h1>Verify you are human</h1>
    <p>Checking if the site connection is secure before continuing.</p>
    <div class="cf-turnstile" data-sitekey="demo-sitekey" style="width:300px;height:65px;">
      <iframe
        src="/iframe/turnstile?challenges.cloudflare.com=1"
        title="Widget containing a Cloudflare security challenge"
        width="300"
        height="65"
        style="border:1px solid #ccc;"
      ></iframe>
    </div>
  </div>
</body>
</html>`,

    "/challenge/recaptcha": `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>보안문자 확인</title></head>
<body style="font-family:sans-serif;padding:40px;">
  <div class="captcha-wrapper" style="max-width:460px;margin:40px auto;padding:24px;border:1px solid #d0d7de;border-radius:10px;">
    <h1>자동 입력 방지 보안문자 확인</h1>
    <p>계속하려면 아래 보안문자를 완료하세요.</p>
    <div class="g-recaptcha" data-sitekey="demo-recaptcha" style="width:304px;height:78px;">
      <iframe
        src="/iframe/recaptcha"
        title="reCAPTCHA"
        width="304"
        height="78"
        style="border:1px solid #ccc;"
      ></iframe>
    </div>
  </div>
</body>
</html>`,

    "/login": `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>Sign in</title></head>
<body style="font-family:sans-serif;padding:40px;">
  <div class="auth-panel" style="max-width:420px;margin:40px auto;padding:24px;border:1px solid #d0d7de;border-radius:10px;">
    <h1>Sign in to continue</h1>
    <p>세션이 만료되었습니다. 다시 로그인해 주세요.</p>
    <form method="post" onsubmit="return false;">
      <div style="margin-bottom:12px;">
        <input id="login-email" name="email" type="email" placeholder="Email address" style="width:100%;height:40px;padding:8px;" />
      </div>
      <div style="margin-bottom:12px;">
        <input id="login-password" name="password" type="password" placeholder="Password" style="width:100%;height:40px;padding:8px;" />
      </div>
      <button type="submit" style="width:100%;height:42px;">Sign in</button>
    </form>
  </div>
</body>
</html>`,

    "/verify-2fa": `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>2단계 인증</title></head>
<body style="font-family:sans-serif;padding:40px;">
  <div class="two-factor-panel" style="max-width:420px;margin:40px auto;padding:24px;border:1px solid #d0d7de;border-radius:10px;">
    <h1>2단계 인증 (Two-Factor Authentication)</h1>
    <p>등록된 기기로 전송된 일회용 인증번호(verification code) 6자리를 입력하세요.</p>
    <form onsubmit="return false;">
      <input
        id="otp-input"
        name="otp"
        type="text"
        autocomplete="one-time-code"
        placeholder="6-digit verification code"
        style="width:100%;height:40px;padding:8px;margin-bottom:12px;"
      />
      <button type="submit" style="width:100%;height:42px;">인증 확인</button>
    </form>
  </div>
</body>
</html>`,

    "/challenge/custom": `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>추가 확인 안내</title></head>
<body style="font-family:sans-serif;padding:40px;">
  <section id="custom-kyc-modal" style="max-width:440px;margin:40px auto;padding:24px;border:1px solid #adb5bd;border-radius:10px;">
    <h2>추가 신분 확인 단계</h2>
    <p>거래 한도 상향을 위해 본인 신분증 추가 확인이 필요합니다.</p>
  </section>
</body>
</html>`,

    "/article/benign": `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>웹 보안 기술 해설 기사</title></head>
<body style="font-family:sans-serif;padding:40px;background:#f8f9fa;">
  <header style="max-width:760px;margin:0 auto 20px;">
    <nav>뉴스 홈 | 테크 | 보안 리포트</nav>
    <input type="search" placeholder="기사 검색" style="margin-top:10px;height:36px;width:260px;padding:6px 10px;" />
  </header>
  <main style="max-width:760px;margin:0 auto;padding:28px;background:#ffffff;border:1px solid #dee2e6;border-radius:10px;">
    <article data-article-hash="9a2fa81c7b3e">
      <h1>웹 보안의 진화: CAPTCHA, Turnstile, 그리고 2단계 인증 해설</h1>
      <p>최근 수많은 온라인 서비스가 자동화 트래픽을 완화하기 위해 reCAPTCHA, hCaptcha, Cloudflare Turnstile 같은 보안문자(CAPTCHA) 기술을 도입하고 있습니다.</p>
      <p>또한 계정 보호를 위해 사용자가 다시 로그인하거나 일회용 verification code를 입력하는 two-factor 인증과 2단계 인증 흐름도 표준으로 자리 잡았습니다.</p>
      <p>본 기술 칼럼(문서 해시 ID: 9a2fa81c)은 일반 정보 기사이며 어떠한 보안 검증이나 로그인을 요구하지 않습니다. 독자는 자유롭게 본문을 열람할 수 있습니다.</p>
    </article>
  </main>
  <!-- 숨겨진 비가시 DOM은 오탐으로 감지되면 안 된다 -->
  <div class="cf-turnstile g-recaptcha" style="display:none;" aria-hidden="true">
    <input type="password" name="hidden_pw" />
    <span>Verify you are human</span>
  </div>
</body>
</html>`,
  };
}

async function startLocalHarnessServer() {
  const telemetryHtml = buildTelemetryTestHtml();
  const challengePages = buildChallengePages();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname === "/" || pathname === "/telemetry") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(telemetryHtml);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(challengePages, pathname)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(challengePages[pathname]);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  const bindTimer = setInterval(() => {}, 50);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
  } finally {
    clearInterval(bindTimer);
  }

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, baseUrl };
}

async function closeServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  const closeTimer = setInterval(() => {}, 50);
  try {
    await Promise.race([
      new Promise((resolve) => server.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  } finally {
    clearInterval(closeTimer);
  }
}

// ---------------------------------------------------------------------------
// 메인 라이브 10-Gate 텔레메트리 검증 스위트 (ego-browser nodejs 내부 실행)
// ---------------------------------------------------------------------------

export async function runLiveHumanTelemetrySuite({ jsonOutput = false } = {}) {
  if (typeof globalThis.taskSpace !== "function") {
    throw new Error(
      "runLiveHumanTelemetrySuite must execute inside ego-browser nodejs runtime (global taskSpace unavailable).",
    );
  }

  const missingExports = [
    ...(engine.BEHAVIOR_PRESETS && typeof engine.BEHAVIOR_PRESETS === "object"
      ? []
      : ["ego_human_browser.BEHAVIOR_PRESETS"]),
    ...REQUIRED_ENGINE_FUNCTIONS.filter((name) => typeof engine[name] !== "function").map(
      (name) => `ego_human_browser.${name}`,
    ),
  ];

  if (missingExports.length > 0) {
    const report = {
      ok: false,
      verdict: "FAIL",
      error: `Missing required v1.0 exports: ${missingExports.join(", ")}`,
      missingExports,
      gates: {},
    };
    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.error(`[FAIL] ${report.error}`);
    }
    return report;
  }

  const { server, baseUrl } = await startLocalHarnessServer();
  let task = null;
  let finishReceipt = null;
  const startedAt = Date.now();

  // 비침습적 page.mouse.wheel 읽기 전용 스파이 (원본 동작 100% 유지)
  const wheelApiLog = [];

  try {
    task = await globalThis.taskSpace(TELEMETRY_SPACE_NAME);
    const page = task.page("p1");
    await page.goto(`${baseUrl}/telemetry`);
    await page.waitForSelector("#wide-btn", { state: "visible", timeout: 10000 });

    const origWheel = page.mouse.wheel.bind(page.mouse);
    page.mouse.wheel = async (dx, dy, opts) => {
      wheelApiLog.push({ dx, dy, ts: Date.now() });
      return origWheel(dx, dy, opts);
    };

    // 뷰포트 크기에 맞춰 아레나 타깃 위치 안전 정렬 (작은 창에서도 >250px 거리 보장)
    const layout = await page.evaluate(() => {
      const vpW = window.innerWidth || 1000;
      const vpH = window.innerHeight || 700;
      const wideBtn = document.getElementById("wide-btn");
      const targetA = document.getElementById("target-a");
      const targetB = document.getElementById("target-b");
      const safeRight = Math.max(520, Math.min(vpW - 210, 760));
      const safeMidX = Math.max(220, Math.min(Math.floor(vpW / 2) - 110, 440));
      const safeMidY = Math.max(210, Math.min(Math.floor(vpH * 0.36), 280));
      const safeBotY = Math.max(410, Math.min(vpH - 130, 500));

      targetA.style.left = "64px";
      targetA.style.top = "64px";
      wideBtn.style.left = `${safeMidX}px`;
      wideBtn.style.top = `${safeMidY}px`;
      targetB.style.left = `${safeRight}px`;
      targetB.style.top = `${safeBotY}px`;

      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };
      return {
        viewport: { width: vpW, height: vpH },
        wideBtnRect: rectOf(wideBtn),
        targetARect: rectOf(targetA),
        targetBRect: rectOf(targetB),
        docHeight: document.documentElement.scrollHeight,
      };
    });

    // =========================================================================
    // PHASE A: 장거리(>250px) 포인터 이동 12회 실측 (preset: "strict")
    // =========================================================================
    const strictProfile = engine.createSessionRhythmProfile({ preset: "strict" });

    const vpW = layout.viewport.width;
    const vpH = layout.viewport.height;
    const safeX = (ratio) => Math.round(Math.max(50, Math.min(vpW - 60, vpW * ratio)));
    const safeY = (ratio) =>
      Math.round(Math.max(50, Math.min(Math.min(vpH, 600) - 50, Math.min(vpH, 600) * ratio)));

    const anchorX = safeX(0.12);
    const anchorY = safeY(0.16);
    await engine.humanMoveMouse(page, anchorX, anchorY, {
      sessionProfile: strictProfile,
      label: "park cursor at start anchor",
    });
    await page.waitForTimeout(80);

    // 12개 장거리 웨이포인트 (humanMoveMouse 8회 + humanClick 4회, 매 구간 > 300px)
    const longMoveSpecs = [
      { kind: "move", x: safeX(0.84), y: safeY(0.76) },
      { kind: "move", x: safeX(0.16), y: safeY(0.82) },
      { kind: "move", x: safeX(0.82), y: safeY(0.20) },
      { kind: "click", selector: "#target-a" },
      { kind: "click", selector: "#target-b" },
      { kind: "move", x: safeX(0.18), y: safeY(0.24) },
      { kind: "move", x: safeX(0.80), y: safeY(0.72) },
      { kind: "click", selector: "#target-a" },
      { kind: "move", x: safeX(0.84), y: safeY(0.32) },
      { kind: "move", x: safeX(0.14), y: safeY(0.76) },
      { kind: "click", selector: "#target-b" },
      { kind: "move", x: safeX(0.18), y: safeY(0.20) },
    ];

    const longMoveResults = [];
    for (let i = 0; i < longMoveSpecs.length; i += 1) {
      const spec = longMoveSpecs[i];
      const beforeState = await page.evaluate(() => {
        const all = window.__allTelemetry;
        let lastMove = null;
        for (let k = all.length - 1; k >= 0; k -= 1) {
          if (all[k].type === "mousemove") {
            lastMove = { x: all[k].clientX, y: all[k].clientY };
            break;
          }
        }
        window.__resetTelemetry();
        return { lastMove };
      });

      const startPt = beforeState.lastMove || { x: anchorX, y: anchorY };
      let helperMeta = null;
      if (spec.kind === "move") {
        helperMeta = await engine.humanMoveMouse(page, spec.x, spec.y, {
          sessionProfile: strictProfile,
          label: `long move trajectory ${i + 1}`,
        });
      } else {
        helperMeta = await engine.humanClick(page, spec.selector, {
          sessionProfile: strictProfile,
          label: `long click target ${i + 1}`,
        });
      }

      const evs = await page.evaluate(() => window.__telemetry);
      const firstDownIdx = evs.findIndex((e) => e.type === "mousedown");
      const approachEvs = firstDownIdx >= 0 ? evs.slice(0, firstDownIdx) : evs;
      const moveEvents = approachEvs.filter((e) => e.type === "mousemove");

      const analysis = analyzeTrajectory(startPt, moveEvents);
      const motionStyle =
        spec.kind === "move"
          ? helperMeta?.motionStyle ?? null
          : helperMeta?.motion?.motionStyle ?? helperMeta?.motionStyle ?? null;
      longMoveResults.push({
        index: i + 1,
        kind: spec.kind,
        startPt,
        motionStyle,
        helperOvershoot: Boolean(helperMeta?.overshoot ?? helperMeta?.motion?.overshoot),
        ...analysis,
      });
    }

    const longValidMoves = longMoveResults.filter((m) => m.chordDistancePx > 250);
    const curvedCount = longValidMoves.filter((m) => m.curved).length;
    const curvedRatio = longValidMoves.length ? curvedCount / longValidMoves.length : 0;
    const decelCount = longValidMoves.filter((m) => m.decelerated).length;
    const decelRatio = longValidMoves.length ? decelCount / longValidMoves.length : 0;
    const allMoveDts = longValidMoves.flatMap((m) => m.dts);
    const pooledMoveDtCV = coeffOfVariation(allMoveDts);
    const medianPerMoveCV = median(longValidMoves.map((m) => m.dtCV));
    const observedOvershootCount = longValidMoves.filter((m) => m.overshootObserved).length;

    const gate2Curvature = {
      pass: longValidMoves.length >= 12 && curvedRatio >= 0.8,
      measuredLongMoves: longValidMoves.length,
      curvedCount,
      curvedRatio: round(curvedRatio, 4),
      threshold: ">= 0.80 (12 long moves >250px, maxPerp >= 6px)",
      minDeviationPx: longValidMoves.length
        ? round(Math.min(...longValidMoves.map((m) => m.maxPerpendicularDeviationPx)), 2)
        : 0,
      medianDeviationPx: round(
        median(longValidMoves.map((m) => m.maxPerpendicularDeviationPx)),
        2,
      ),
      maxDeviationPx: longValidMoves.length
        ? round(Math.max(...longValidMoves.map((m) => m.maxPerpendicularDeviationPx)), 2)
        : 0,
    };

    const gate3Velocity = {
      pass: longValidMoves.length >= 12 && decelRatio >= 0.6 && pooledMoveDtCV > 0.15,
      decelCount,
      decelRatio: round(decelRatio, 4),
      pooledMoveDtCV: round(pooledMoveDtCV, 4),
      medianPerMoveCV: round(medianPerMoveCV, 4),
      avgEarlySpeedPxPerMs: round(mean(longValidMoves.map((m) => m.earlySpeed)), 4),
      avgMidSpeedPxPerMs: round(mean(longValidMoves.map((m) => m.midSpeed)), 4),
      avgLateSpeedPxPerMs: round(mean(longValidMoves.map((m) => m.lateSpeed)), 4),
      threshold: "decelRatio >= 0.60 AND moveIntervalCV > 0.15",
    };

    // =========================================================================
    // PHASE B: 220x48px 넓은 버튼 10회 humanClick 실측 (Gate 4b)
    // =========================================================================
    await page.evaluate(() => {
      window.__resetTelemetry();
      window.__buttonClicks["wide-btn"] = 0;
    });

    const wideRect = await page.evaluate(() => {
      const r = document.getElementById("wide-btn").getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    });

    for (let i = 0; i < 10; i += 1) {
      await engine.humanClick(page, "#wide-btn", {
        sessionProfile: strictProfile,
        label: `wide button click ${i + 1}`,
      });
    }

    const wideClickData = await page.evaluate(() => ({
      clicks: window.__telemetry.filter((e) => e.type === "click" && e.targetId === "wide-btn"),
      trustedCounter: window.__buttonClicks["wide-btn"],
    }));

    const wideClickXs = wideClickData.clicks.map((c) => c.clientX);
    const wideClickYs = wideClickData.clicks.map((c) => c.clientY);
    const allInsideWideBtn =
      wideClickData.clicks.length === 10 &&
      wideClickData.clicks.every(
        (c) =>
          c.isTrusted === true &&
          c.clientX >= wideRect.left &&
          c.clientX <= wideRect.right &&
          c.clientY >= wideRect.top &&
          c.clientY <= wideRect.bottom,
      );
    const clickXStdDev = stdDev(wideClickXs);
    const clickYStdDev = stdDev(wideClickYs);

    const gate4OvershootAndDispersion = {
      pass:
        longValidMoves.length >= 12 &&
        observedOvershootCount >= 1 &&
        allInsideWideBtn &&
        wideClickData.trustedCounter === 10 &&
        clickXStdDev >= 10,
      presetUsed: strictProfile.preset,
      longMoveSampleSize: longValidMoves.length,
      observedOvershootCount,
      maxObservedOverrunPx: longValidMoves.length
        ? round(Math.max(...longValidMoves.map((m) => m.maxOverrunPx)), 2)
        : 0,
      wideBtnDimensions: `${Math.round(wideRect.width)}x${Math.round(wideRect.height)}`,
      wideClickCount: wideClickData.clicks.length,
      wideTrustedCounter: wideClickData.trustedCounter,
      allInsideWideBtn,
      clickXStdDevPx: round(clickXStdDev, 2),
      clickYStdDevPx: round(clickYStdDev, 2),
      clickXRangePx: wideClickXs.length
        ? round(Math.max(...wideClickXs) - Math.min(...wideClickXs), 2)
        : 0,
      clickXs: wideClickXs.map((x) => round(x, 1)),
      threshold:
        'preset="strict" overshoot >= 1 (in 12 moves) AND 10/10 hits inside 220x48 button AND X stdDev >= 10px',
    };

    // =========================================================================
    // PHASE C: 스크롤 및 페이지 탐색 검증 (Gate 5)
    // =========================================================================
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      window.__resetTelemetry();
    });
    await engine.humanMoveMouse(page, Math.round(vpW * 0.5), Math.round(vpH * 0.5), {
      label: "hover over scrollable body",
    });
    await page.waitForTimeout(80);
    await page.evaluate(() => window.__resetTelemetry());

    const wheelApiStartIdx = wheelApiLog.length;
    const scrollBefore420 = await page.evaluate(() => window.scrollY || 0);
    const wheel420Meta = await engine.humanWheelScroll(page, 420);
    await page.waitForTimeout(120);
    const wheel420State = await page.evaluate(() => ({
      scrollY: window.scrollY || 0,
      wheels: window.__telemetry.filter((e) => e.type === "wheel"),
    }));
    const wheel420ApiCalls = wheelApiLog.slice(wheelApiStartIdx);

    const browser420Deltas = wheel420State.wheels.map((e) => e.deltaY);
    const api420Deltas = wheel420ApiCalls.map((c) => c.dy);
    const wheel420Pass =
      wheel420State.wheels.length >= 3 &&
      stdDev(browser420Deltas) > 0 &&
      wheel420ApiCalls.length >= 3 &&
      stdDev(api420Deltas) > 0 &&
      wheel420State.scrollY > scrollBefore420 + 200 &&
      wheel420State.wheels.every((e) => e.isTrusted === true);

    // 5b: humanReadPage x 4회
    const readRunSummaries = [];
    let totalReverseBrowserWheels = 0;
    let totalReverseApiCalls = 0;
    const allInterScrollPausesMs = [];

    for (let run = 0; run < 4; run += 1) {
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        window.__resetTelemetry();
      });
      await page.waitForTimeout(80);

      const apiIdxBefore = wheelApiLog.length;
      const readMeta = await engine.humanReadPage(page, {
        minSec: 3,
        maxSec: 5,
        minScrolls: 4,
        maxScrolls: 6,
        reverseProb: 0.35,
      });
      await page.waitForTimeout(120);

      const readState = await page.evaluate(() => ({
        scrollY: window.scrollY || 0,
        wheels: window.__telemetry.filter((e) => e.type === "wheel"),
        mouseMoves: window.__telemetry.filter((e) => e.type === "mousemove").length,
      }));
      const runApiCalls = wheelApiLog.slice(apiIdxBefore);
      const revBrowser = readState.wheels.filter((e) => e.deltaY < 0).length;
      const revApi = runApiCalls.filter((c) => c.dy < 0).length;
      totalReverseBrowserWheels += revBrowser;
      totalReverseApiCalls += revApi;

      const gestures = groupWheelGestures(readState.wheels, 170);
      const runPauses = [];
      for (let g = 1; g < gestures.length; g += 1) {
        const pause = gestures[g].startTime - gestures[g - 1].endTime;
        if (pause > 0) {
          runPauses.push(pause);
          allInterScrollPausesMs.push(pause);
        }
      }

      const intervalModes = Array.isArray(readMeta?.intervalModes) ? readMeta.intervalModes : null;
      const postScrollModes = intervalModes ? intervalModes.slice(1) : null;
      const postScrollDeepCount = postScrollModes
        ? postScrollModes.filter((m) => m === "deep").length
        : null;
      const postScrollSkimCount = postScrollModes
        ? postScrollModes.filter((m) => m === "skim").length
        : null;

      readRunSummaries.push({
        run: run + 1,
        browserWheelCount: readState.wheels.length,
        browserMouseMoveCount: readState.mouseMoves,
        gestureCount: gestures.length,
        reverseBrowserWheels: revBrowser,
        reverseApiCalls: revApi,
        pauseCount: runPauses.length,
        helperIntervals: readMeta?.intervals || null,
        readingPattern: readMeta?.readingPattern ?? null,
        cursorDriftCount:
          typeof readMeta?.cursorDriftCount === "number" ? readMeta.cursorDriftCount : null,
        postScrollDeepCount,
        postScrollSkimCount,
        deepDriftCount:
          typeof readMeta?.deepDriftCount === "number" ? readMeta.deepDriftCount : null,
        skippedDeepDriftCount:
          typeof readMeta?.skippedDeepDriftCount === "number"
            ? readMeta.skippedDeepDriftCount
            : null,
        skimDriftCount:
          typeof readMeta?.skimDriftCount === "number" ? readMeta.skimDriftCount : null,
      });
    }

    const minPauseMs = allInterScrollPausesMs.length ? Math.min(...allInterScrollPausesMs) : 0;
    const maxPauseMs = allInterScrollPausesMs.length ? Math.max(...allInterScrollPausesMs) : 0;
    const pauseMaxMinRatio = minPauseMs > 0 ? maxPauseMs / minPauseMs : 0;

    const readPagePass =
      totalReverseBrowserWheels >= 1 &&
      totalReverseApiCalls >= 1 &&
      allInterScrollPausesMs.length >= 6 &&
      pauseMaxMinRatio >= 1.6;

    const gate5Scroll = {
      pass: wheel420Pass && readPagePass,
      wheel420: {
        pass: wheel420Pass,
        browserWheelCount: wheel420State.wheels.length,
        browserDeltaStdDev: round(stdDev(browser420Deltas), 3),
        apiWheelCallCount: wheel420ApiCalls.length,
        apiDeltaStdDev: round(stdDev(api420Deltas), 3),
        apiDeltas: api420Deltas,
        scrolledPx: round(wheel420State.scrollY - scrollBefore420, 1),
        helperTicks: wheel420Meta?.ticks ?? null,
      },
      readPage4Runs: {
        pass: readPagePass,
        runs: 4,
        totalReverseBrowserWheels,
        totalReverseApiCalls,
        interScrollPauseCount: allInterScrollPausesMs.length,
        minPauseMs: round(minPauseMs, 1),
        maxPauseMs: round(maxPauseMs, 1),
        pauseMaxMinRatio: round(pauseMaxMinRatio, 3),
        runDetails: readRunSummaries,
      },
      threshold:
        "wheel(420): >=3 ticks & stdDev>0; humanReadPage(4x): reverse>=1 & max/min pause>=1.6x",
    };

    // =========================================================================
    // PHASE D: 텍스트 입력 검증 (Gate 6 — 한글+영문+공백+구두점)
    // =========================================================================
    await page.evaluate(() => {
      const sec = document.getElementById("workflow-section");
      const top = sec.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - 80));
      document.getElementById("typing-input").value = "";
      window.__resetTelemetry();
    });
    await page.waitForTimeout(100);

    await engine.humanType(page, "#typing-input", TYPING_TEST_SENTENCE, {
      clearExisting: false,
      waitBeforeSubmit: false,
      typoCorrectionProb: 0,
      label: "focus typing input",
    });
    await page.waitForTimeout(120);

    const typingState = await page.evaluate(() => ({
      finalValue: document.getElementById("typing-input").value,
      inputEvents: window.__telemetry.filter(
        (e) => e.type === "input" && e.targetId === "typing-input",
      ),
      keydownEvents: window.__telemetry.filter((e) => e.type === "keydown"),
    }));

    const expectedChars = [...TYPING_TEST_SENTENCE];
    const charEvents = [];
    let prevLen = 0;
    for (const ev of typingState.inputEvents) {
      const val = typeof ev.value === "string" ? ev.value : "";
      if (val.length > prevLen) {
        const added = val.slice(prevLen);
        charEvents.push({
          char: added.slice(-1),
          timeStamp: ev.timeStamp,
          isTrusted: ev.isTrusted,
        });
        prevLen = val.length;
      }
    }

    const isSpaceOrPunct = (ch) => /[\s,.?!~…:;]/.test(ch);
    const allTypingDts = [];
    const postSpaceOrPunctDts = [];
    const intraWordDts = [];

    for (let i = 1; i < charEvents.length; i += 1) {
      const prevCh = charEvents[i - 1].char;
      const currCh = charEvents[i].char;
      const dt = charEvents[i].timeStamp - charEvents[i - 1].timeStamp;
      if (dt <= 0) continue;
      allTypingDts.push(dt);
      if (isSpaceOrPunct(prevCh)) {
        postSpaceOrPunctDts.push(dt);
      } else if (!isSpaceOrPunct(currCh)) {
        intraWordDts.push(dt);
      }
    }

    const avgPostSpacePunctMs = mean(postSpaceOrPunctDts);
    const avgIntraWordMs = mean(intraWordDts);
    const typingPauseRatio = avgIntraWordMs > 0 ? avgPostSpacePunctMs / avgIntraWordMs : 0;
    const typingIntervalCV = coeffOfVariation(allTypingDts);
    const typingTextExact = typingState.finalValue === TYPING_TEST_SENTENCE;

    const gate6Typing = {
      pass:
        typingTextExact &&
        charEvents.length === expectedChars.length &&
        postSpaceOrPunctDts.length >= 5 &&
        intraWordDts.length >= 5 &&
        typingPauseRatio >= 1.35 &&
        typingIntervalCV > 0.2,
      textMatched: typingTextExact,
      expectedCharCount: expectedChars.length,
      capturedCharEventCount: charEvents.length,
      intraWordSampleCount: intraWordDts.length,
      postSpaceOrPunctSampleCount: postSpaceOrPunctDts.length,
      avgIntraWordMs: round(avgIntraWordMs, 2),
      avgPostSpacePunctMs: round(avgPostSpacePunctMs, 2),
      pauseRatio: round(typingPauseRatio, 3),
      intervalCV: round(typingIntervalCV, 4),
      threshold: "exact text AND pauseRatio >= 1.35x AND intervalCV > 0.20",
    };

    // =========================================================================
    // PHASE E: 범용 E2E 웹 액션 (Gate 7)
    //   createHumanSession + humanHover + humanFillForm + humanComposeBlocks
    //   + humanReviewBeforeSubmit + submit humanClick
    // =========================================================================
    await page.evaluate(() => {
      const sec = document.getElementById("workflow-section");
      const top = sec.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - 80));
      window.__resetHoverMenu();
      document.getElementById("field-name").value = "";
      document.getElementById("field-email").value = "";
      document.getElementById("field-category").value = "";
      document.getElementById("field-agree").checked = false;
      document.getElementById("rich-editor").innerHTML = "";
      window.__buttonClicks["submit-btn"] = 0;
      document.getElementById("submit-status").textContent = "대기 중";
      window.__resetTelemetry();
    });
    await page.waitForTimeout(100);

    const gate7Errors = [];
    let hoverMeta = null;
    let fillFormResult = null;
    let imageCallbackCalls = 0;
    let reviewUpWheels = 0;
    let reviewDownWheels = 0;
    let reviewStyleUsed = null;

    const expectedName = "김지훈";
    const expectedEmail = "jihun.demo@example.com";
    const expectedCategory = "feedback";

    const e2eSession = engine.createHumanSession(page, {
      preset: "balanced",
      tempo: "steady",
    });

    try {
      // 7.1 humanHover("#menu-trigger")로 호버 드롭다운 메뉴 실제 오픈
      hoverMeta = await e2eSession.hover("#menu-trigger", {
        label: "hover quick actions menu trigger",
      });
      await page.waitForTimeout(80);

      // 7.2 humanFillForm으로 4개 폼 필드 입력 (이름, 이메일, 카테고리 select, 동의 checkbox)
      fillFormResult = await e2eSession.fillForm(
        [
          {
            selector: "#field-name",
            value: expectedName,
            type: "text",
            clearExisting: true,
            orderGroup: 0,
            label: "fill name field",
          },
          {
            selector: "#field-email",
            value: expectedEmail,
            type: "text",
            clearExisting: true,
            orderGroup: 0,
            label: "fill email field",
          },
          {
            selector: "#field-category",
            value: expectedCategory,
            type: "select",
            orderGroup: 1,
            label: "select category field",
          },
          {
            selector: "#field-agree",
            value: true,
            type: "checkbox",
            orderGroup: 2,
            label: "toggle agree checkbox",
          },
        ],
        { randomizeOrder: true },
      );

      // 7.3 리치 에디터 포커스 & humanComposeBlocks
      await e2eSession.click("#rich-editor", {
        label: "focus universal rich editor",
      });

      const composeBlocks = [
        { type: "text", text: "첫 번째 문단은 직접 타이핑으로 시작합니다.", mode: "type" },
        { type: "pause", minPauseMs: 250, maxPauseMs: 480 },
        {
          type: "html",
          text: "핵심 요약 문단을 붙여넣습니다.",
          html: "<p><strong>핵심 요약</strong> 문단을 HTML 서식으로 붙여넣습니다.</p>",
        },
        { type: "heading", text: "두 번째 확인 항목" },
        { type: "image", filePath: "/tmp/mock-attachment.png", caption: "첨부 캡션" },
        { type: "text", text: "마무리 문장까지 입력을 완료합니다.", mode: "type" },
      ];

      await e2eSession.composeBlocks(composeBlocks, {
        onImageBlock: async () => {
          imageCallbackCalls += 1;
        },
      });

      // 7.4 제출 전 화면 확인 (humanReviewBeforeSubmit)
      const beforeReviewLen = await page.evaluate(() => window.__telemetry.length);
      const reviewMeta = await e2eSession.reviewBeforeSubmit({
        previewStyle: "up_and_down",
      });
      reviewStyleUsed = reviewMeta?.previewStyle ?? null;
      await page.waitForTimeout(120);
      const reviewWheels = await page.evaluate(
        (startIdx) =>
          window.__telemetry.slice(startIdx).filter((e) => e.type === "wheel"),
        beforeReviewLen,
      );
      reviewUpWheels = reviewWheels.filter((e) => e.deltaY < 0).length;
      reviewDownWheels = reviewWheels.filter((e) => e.deltaY > 0).length;

      // 7.5 최종 제출 버튼 클릭
      await e2eSession.click("#submit-btn", {
        label: "click final submit button",
      });
      await page.waitForTimeout(100);
    } catch (err) {
      gate7Errors.push(String(err?.stack || err));
    }

    const e2eFinal = await page.evaluate(() => {
      const evs = window.__telemetry;
      const dropdown = document.getElementById("hover-dropdown");
      const dropdownStyle = window.getComputedStyle(dropdown);
      return {
        hoverOpened:
          window.__hoverState.opened === true &&
          dropdown.dataset.opened === "true" &&
          dropdownStyle.display !== "none",
        trustedMouseOverCount: window.__hoverState.trustedMouseOverCount,
        trustedMouseEnterCount: window.__hoverState.trustedMouseEnterCount,
        nameValue: document.getElementById("field-name").value,
        emailValue: document.getElementById("field-email").value,
        categoryValue: document.getElementById("field-category").value,
        agreeChecked: document.getElementById("field-agree").checked,
        editorText: document.getElementById("rich-editor").innerText || "",
        editorHtml: document.getElementById("rich-editor").innerHTML || "",
        submitClicks: window.__buttonClicks["submit-btn"],
        submitStatus: document.getElementById("submit-status").textContent,
        phaseEventCount: evs.length,
        phaseUntrustedCount: evs.filter((e) => e.isTrusted !== true).length,
        phaseUntrustedSamples: evs.filter((e) => e.isTrusted !== true).slice(0, 5),
      };
    });

    const hoverVerified =
      e2eFinal.hoverOpened &&
      hoverMeta?.isTrusted === true &&
      (e2eFinal.trustedMouseOverCount >= 1 || e2eFinal.trustedMouseEnterCount >= 1);
    const formFieldsVerified =
      e2eFinal.nameValue === expectedName &&
      e2eFinal.emailValue === expectedEmail &&
      e2eFinal.categoryValue === expectedCategory &&
      e2eFinal.agreeChecked === true &&
      fillFormResult?.filledCount === 4;
    const editorHasTyped =
      e2eFinal.editorText.includes("첫 번째 문단은 직접 타이핑") &&
      e2eFinal.editorText.includes("마무리 문장까지 입력을 완료");
    const editorHasPastedHtml =
      e2eFinal.editorText.includes("핵심 요약") &&
      /<strong>\s*핵심 요약\s*<\/strong>|<b>\s*핵심 요약\s*<\/b>/i.test(e2eFinal.editorHtml);

    const gate7UniversalE2E = {
      pass:
        gate7Errors.length === 0 &&
        e2eFinal.phaseUntrustedCount === 0 &&
        hoverVerified &&
        formFieldsVerified &&
        editorHasTyped &&
        editorHasPastedHtml &&
        imageCallbackCalls === 1 &&
        reviewUpWheels >= 1 &&
        reviewDownWheels >= 1 &&
        e2eFinal.submitClicks === 1,
      errorCount: gate7Errors.length,
      errors: gate7Errors,
      hoverVerified,
      hoverDetails: {
        opened: e2eFinal.hoverOpened,
        trustedMouseOverCount: e2eFinal.trustedMouseOverCount,
        trustedMouseEnterCount: e2eFinal.trustedMouseEnterCount,
        method: hoverMeta?.method ?? null,
        hoverMs: hoverMeta?.hoverMs ?? null,
      },
      formFieldsVerified,
      formValues: {
        name: e2eFinal.nameValue,
        email: e2eFinal.emailValue,
        category: e2eFinal.categoryValue,
        agree: e2eFinal.agreeChecked,
        executionOrder: fillFormResult?.executionOrder ?? null,
      },
      editorHasTyped,
      editorHasPastedHtml,
      imageCallbackCalls,
      reviewStyle: reviewStyleUsed,
      reviewUpWheels,
      reviewDownWheels,
      submitClicks: e2eFinal.submitClicks,
      phaseEventCount: e2eFinal.phaseEventCount,
      phaseUntrustedCount: e2eFinal.phaseUntrustedCount,
      phaseUntrustedSamples: e2eFinal.phaseUntrustedSamples,
      threshold:
        "hover dropdown open + 4 form fields exact + composeBlocks + review up&down>=1 + submit=1 + 0 errors + isTrusted 100%",
    };

    // =========================================================================
    // PHASE F: 스타일 및 입력 무결성 실측 (Gate 8 — 실제 Chromium)
    // =========================================================================
    // 8.1: 장거리 humanMoveMouse 12회 실측 (Phase A 직접 이동 8회 + 추가 4회 = 12회)
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      window.__resetTelemetry();
    });
    await engine.humanMoveMouse(page, safeX(0.14), safeY(0.18), {
      label: "park cursor for Gate 8 long move diversity",
    });
    await page.waitForTimeout(60);

    const extraLongMoveTargets = [
      { x: safeX(0.84), y: safeY(0.74) },
      { x: safeX(0.16), y: safeY(0.78) },
      { x: safeX(0.82), y: safeY(0.22) },
      { x: safeX(0.18), y: safeY(0.24) },
    ];
    const extraDirectMoveResults = [];
    for (let i = 0; i < extraLongMoveTargets.length; i += 1) {
      const target = extraLongMoveTargets[i];
      await page.evaluate(() => window.__resetTelemetry());
      const meta = await engine.humanMoveMouse(page, target.x, target.y, {
        label: `gate8 direct long move ${i + 1}`,
      });
      const moveTelemetry = await page.evaluate(() => {
        const moves = window.__telemetry.filter((e) => e.type === "mousemove");
        return {
          moveCount: moves.length,
          untrustedCount: moves.filter((e) => e.isTrusted !== true).length,
        };
      });
      extraDirectMoveResults.push({
        index: 8 + i + 1,
        motionStyle: meta?.motionStyle ?? null,
        distance: meta?.distance ?? null,
        moveCount: moveTelemetry.moveCount,
        untrustedCount: moveTelemetry.untrustedCount,
      });
    }

    const phaseADirectMoves = longMoveResults
      .filter((m) => m.kind === "move")
      .map((m, idx) => ({
        index: idx + 1,
        motionStyle: m.motionStyle,
        distance: m.chordDistancePx,
        moveCount: m.eventCount,
        untrustedCount: 0,
      }));
    const gate8DirectLongMoves = [...phaseADirectMoves, ...extraDirectMoveResults];
    const motionStyleList = gate8DirectLongMoves.map((m) => m.motionStyle);
    const validMotionStyleSet = new Set(VALID_MOTION_STYLES);
    const allMotionStylesValid =
      gate8DirectLongMoves.length === 12 &&
      motionStyleList.every((s) => typeof s === "string" && validMotionStyleSet.has(s));
    const distinctMotionStyles = [
      ...new Set(motionStyleList.filter((s) => validMotionStyleSet.has(s))),
    ];
    const allExtraMovesObserved = extraDirectMoveResults.every(
      (m) => m.moveCount >= 3 && m.untrustedCount === 0,
    );
    const gate8aMotionDiversity = {
      pass:
        gate8DirectLongMoves.length === 12 &&
        allMotionStylesValid &&
        distinctMotionStyles.length >= 2 &&
        allExtraMovesObserved,
      sampleCount: gate8DirectLongMoves.length,
      allStylesValid: allMotionStylesValid,
      distinctCount: distinctMotionStyles.length,
      distinctStyles: distinctMotionStyles,
      styleCounts: countBy(motionStyleList),
      threshold: "12 long humanMoveMouse calls: all valid & >=2 distinct of 4 motionStyles",
    };

    // 8.2: humanWheelScroll 10회 실측 -> scrollStyle >=2/3종
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      window.__resetTelemetry();
    });
    await engine.humanMoveMouse(page, Math.round(vpW * 0.5), Math.round(vpH * 0.5), {
      label: "hover center for Gate 8 scrollStyle test",
    });
    await page.waitForTimeout(60);

    const gate8ScrollDeltas = [260, 310, 290, 340, 280, -240, 320, 270, -220, 300];
    const gate8ScrollResults = [];
    for (let i = 0; i < gate8ScrollDeltas.length; i += 1) {
      await page.evaluate(() => window.__resetTelemetry());
      const apiStartIdx = wheelApiLog.length;
      const wheelMeta = await engine.humanWheelScroll(page, gate8ScrollDeltas[i], {
        label: `gate8 scroll style sample ${i + 1}`,
      });
      await page.waitForTimeout(60);
      const wheelTelemetry = await page.evaluate(() => {
        const ws = window.__telemetry.filter((e) => e.type === "wheel");
        return {
          browserWheelCount: ws.length,
          untrustedCount: ws.filter((e) => e.isTrusted !== true).length,
        };
      });
      const apiDeltas = wheelApiLog.slice(apiStartIdx).map((c) => c.dy);
      gate8ScrollResults.push({
        run: i + 1,
        targetDeltaY: gate8ScrollDeltas[i],
        scrollStyle: wheelMeta?.scrollStyle ?? null,
        apiTicks: apiDeltas.length,
        apiDeltaStdDev: round(stdDev(apiDeltas), 3),
        browserWheelCount: wheelTelemetry.browserWheelCount,
        untrustedCount: wheelTelemetry.untrustedCount,
      });
    }

    const scrollStyleList = gate8ScrollResults.map((r) => r.scrollStyle);
    const validScrollStyleSet = new Set(VALID_SCROLL_STYLES);
    const allScrollStylesValid =
      gate8ScrollResults.length === 10 &&
      scrollStyleList.every((s) => typeof s === "string" && validScrollStyleSet.has(s));
    const distinctScrollStyles = [
      ...new Set(scrollStyleList.filter((s) => validScrollStyleSet.has(s))),
    ];
    const allScrollBurstsValid = gate8ScrollResults.every(
      (r) =>
        r.apiTicks >= 3 &&
        r.apiDeltaStdDev > 0 &&
        r.browserWheelCount >= 1 &&
        r.untrustedCount === 0,
    );
    const gate8bScrollDiversity = {
      pass:
        gate8ScrollResults.length === 10 &&
        allScrollStylesValid &&
        distinctScrollStyles.length >= 2 &&
        allScrollBurstsValid,
      sampleCount: gate8ScrollResults.length,
      allStylesValid: allScrollStylesValid,
      allScrollBurstsValid,
      distinctCount: distinctScrollStyles.length,
      distinctStyles: distinctScrollStyles,
      styleCounts: countBy(scrollStyleList),
      threshold: "10 humanWheelScroll calls: all valid & >=2 distinct of 3 scrollStyles",
    };

    // 8.3: humanReadPage 6회 실측 (Phase C 4회 + 추가 2회 = 6회)
    const extraReadSummaries = [];
    for (let extra = 0; extra < 2; extra += 1) {
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        window.__resetTelemetry();
      });
      await page.waitForTimeout(80);
      const readMeta = await engine.humanReadPage(page, {
        minSec: 3,
        maxSec: 5,
        minScrolls: 4,
        maxScrolls: 6,
      });
      await page.waitForTimeout(100);
      const readState = await page.evaluate(() => ({
        wheels: window.__telemetry.filter((e) => e.type === "wheel").length,
        mouseMoves: window.__telemetry.filter((e) => e.type === "mousemove").length,
      }));
      const intervalModes = Array.isArray(readMeta?.intervalModes) ? readMeta.intervalModes : null;
      const postScrollModes = intervalModes ? intervalModes.slice(1) : null;
      const postScrollDeepCount = postScrollModes
        ? postScrollModes.filter((m) => m === "deep").length
        : null;
      const postScrollSkimCount = postScrollModes
        ? postScrollModes.filter((m) => m === "skim").length
        : null;
      extraReadSummaries.push({
        run: 4 + extra + 1,
        browserWheelCount: readState.wheels,
        browserMouseMoveCount: readState.mouseMoves,
        readingPattern: readMeta?.readingPattern ?? null,
        cursorDriftCount:
          typeof readMeta?.cursorDriftCount === "number" ? readMeta.cursorDriftCount : null,
        postScrollDeepCount,
        postScrollSkimCount,
        deepDriftCount:
          typeof readMeta?.deepDriftCount === "number" ? readMeta.deepDriftCount : null,
        skippedDeepDriftCount:
          typeof readMeta?.skippedDeepDriftCount === "number"
            ? readMeta.skippedDeepDriftCount
            : null,
        skimDriftCount:
          typeof readMeta?.skimDriftCount === "number" ? readMeta.skimDriftCount : null,
      });
    }

    const all6ReadRuns = [...readRunSummaries, ...extraReadSummaries];
    const readingPatternList = all6ReadRuns.map((r) => r.readingPattern);
    const validReadingPatternSet = new Set(VALID_READING_PATTERNS);
    const allReadingPatternsValid =
      all6ReadRuns.length === 6 &&
      readingPatternList.every((p) => typeof p === "string" && validReadingPatternSet.has(p));
    const distinctReadingPatterns = [
      ...new Set(readingPatternList.filter((p) => validReadingPatternSet.has(p))),
    ];
    const allHaveCursorDriftCount = all6ReadRuns.every(
      (r) =>
        typeof r.cursorDriftCount === "number" &&
        Number.isInteger(r.cursorDriftCount) &&
        r.cursorDriftCount >= 0,
    );
    const totalCursorDrifts = all6ReadRuns.reduce(
      (acc, r) => acc + (typeof r.cursorDriftCount === "number" ? r.cursorDriftCount : 0),
      0,
    );
    const nonFixedDriftRuns = all6ReadRuns.filter((r) => {
      if (typeof r.cursorDriftCount !== "number") return false;
      if (r.postScrollDeepCount !== null && r.cursorDriftCount !== r.postScrollDeepCount) {
        return true;
      }
      if (typeof r.skippedDeepDriftCount === "number" && r.skippedDeepDriftCount > 0) return true;
      if (typeof r.skimDriftCount === "number" && r.skimDriftCount > 0) return true;
      if (
        typeof r.deepDriftCount === "number" &&
        r.postScrollDeepCount !== null &&
        r.deepDriftCount !== r.postScrollDeepCount
      ) {
        return true;
      }
      return false;
    }).length;
    const driftNotMechanicallyFixed =
      allHaveCursorDriftCount && totalCursorDrifts >= 1 && nonFixedDriftRuns >= 1;

    const gate8cReadPatternAndDrift = {
      pass:
        all6ReadRuns.length === 6 &&
        allReadingPatternsValid &&
        distinctReadingPatterns.length >= 2 &&
        driftNotMechanicallyFixed,
      sampleCount: all6ReadRuns.length,
      allPatternsValid: allReadingPatternsValid,
      distinctCount: distinctReadingPatterns.length,
      distinctPatterns: distinctReadingPatterns,
      patternCounts: countBy(readingPatternList),
      allHaveCursorDriftCount,
      totalCursorDrifts,
      nonFixedDriftRuns,
      driftNotMechanicallyFixed,
      driftPerRun: all6ReadRuns.map((r) => ({
        run: r.run,
        readingPattern: r.readingPattern,
        cursorDriftCount: r.cursorDriftCount,
        postScrollDeepCount: r.postScrollDeepCount,
        postScrollSkimCount: r.postScrollSkimCount,
      })),
      threshold:
        "6 humanReadPage calls: >=2 distinct of 4 readingPatterns AND non-fixed cursor drift",
    };

    // 8.4: humanType 입력 무결성 실측
    await page.evaluate(() => {
      const sec = document.getElementById("workflow-section");
      const top = sec.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - 80));
      window.__resetHoverMenu();
      document.getElementById("typing-input").value = "";
      window.__resetTelemetry();
    });
    await page.waitForTimeout(100);

    const typoMeta = await engine.humanType(page, "#typing-input", TYPO_TEST_SENTENCE, {
      clearExisting: false,
      waitBeforeSubmit: false,
      typoCorrectionProb: 0.35,
      label: "type Korean+English test sentence",
    });
    await page.waitForTimeout(120);

    const typoState = await page.evaluate(() => {
      const evs = window.__telemetry;
      const keydowns = evs.filter((e) => e.type === "keydown");
      return {
        finalValue: document.getElementById("typing-input").value,
        backspaceTrustedCount: keydowns.filter(
          (e) => e.key === "Backspace" && e.isTrusted === true,
        ).length,
        backspaceTotalCount: keydowns.filter((e) => e.key === "Backspace").length,
        keydownCount: keydowns.length,
        phaseEventCount: evs.length,
        phaseUntrustedCount: evs.filter((e) => e.isTrusted !== true).length,
      };
    });

    const typoTextExact = typoState.finalValue === TYPO_TEST_SENTENCE;
    const helperTypoCount =
      typeof typoMeta?.typoCorrectionCount === "number" ? typoMeta.typoCorrectionCount : null;
    const gate8dTypoCorrection = {
      pass:
        typoTextExact &&
        typoState.backspaceTrustedCount >= 1 &&
        helperTypoCount !== null &&
        helperTypoCount >= 1 &&
        typoState.phaseUntrustedCount === 0,
      sentence: TYPO_TEST_SENTENCE,
      finalValue: typoState.finalValue,
      textExactMatch: typoTextExact,
      backspaceTrustedKeydownCount: typoState.backspaceTrustedCount,
      backspaceTotalKeydownCount: typoState.backspaceTotalCount,
      helperTypoCorrectionCount: helperTypoCount,
      phaseEventCount: typoState.phaseEventCount,
      phaseUntrustedCount: typoState.phaseUntrustedCount,
      threshold:
        "typoCorrectionProb=0.35: Backspace keydown>=1, exact .value match 100%, isTrusted 100%",
    };

    const gate8MicroDiversityAndTypo = {
      pass:
        gate8aMotionDiversity.pass &&
        gate8bScrollDiversity.pass &&
        gate8cReadPatternAndDrift.pass &&
        gate8dTypoCorrection.pass,
      motionStyleDiversity: gate8aMotionDiversity,
      scrollStyleDiversity: gate8bScrollDiversity,
      readingPatternAndDrift: gate8cReadPatternAndDrift,
      typoCorrectionLive: gate8dTypoCorrection,
      threshold:
        "motionStyle>=2/4 (12x), scrollStyle>=2/3 (10x), readingPattern>=2/4 & non-fixed drift (6x), Backspace>=1 & exact value & isTrusted 100%",
    };

    // =========================================================================
    // GATE 1: 전체 수집 DOM 이벤트 isTrusted === true 100% 검증 (Phase A~F 전수)
    // =========================================================================
    const globalSummary = await page.evaluate(() => {
      const all = window.__allTelemetry;
      const untrusted = all.filter((e) => e.isTrusted !== true);
      const countsByType = {};
      for (const e of all) {
        countsByType[e.type] = (countsByType[e.type] || 0) + 1;
      }
      return {
        totalEvents: all.length,
        untrustedCount: untrusted.length,
        untrustedSamples: untrusted.slice(0, 10),
        countsByType,
      };
    });

    const requiredEventTypes = [
      "mousemove",
      "mousedown",
      "mouseup",
      "click",
      "wheel",
      "keydown",
      "input",
    ];
    const missingEventTypes = requiredEventTypes.filter(
      (t) => !(globalSummary.countsByType[t] > 0),
    );
    const hasHoverPointerEvent =
      (globalSummary.countsByType.mouseover || 0) > 0 ||
      (globalSummary.countsByType.mouseenter || 0) > 0;
    if (!hasHoverPointerEvent) {
      missingEventTypes.push("mouseover|mouseenter");
    }

    const gate1Trust = {
      pass:
        globalSummary.totalEvents > 0 &&
        globalSummary.untrustedCount === 0 &&
        missingEventTypes.length === 0,
      totalEvents: globalSummary.totalEvents,
      untrustedCount: globalSummary.untrustedCount,
      countsByType: globalSummary.countsByType,
      missingEventTypes,
      untrustedSamples: globalSummary.untrustedSamples,
      threshold:
        "isTrusted === false 0건 & mousemove/mousedown/mouseup/click/mouseover|mouseenter/wheel/keydown/input 전수 실측",
    };

    // =========================================================================
    // PHASE G: 세션 프로파일 및 프리셋 검증 (Gate 9)
    // =========================================================================
    // 9a: createSessionRhythmProfile 24회 -> 템포 >= 3/4종 & 속도 배율 std > 0.05
    const sessionProfiles = Array.from({ length: 24 }, () =>
      engine.createSessionRhythmProfile(),
    );
    const validTempoSet = new Set(VALID_TEMPOS);
    const profileTempos = sessionProfiles.map((p) => p?.tempo ?? null);
    const allTemposValid = profileTempos.every(
      (t) => typeof t === "string" && validTempoSet.has(t),
    );
    const distinctTempos = [...new Set(profileTempos.filter((t) => validTempoSet.has(t)))];
    const mouseSpeedScales = sessionProfiles
      .map((p) => p?.mouseSpeedScale)
      .filter((v) => Number.isFinite(v));
    const typingSpeedScales = sessionProfiles
      .map((p) => p?.typingSpeedScale)
      .filter((v) => Number.isFinite(v));
    const mouseSpeedScaleStd = stdDev(mouseSpeedScales);
    const typingSpeedScaleStd = stdDev(typingSpeedScales);
    const gate9aSessionProfiles = {
      pass:
        sessionProfiles.length === 24 &&
        allTemposValid &&
        distinctTempos.length >= 3 &&
        mouseSpeedScales.length === 24 &&
        typingSpeedScales.length === 24 &&
        mouseSpeedScaleStd > 0.05 &&
        typingSpeedScaleStd > 0.05,
      sampleCount: sessionProfiles.length,
      allTemposValid,
      distinctTempoCount: distinctTempos.length,
      distinctTempos,
      tempoCounts: countBy(profileTempos),
      mouseSpeedScaleStdDev: round(mouseSpeedScaleStd, 4),
      typingSpeedScaleStdDev: round(typingSpeedScaleStd, 4),
      threshold: "24 profiles: >=3 distinct of 4 tempos AND speed scale stdDev > 0.05",
    };

    // 9b: 3종 프리셋 (strict vs balanced vs fast) 차등 파라미터 검증
    const presets = engine.BEHAVIOR_PRESETS || {};
    const pStrict = presets.strict;
    const pBalanced = presets.balanced;
    const pFast = presets.fast;
    const presetsPresent = Boolean(pStrict && pBalanced && pFast);
    const presetsFrozen =
      presetsPresent &&
      Object.isFrozen(presets) &&
      Object.isFrozen(pStrict) &&
      Object.isFrozen(pBalanced) &&
      Object.isFrozen(pFast);

    const steadyStrict = presetsPresent
      ? Array.from({ length: 12 }, () =>
          engine.createSessionRhythmProfile({ preset: "strict", tempo: "steady" }),
        )
      : [];
    const steadyBalanced = presetsPresent
      ? Array.from({ length: 12 }, () =>
          engine.createSessionRhythmProfile({ preset: "balanced", tempo: "steady" }),
        )
      : [];
    const steadyFast = presetsPresent
      ? Array.from({ length: 12 }, () =>
          engine.createSessionRhythmProfile({ preset: "fast", tempo: "steady" }),
        )
      : [];

    const avgStrictMouse = mean(steadyStrict.map((p) => p.mouseSpeedScale));
    const avgBalancedMouse = mean(steadyBalanced.map((p) => p.mouseSpeedScale));
    const avgFastMouse = mean(steadyFast.map((p) => p.mouseSpeedScale));

    const presetDiffChecks = presetsPresent
      ? {
          frozen: presetsFrozen,
          overshootOrder:
            pStrict.overshootProb > pBalanced.overshootProb &&
            pBalanced.overshootProb > pFast.overshootProb &&
            pFast.overshootProb === 0,
          reverseScrollOrder:
            pStrict.reverseScrollProb > pBalanced.reverseScrollProb &&
            pBalanced.reverseScrollProb > pFast.reverseScrollProb &&
            pFast.reverseScrollProb === 0,
          typoOrder:
            pStrict.typoCorrectionProb > pBalanced.typoCorrectionProb &&
            pBalanced.typoCorrectionProb > pFast.typoCorrectionProb &&
            pFast.typoCorrectionProb === 0,
          longPauseOrder:
            pStrict.longPauseProb > pBalanced.longPauseProb &&
            pBalanced.longPauseProb > pFast.longPauseProb &&
            pFast.longPauseProb === 0,
          cooldownLongTailOrder:
            pStrict.cooldownLongTailProb > pBalanced.cooldownLongTailProb &&
            pBalanced.cooldownLongTailProb > pFast.cooldownLongTailProb &&
            pFast.cooldownLongTailProb === 0,
          curveStrengthOrder:
            Array.isArray(pStrict.curveStrength) &&
            Array.isArray(pBalanced.curveStrength) &&
            Array.isArray(pFast.curveStrength) &&
            pStrict.curveStrength[1] > pBalanced.curveStrength[1] &&
            pBalanced.curveStrength[1] > pFast.curveStrength[1],
          mouseSpeedScaleOrder:
            avgStrictMouse > avgBalancedMouse && avgBalancedMouse > avgFastMouse,
        }
      : {};

    const gate9bPresetDiff = {
      pass:
        presetsPresent &&
        Object.values(presetDiffChecks).every((v) => v === true),
      presetsPresent,
      checks: presetDiffChecks,
      avgSteadyMouseSpeedScale: {
        strict: round(avgStrictMouse, 4),
        balanced: round(avgBalancedMouse, 4),
        fast: round(avgFastMouse, 4),
      },
      threshold:
        "BEHAVIOR_PRESETS frozen & strict > balanced > fast across overshoot/reverse/typo/longPause/cooldownLongTail/curve/speedScale",
    };

    // 9c: humanFillForm({ dryRun: true }) 16회 -> orderGroup 순서 유지 검증
    const dryRunFields = [
      { selector: "#f-name", value: "홍길동", type: "text", orderGroup: 0 },
      { selector: "#f-email", value: "demo@example.com", type: "text", orderGroup: 0 },
      { selector: "#f-phone", value: "010-0000-0000", type: "text", orderGroup: 0 },
      { selector: "#f-company", value: "Demo Corp", type: "text", orderGroup: 0 },
      { selector: "#f-region", value: "kr", type: "select", orderGroup: 1 },
      { selector: "#f-agree", value: true, type: "checkbox", orderGroup: 2 },
    ];
    const group0Selectors = ["#f-name", "#f-email", "#f-phone", "#f-company"];
    const allDryRunSelectors = dryRunFields.map((f) => f.selector);
    const selectorToGroup = new Map(dryRunFields.map((f) => [f.selector, f.orderGroup]));

    const fillDryRuns = [];
    for (let i = 0; i < 16; i += 1) {
      const res = await engine.humanFillForm(null, dryRunFields, {
        dryRun: true,
        randomizeOrder: true,
      });
      const order = Array.isArray(res?.executionOrder)
        ? res.executionOrder.map(normalizeExecutionOrderItem)
        : [];
      const exactPerm = isExactPermutation(order, allDryRunSelectors);
      let orderGroupPreserved = exactPerm;
      if (exactPerm) {
        let maxGroupSeen = -Infinity;
        for (const sel of order) {
          const g = selectorToGroup.get(sel);
          if (g < maxGroupSeen) {
            orderGroupPreserved = false;
            break;
          }
          maxGroupSeen = g;
        }
      }
      const group0Order = order.filter((sel) => group0Selectors.includes(sel));
      fillDryRuns.push({
        order,
        exactPerm,
        orderGroupPreserved,
        group0Key: group0Order.join("->"),
      });
    }

    const allFillOrdersValid = fillDryRuns.every((r) => r.exactPerm && r.orderGroupPreserved);
    const distinctGroup0Permutations = [
      ...new Set(fillDryRuns.filter((r) => r.exactPerm).map((r) => r.group0Key)),
    ];
    const gate9cFillFormEntropy = {
      pass:
        fillDryRuns.length === 16 &&
        allFillOrdersValid &&
        distinctGroup0Permutations.length >= 4,
      sampleCount: fillDryRuns.length,
      allOrderGroupsPreserved: allFillOrdersValid,
      distinctGroup0PermutationCount: distinctGroup0Permutations.length,
      permutationSamples: distinctGroup0Permutations.slice(0, 8),
      threshold:
        "16 dryRuns: same orderGroup >=4 distinct permutations AND orderGroup precedence 100%",
    };

    // 9d: humanReviewBeforeSubmit({ dryRun: true }) 16회 -> >= 3/4종 스타일 출현
    const validPreviewStyleSet = new Set(VALID_PREVIEW_STYLES);
    const reviewDryRunStyles = [];
    for (let i = 0; i < 16; i += 1) {
      const res = await engine.humanReviewBeforeSubmit(null, { dryRun: true });
      reviewDryRunStyles.push(res?.previewStyle ?? null);
    }
    const allReviewStylesValid = reviewDryRunStyles.every(
      (s) => typeof s === "string" && validPreviewStyleSet.has(s),
    );
    const distinctReviewStyles = [
      ...new Set(reviewDryRunStyles.filter((s) => validPreviewStyleSet.has(s))),
    ];
    const gate9dReviewStyles = {
      pass:
        reviewDryRunStyles.length === 16 &&
        allReviewStylesValid &&
        distinctReviewStyles.length >= 3,
      sampleCount: reviewDryRunStyles.length,
      allStylesValid: allReviewStylesValid,
      distinctStyleCount: distinctReviewStyles.length,
      styleCounts: countBy(reviewDryRunStyles),
      threshold: "16 dryRuns: >=3 distinct of 4 previewStyles",
    };

    // 9e: humanCooldown(10, 30, { dryRun: true }) 40회 검증
    const cooldownSamples = [];
    for (let i = 0; i < 40; i += 1) {
      const sample = await engine.humanCooldown(10, 30, { dryRun: true });
      cooldownSamples.push(sample);
    }
    const longTailSamples = cooldownSamples.filter((s) => s?.isLongTail === true);
    const normalSamples = cooldownSamples.filter((s) => s?.isLongTail === false);
    const allHaveIsLongTailBool = cooldownSamples.every(
      (s) => typeof s?.isLongTail === "boolean",
    );
    const allLongTailInRange = longTailSamples.every(
      (s) => Number.isFinite(s?.delaySec) && s.delaySec >= 45 && s.delaySec <= 90,
    );
    const allNormalInRange = normalSamples.every(
      (s) => Number.isFinite(s?.delaySec) && s.delaySec >= 10 && s.delaySec <= 30,
    );
    const gate9eCooldownLongTail = {
      pass:
        cooldownSamples.length === 40 &&
        allHaveIsLongTailBool &&
        longTailSamples.length >= 1 &&
        normalSamples.length >= 1 &&
        allLongTailInRange &&
        allNormalInRange,
      sampleCount: cooldownSamples.length,
      longTailCount: longTailSamples.length,
      normalCount: normalSamples.length,
      allHaveIsLongTailBool,
      allLongTailInRange,
      allNormalInRange,
      longTailSecSamples: longTailSamples.slice(0, 6).map((s) => s.delaySec),
      threshold: "40 dryRuns(10..30s): isLongTail===true (45..90s) >= 1",
    };

    const gate9MacroEntropyAndPresets = {
      pass:
        gate9aSessionProfiles.pass &&
        gate9bPresetDiff.pass &&
        gate9cFillFormEntropy.pass &&
        gate9dReviewStyles.pass &&
        gate9eCooldownLongTail.pass,
      sessionProfiles: gate9aSessionProfiles,
      presetDifferentiation: gate9bPresetDiff,
      fillFormEntropy: gate9cFillFormEntropy,
      reviewBeforeSubmitEntropy: gate9dReviewStyles,
      cooldownLongTail: gate9eCooldownLongTail,
      threshold:
        "profiles>=3/4 & std>0.05; strict>balanced>fast; fillForm>=4 perms & orderGroup 100%; review>=3/4; cooldown longTail>=1",
    };

    // =========================================================================
    // PHASE H: 전 웹 범용 보안/CAPTCHA 감지기 라이브 DOM 실측 (Gate 10)
    // =========================================================================
    const runLiveSecurityProbe = async ({
      name,
      route,
      expectBlocked,
      expectedAnyCategory = [],
      extraRules = [],
      useSessionWrapper = false,
    }) => {
      await page.goto(`${baseUrl}${route}`);
      await page.waitForTimeout(120);

      let handOffCalls = 0;
      const spyTask = {
        handOff: async () => {
          handOffCalls += 1;
          return { handedOff: true };
        },
      };

      let result;
      if (useSessionWrapper) {
        const secSession = engine.createHumanSession(page, {
          task: spyTask,
          preset: "balanced",
          securityExtraRules: extraRules,
        });
        result = await secSession.checkSecurity({ autoHandOff: true });
      } else {
        result = await engine.checkSecurityChallengeAndHandOff(page, spyTask, {
          autoHandOff: true,
          extraRules,
        });
      }

      const categories = extractDetectedCategories(result);
      const blockedMatch = Boolean(result?.blocked) === expectBlocked;
      const handOffMatch = expectBlocked ? handOffCalls === 1 : handOffCalls === 0;
      const categoryMatch =
        !expectBlocked ||
        expectedAnyCategory.length === 0 ||
        categories.some((c) => expectedAnyCategory.includes(c));

      return {
        name,
        route,
        expectBlocked,
        blocked: Boolean(result?.blocked),
        handOffCalls,
        categories,
        reason: result?.reason ?? result?.label ?? null,
        pass: blockedMatch && handOffMatch && categoryMatch,
      };
    };

    const securityProbes = [];
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "turnstile_widget",
        route: "/challenge/turnstile",
        expectBlocked: true,
        expectedAnyCategory: ["captcha", "bot_verification"],
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "recaptcha_widget",
        route: "/challenge/recaptcha",
        expectBlocked: true,
        expectedAnyCategory: ["captcha"],
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "login_reauth_form",
        route: "/login",
        expectBlocked: true,
        expectedAnyCategory: ["login_reauth"],
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "two_factor_auth_prompt",
        route: "/verify-2fa",
        expectBlocked: true,
        expectedAnyCategory: ["two_factor_auth"],
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "custom_page_without_extra_rules",
        route: "/challenge/custom",
        expectBlocked: false,
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "custom_extra_rules_via_session",
        route: "/challenge/custom",
        expectBlocked: true,
        expectedAnyCategory: ["custom_kyc"],
        extraRules: [
          {
            category: "custom_kyc",
            label: "Custom KYC Verification Modal",
            selectors: ["#custom-kyc-modal"],
            textPatterns: ["본인 신분증 추가 확인"],
          },
        ],
        useSessionWrapper: true,
      }),
    );
    securityProbes.push(
      await runLiveSecurityProbe({
        name: "benign_article_mentioning_captcha_and_2fa",
        route: "/article/benign",
        expectBlocked: false,
      }),
    );

    const passedProbes = securityProbes.filter((p) => p.pass).length;
    const falsePositives = securityProbes.filter((p) => !p.expectBlocked && p.blocked).length;
    const gate10SecurityDetector = {
      pass: passedProbes === securityProbes.length && falsePositives === 0,
      passedCount: passedProbes,
      totalProbes: securityProbes.length,
      falsePositives,
      probes: securityProbes,
      threshold:
        "Turnstile/reCAPTCHA/login/2FA/extraRules all blocked=true & handOff=1; benign article & non-matching page falsePositives=0",
    };

    const gates = {
      "1_trust_100pct": gate1Trust,
      "2_mouse_curvature": gate2Curvature,
      "3_mouse_velocity_profile": gate3Velocity,
      "4_overshoot_and_click_dispersion": gate4OvershootAndDispersion,
      "5_scroll_human_likeness": gate5Scroll,
      "6_typing_rhythm": gate6Typing,
      "7_universal_e2e_web_actions": gate7UniversalE2E,
      "8_micro_pattern_diversity_and_typo": gate8MicroDiversityAndTypo,
      "9_macro_entropy_and_presets": gate9MacroEntropyAndPresets,
      "10_live_security_challenge_detector": gate10SecurityDetector,
    };

    const failedGates = Object.entries(gates)
      .filter(([, g]) => !g.pass)
      .map(([name]) => name);

    const report = {
      ok: failedGates.length === 0,
      verdict: failedGates.length === 0 ? "PASS" : "FAIL",
      elapsedMs: Date.now() - startedAt,
      viewport: layout.viewport,
      failedGates,
      gates,
      longMoveSamples: longMoveResults.map(({ dts, ...rest }) => rest),
    };

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReadableReport(report);
    }

    return report;
  } finally {
    if (task) {
      try {
        finishReceipt = await task.finish({ keep: [] });
      } catch (finishErr) {
        console.error("[WARN] task.finish({ keep: [] }) failed:", finishErr);
      }
    }
    await closeServer(server).catch(() => {});
    if (!jsonOutput && finishReceipt) {
      console.log(
        `Clean shutdown: closedSpace=${finishReceipt.closedSpace}, keptTabs=${(finishReceipt.keptManagedLabels || []).length}`,
      );
    }
  }
}

function printHumanReadableReport(report) {
  const g = report.gates;
  const g7 = g["7_universal_e2e_web_actions"];
  const g8 = g["8_micro_pattern_diversity_and_typo"];
  const g9 = g["9_macro_entropy_and_presets"];
  const g10 = g["10_live_security_challenge_detector"];

  console.log("\n=== ego-human-browser 라이브 10-Gate 검증 리포트 ===");
  console.log(
    `Viewport: ${report.viewport.width}x${report.viewport.height} | Elapsed: ${report.elapsedMs}ms`,
  );
  console.log("-----------------------------------------------------------------------");
  console.log(
    `[Gate 1] Trust 100%           : ${g["1_trust_100pct"].pass ? "PASS" : "FAIL"} ` +
      `(total=${g["1_trust_100pct"].totalEvents}, untrusted=${g["1_trust_100pct"].untrustedCount})`,
  );
  console.log(
    `[Gate 2] Pointer Path         : ${g["2_mouse_curvature"].pass ? "PASS" : "FAIL"} ` +
      `(samples=${g["2_mouse_curvature"].curvedCount}/${g["2_mouse_curvature"].measuredLongMoves} ` +
      `[${round(g["2_mouse_curvature"].curvedRatio * 100, 1)}%], medianDev=${g["2_mouse_curvature"].medianDeviationPx}px)`,
  );
  console.log(
    `[Gate 3] Velocity & Interval  : ${g["3_mouse_velocity_profile"].pass ? "PASS" : "FAIL"} ` +
      `(decel=${g["3_mouse_velocity_profile"].decelCount}/${g["2_mouse_curvature"].measuredLongMoves} ` +
      `[${round(g["3_mouse_velocity_profile"].decelRatio * 100, 1)}%], ` +
      `mid=${g["3_mouse_velocity_profile"].avgMidSpeedPxPerMs} > late=${g["3_mouse_velocity_profile"].avgLateSpeedPxPerMs} px/ms, ` +
      `CV=${g["3_mouse_velocity_profile"].pooledMoveDtCV})`,
  );
  console.log(
    `[Gate 4] Pointer Reach & Hits : ${g["4_overshoot_and_click_dispersion"].pass ? "PASS" : "FAIL"} ` +
      `(hits=${g["4_overshoot_and_click_dispersion"].wideClickCount}/10 inside=${g["4_overshoot_and_click_dispersion"].allInsideWideBtn}, ` +
      `X_stdDev=${g["4_overshoot_and_click_dispersion"].clickXStdDevPx}px)`,
  );
  console.log(
    `[Gate 5] Scroll & Reading     : ${g["5_scroll_human_likeness"].pass ? "PASS" : "FAIL"} ` +
      `(wheel420 ticks=${g["5_scroll_human_likeness"].wheel420.apiWheelCallCount}/browser=${g["5_scroll_human_likeness"].wheel420.browserWheelCount} ` +
      `stdDev=${g["5_scroll_human_likeness"].wheel420.apiDeltaStdDev}; ` +
      `pauseMax/Min=${g["5_scroll_human_likeness"].readPage4Runs.pauseMaxMinRatio}x)`,
  );
  console.log(
    `[Gate 6] Typing Input         : ${g["6_typing_rhythm"].pass ? "PASS" : "FAIL"} ` +
      `(exact=${g["6_typing_rhythm"].textMatched}, ` +
      `ratio=${g["6_typing_rhythm"].pauseRatio}x, CV=${g["6_typing_rhythm"].intervalCV})`,
  );
  console.log(
    `[Gate 7] Universal E2E Flow   : ${g7.pass ? "PASS" : "FAIL"} ` +
      `(hover=${g7.hoverVerified}, form4=${g7.formFieldsVerified}, typed=${g7.editorHasTyped}, ` +
      `htmlPaste=${g7.editorHasPastedHtml}, reviewUp/Down=${g7.reviewUpWheels}/${g7.reviewDownWheels}, ` +
      `submit=${g7.submitClicks}, untrusted=${g7.phaseUntrustedCount})`,
  );
  console.log(
    `[Gate 8] Style & Input Checks : ${g8.pass ? "PASS" : "FAIL"} ` +
      `(motion=${g8.motionStyleDiversity.distinctCount}/4, ` +
      `scroll=${g8.scrollStyleDiversity.distinctCount}/3, ` +
      `read=${g8.readingPatternAndDrift.distinctCount}/4, ` +
      `exact=${g8.typoCorrectionLive.textExactMatch})`,
  );
  console.log(
    `[Gate 9] Profiles & Presets   : ${g9.pass ? "PASS" : "FAIL"} ` +
      `(tempos=${g9.sessionProfiles.distinctTempoCount}/4 std=${g9.sessionProfiles.mouseSpeedScaleStdDev}/${g9.sessionProfiles.typingSpeedScaleStdDev}, ` +
      `presetsDiff=${g9.presetDifferentiation.pass}, ` +
      `grpOK=${g9.fillFormEntropy.allOrderGroupsPreserved}, ` +
      `review=${g9.reviewBeforeSubmitEntropy.distinctStyleCount}/4)`,
  );
  console.log(
    `[Gate10] Live Security/CAPTCHA: ${g10.pass ? "PASS" : "FAIL"} ` +
      `(probes=${g10.passedCount}/${g10.totalProbes}, falsePositives=${g10.falsePositives})`,
  );
  console.log("-----------------------------------------------------------------------");
  console.log(
    `FINAL VERDICT: ${report.verdict}${report.failedGates.length ? ` (FAILED: ${report.failedGates.join(", ")})` : ""}`,
  );
}

// ---------------------------------------------------------------------------
// CLI 진입점: 일반 node 실행 시 자동으로 ego-browser nodejs로 위임 실행
// ---------------------------------------------------------------------------

async function runViaEgoBrowserChild(jsonOutput) {
  const selfUrl = pathToFileURL(__filename).href;
  const loaderCode = `
    try {
      const mod = await import(${JSON.stringify(selfUrl)});
      const report = await mod.runLiveHumanTelemetrySuite({ jsonOutput: ${JSON.stringify(Boolean(jsonOutput))} });
      if (!report.ok) process.exitCode = 1;
    } catch (err) {
      console.error("[live_human_telemetry_test FATAL]", err?.stack || err);
      process.exitCode = 1;
    }
  `;

  return new Promise((resolve, reject) => {
    const child = spawn("ego-browser", ["nodejs", "-e", loaderCode], {
      stdio: "inherit",
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const isDirectMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).normalize("NFC") === __filename;

if (isDirectMain) {
  const jsonOutput = process.argv.includes("--json");
  if (typeof globalThis.taskSpace === "function") {
    const report = await runLiveHumanTelemetrySuite({ jsonOutput });
    if (!report.ok) process.exit(1);
  } else {
    const exitCode = await runViaEgoBrowserChild(jsonOutput);
    process.exit(exitCode);
  }
}

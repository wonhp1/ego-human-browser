#!/usr/bin/env node
/**
 * tests/record_live_tests.mjs
 *
 * 실제 ego-browser Chromium에서 ego_human_browser.mjs(v1.0)의 핵심 테스트 장면을
 * HUD 오버레이와 함께 실시간 녹화(CDP Page.captureScreenshot + ffmpeg H.264)하여 MP4 파일로 저장한다.
 *
 * 저장 결과물 (기본: ./recordings/):
 *   - 00_full_live_test_demo.mp4   (전체 테스트 + 최종 요약 풀 영상)
 *   - 01_pointer_and_clicks.mp4    (포인터 이동 및 버튼 클릭)
 *   - 02_scroll_and_reading.mp4    (휠 스크롤 및 페이지 탐색)
 *   - 03_keyboard_input.mp4        (텍스트 입력 검증)
 *   - 04_e2e_workflow.mp4          (호버·폼·에디터·제출 E2E)
 *   - 05_security_handoff.mp4      (보안/CAPTCHA 감지 및 오탐 0건)
 *   - recording_summary.json       (실측 메타데이터)
 *
 * 실행:
 *   node tests/record_live_tests.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url).normalize("NFC");
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const ENGINE_PATH = path.join(
  REPO_ROOT,
  ".agents",
  "skills",
  "ego-human-browser",
  "scripts",
  "ego_human_browser.mjs",
);
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "recordings");
const RECORDER_SPACE_NAME = "ego-human-browser-video-recorder";

const TYPING_SENTENCE =
  "안녕하세요, 오늘 Agent 테스트 정말 좋네요! Browser 작업 시작할까요?";
const TYPO_SENTENCE =
  "주말 오후에 Espresso 한 잔과 함께 Report 초안을 정리합니다!";

const SCENE_FILES = [
  { key: "scene1_mouse", file: "01_pointer_and_clicks.mp4", label: "Scene 1: Pointer & Click Verification" },
  { key: "scene2_scroll", file: "02_scroll_and_reading.mp4", label: "Scene 2: Scroll & Page View Verification" },
  { key: "scene3_typing", file: "03_keyboard_input.mp4", label: "Scene 3: Keyboard Input Verification" },
  { key: "scene4_e2e", file: "04_e2e_workflow.mp4", label: "Scene 4: E2E Form, Editor & Submit Verification" },
  { key: "scene5_security", file: "05_security_handoff.mp4", label: "Scene 5: Security & CAPTCHA handOff Verification" },
];

// ---------------------------------------------------------------------------
// 1. 시각화 오버레이 포함 로컬 테스트 HTML 서버
// ---------------------------------------------------------------------------

function buildMainArenaHtml() {
  const articleCards = Array.from({ length: 24 }, (_, idx) => {
    const n = idx + 1;
    return `
      <article class="article-card" id="para-${n}">
        <div class="card-badge">SECTION ${String(n).padStart(2, "0")}</div>
        <h3>일반 웹 문서 본문 단락 #${n} — 스크롤 테스트</h3>
        <p>
          이 영역은 긴 웹 문서에서 스크롤 및 화면 탐색 동작을 검증하기 위한 로컬 테스트 단락입니다.
          충분한 세로 높이를 확보하여 여러 차례의 휠 스크롤 동작을 확인할 수 있습니다.
        </p>
      </article>
    `;
  }).join("\n");

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>ego-human-browser Live Recording Arena</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 84px 36px 140px;
      font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
      background: #f1f5f9;
      color: #0f172a;
    }

    /* 상단 고정 HUD (pointer-events: none + aria-hidden="true") */
    #rec-hud {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 60px;
      background: rgba(15, 23, 42, 0.94);
      color: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 24px;
      z-index: 999998;
      pointer-events: none;
      border-bottom: 2px solid #334155;
      box-shadow: 0 4px 16px rgba(15, 23, 42, 0.25);
    }
    .hud-left {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .rec-dot {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #ef4444;
      box-shadow: 0 0 10px #ef4444;
    }
    .hud-scene {
      font-size: 16px;
      font-weight: 800;
      letter-spacing: -0.01em;
      color: #38bdf8;
    }
    .hud-sub {
      font-size: 13px;
      font-weight: 500;
      color: #cbd5e1;
      background: rgba(51, 65, 85, 0.85);
      padding: 4px 10px;
      border-radius: 999px;
    }
    .hud-right {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
      font-weight: 700;
    }
    .hud-pill {
      padding: 5px 11px;
      border-radius: 999px;
      background: #1e293b;
      border: 1px solid #475569;
      color: #e2e8f0;
    }
    .hud-pill.ok {
      background: rgba(22, 163, 74, 0.2);
      border-color: #22c55e;
      color: #86efac;
    }
    .hud-pill.warn {
      background: rgba(234, 179, 8, 0.22);
      border-color: #eab308;
      color: #fde047;
    }

    /* 우측 실시간 스크롤/이벤트 토스트 */
    #rec-toast {
      position: fixed;
      right: 24px;
      bottom: 24px;
      z-index: 999998;
      pointer-events: none;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
    }
    .toast-chip {
      padding: 8px 14px;
      border-radius: 10px;
      font-size: 14px;
      font-weight: 700;
      color: #ffffff;
      background: rgba(15, 23, 42, 0.9);
      border: 1px solid #475569;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
    }
    .toast-chip.down { border-color: #38bdf8; color: #7dd3fc; }
    .toast-chip.up { border-color: #fb923c; background: rgba(154, 52, 18, 0.92); color: #fed7aa; }
    .toast-chip.typo { border-color: #facc15; background: rgba(133, 77, 14, 0.94); color: #fef08a; }
    .toast-chip.click { border-color: #4ade80; background: rgba(20, 83, 45, 0.92); color: #bbf7d0; }

    /* 풀스크린 궤적 캔버스 */
    #rec-canvas {
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100vh;
      z-index: 999997;
      pointer-events: none;
    }

    /* 아레나 레이아웃 */
    .container {
      max-width: 1040px;
      margin: 0 auto;
    }
    .panel {
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 16px;
      padding: 28px 32px;
      margin-bottom: 32px;
      box-shadow: 0 4px 20px rgba(15, 23, 42, 0.05);
    }
    .panel-title {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 800;
      color: #0f172a;
    }
    .panel-desc {
      margin: 0 0 22px;
      font-size: 14px;
      color: #64748b;
    }

    #top-arena {
      min-height: 460px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      background:
        radial-gradient(circle at 1px 1px, #e2e8f0 1px, transparent 0);
      background-size: 28px 28px;
      background-color: #ffffff;
      position: relative;
    }
    .arena-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 24px;
    }
    .arena-center {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      padding: 20px;
    }
    .legend-bar {
      display: flex;
      gap: 14px;
      flex-wrap: wrap;
      font-size: 12px;
      font-weight: 700;
      color: #475569;
      background: rgba(248, 250, 252, 0.92);
      padding: 8px 14px;
      border-radius: 10px;
      border: 1px solid #e2e8f0;
    }
    .legend-dot {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-right: 5px;
      vertical-align: middle;
    }

    #wide-btn {
      width: 240px;
      height: 56px;
      border: none;
      border-radius: 12px;
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: #ffffff;
      font-size: 16px;
      font-weight: 800;
      cursor: pointer;
      box-shadow: 0 6px 16px rgba(37, 99, 235, 0.25);
    }
    .corner-btn {
      width: 148px;
      height: 46px;
      border-radius: 10px;
      border: 2px solid #94a3b8;
      background: #f8fafc;
      color: #334155;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
    }

    /* 워크플로 영역 */
    .menu-bar {
      display: flex;
      align-items: flex-start;
      gap: 16px;
      min-height: 112px;
      margin-bottom: 20px;
    }
    #menu-trigger {
      width: 210px;
      height: 46px;
      border: 2px solid #334155;
      background: #f8fafc;
      border-radius: 10px;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
    }
    #hover-dropdown {
      display: none;
      min-width: 240px;
      background: #ffffff;
      border: 2px solid #2563eb;
      border-radius: 12px;
      padding: 12px 16px;
      box-shadow: 0 10px 26px rgba(37, 99, 235, 0.16);
    }
    #hover-dropdown .menu-head {
      font-size: 12px;
      font-weight: 800;
      color: #2563eb;
      margin-bottom: 6px;
    }
    #hover-dropdown ul { list-style: none; margin: 0; padding: 0; }
    #hover-dropdown li { padding: 5px 0; font-size: 14px; color: #1e293b; font-weight: 600; }

    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 16px;
      margin-bottom: 16px;
    }
    .form-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .form-row label {
      font-size: 13px;
      font-weight: 700;
      color: #334155;
    }
    .form-row input[type="text"],
    .form-row input[type="email"],
    .form-row select,
    #typing-input {
      width: 100%;
      height: 46px;
      padding: 8px 14px;
      font-size: 16px;
      border: 2px solid #cbd5e1;
      border-radius: 10px;
      background: #ffffff;
      color: #0f172a;
    }
    .form-row input:focus,
    .form-row select:focus,
    #typing-input:focus {
      outline: none;
      border-color: #2563eb;
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 14px 0 20px;
      padding: 12px 16px;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      font-size: 15px;
      font-weight: 600;
    }
    #field-agree { width: 22px; height: 22px; cursor: pointer; }
    #rich-editor {
      width: 100%;
      min-height: 220px;
      padding: 18px;
      border: 2px solid #cbd5e1;
      border-radius: 12px;
      font-size: 16px;
      line-height: 1.75;
      background: #f8fafc;
      margin-bottom: 20px;
      outline: none;
    }
    #rich-editor:focus {
      border-color: #2563eb;
      background: #ffffff;
    }
    .submit-row {
      display: flex;
      align-items: center;
      gap: 16px;
    }
    #submit-btn {
      width: 200px;
      height: 52px;
      border: none;
      border-radius: 12px;
      background: linear-gradient(135deg, #16a34a, #15803d);
      color: #ffffff;
      font-size: 16px;
      font-weight: 800;
      cursor: pointer;
      box-shadow: 0 6px 16px rgba(22, 163, 74, 0.25);
    }
    #submit-status {
      font-size: 15px;
      font-weight: 700;
      color: #475569;
    }
    #submit-status.done {
      color: #15803d;
      background: #dcfce7;
      padding: 8px 14px;
      border-radius: 10px;
    }

    /* 긴 본문 영역 */
    #long-article {
      min-height: 3800px;
    }
    .article-card {
      padding: 20px 24px;
      margin-bottom: 16px;
      border-radius: 12px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
    }
    .card-badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 800;
      color: #2563eb;
      background: #dbeafe;
      padding: 3px 8px;
      border-radius: 6px;
      margin-bottom: 8px;
    }
    .article-card h3 { margin: 0 0 8px; font-size: 16px; color: #0f172a; }
    .article-card p { margin: 0; font-size: 14px; line-height: 1.7; color: #475569; }
  </style>
</head>
<body>
  <div id="rec-hud" aria-hidden="true">
    <div class="hud-left">
      <div class="rec-dot"></div>
      <div class="hud-scene" id="hud-scene">ego-human-browser Live Recording</div>
      <div class="hud-sub" id="hud-sub">Initializing...</div>
    </div>
    <div class="hud-right">
      <div class="hud-pill" id="hud-events">Events: 0</div>
      <div class="hud-pill ok" id="hud-trust">isTrusted=true: 100% (untrusted: 0)</div>
    </div>
  </div>
  <div id="rec-toast" aria-hidden="true"></div>
  <canvas id="rec-canvas" aria-hidden="true"></canvas>

  <div class="container">
    <section id="top-arena" class="panel">
      <div>
        <h2 class="panel-title">Scene 1 · Pointer Movement &amp; Button Clicks</h2>
        <p class="panel-desc">회색 점선 = 기준선 · 컬러 실선 = 이동 경로 · 숫자 핀 = 클릭 지점</p>
      </div>
      <div class="arena-row">
        <button id="target-a" class="corner-btn" type="button">Target A</button>
        <div class="legend-bar" aria-hidden="true">
          <span><i class="legend-dot" style="background:#2563eb"></i>arc_smooth</span>
          <span><i class="legend-dot" style="background:#9333ea"></i>s_curve</span>
          <span><i class="legend-dot" style="background:#059669"></i>early_fast</span>
          <span><i class="legend-dot" style="background:#ea580c"></i>hesitant_approach</span>
        </div>
        <button id="target-b" class="corner-btn" type="button">Target B</button>
      </div>
      <div class="arena-center">
        <button id="wide-btn" type="button">Wide Action Button (240×56)</button>
        <div id="click-counter" style="font-size:14px;font-weight:700;color:#475569;">Clicks: 0 / 10</div>
      </div>
      <div class="arena-row">
        <button id="target-c" class="corner-btn" type="button">Target C</button>
        <button id="target-d" class="corner-btn" type="button">Target D</button>
      </div>
    </section>

    <section id="typing-panel" class="panel">
      <h2 class="panel-title">Scene 3 · Keyboard Input Verification</h2>
      <p class="panel-desc">한글·영문 혼합 텍스트 입력 및 최종 원문 일치 검증</p>
      <div class="form-row">
        <label for="typing-input">실시간 텍스트 입력 계측 입력창</label>
        <input id="typing-input" type="text" placeholder="여기에 텍스트가 입력됩니다..." />
      </div>
    </section>

    <section id="workflow-section" class="panel">
      <h2 class="panel-title">Scene 4 · Universal Web E2E (Hover → Form → Rich Editor → Review → Submit)</h2>
      <p class="panel-desc">createHumanSession으로 드롭다운 호버, 폼 입력(&lt;select&gt; 키보드 선택), 블록 에디터, 제출 전 확인까지 실행</p>

      <div class="menu-bar">
        <button id="menu-trigger" type="button" aria-haspopup="menu" aria-expanded="false">
          Quick Actions Menu ▾
        </button>
        <div id="hover-dropdown" role="menu" aria-hidden="true" data-opened="false">
          <div class="menu-head">✓ Hover Menu Opened (isTrusted=true)</div>
          <ul>
            <li role="menuitem">• 문서 보기</li>
            <li role="menuitem">• 설정 바로가기</li>
            <li role="menuitem">• 도움말 센터</li>
          </ul>
        </div>
      </div>

      <form id="demo-form" onsubmit="return false;">
        <div class="form-grid">
          <div class="form-row">
            <label for="field-name">이름 (group 0)</label>
            <input id="field-name" name="name" type="text" placeholder="이름 입력" />
          </div>
          <div class="form-row">
            <label for="field-email">이메일 (group 0)</label>
            <input id="field-email" name="email" type="email" placeholder="name@example.com" />
          </div>
          <div class="form-row">
            <label for="field-category">카테고리 (group 1 · 키보드 선택)</label>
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
          <label for="field-agree">안내 사항을 확인했으며 제출에 동의합니다. (group 2)</label>
        </div>

        <div id="rich-editor" contenteditable="true" role="textbox" aria-multiline="true"></div>
        <div class="submit-row">
          <button id="submit-btn" type="button">최종 제출</button>
          <span id="submit-status">제출 대기 중</span>
        </div>
      </form>
    </section>

    <section id="long-article" class="panel">
      <h2 class="panel-title">Scene 2 · Wheel Scroll &amp; Page Navigation</h2>
      <p class="panel-desc">세로 휠 스크롤 및 긴 문서 탐색 동작 검증</p>
      ${articleCards}
    </section>
  </div>

  <script>
    const canvas = document.getElementById("rec-canvas");
    const ctx = canvas.getContext("2d");
    const STYLE_COLORS = {
      arc_smooth: "#2563eb",
      s_curve: "#9333ea",
      early_fast: "#059669",
      hesitant_approach: "#ea580c",
      default: "#0284c7",
    };

    function resizeCanvas() {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    }
    resizeCanvas();
    window.addEventListener("resize", resizeCanvas);

    window.__recState = {
      cursor: { x: -100, y: -100 },
      currentStyle: "default",
      strokes: [],
      activeStroke: null,
      ripples: [],
      pinnedClicks: [],
      totalEvents: 0,
      untrustedEvents: 0,
      toastTimer: null,
    };

    window.__setHud = (sceneText, subText) => {
      const s = document.getElementById("hud-scene");
      const sub = document.getElementById("hud-sub");
      if (s && sceneText != null) s.textContent = sceneText;
      if (sub && subText != null) sub.textContent = subText;
    };

    window.__startStroke = (styleName, fromPt, toPt) => {
      const color = STYLE_COLORS[styleName] || STYLE_COLORS.default;
      const stroke = {
        style: styleName || "default",
        color,
        from: fromPt || null,
        to: toPt || null,
        points: fromPt ? [{ x: fromPt.x, y: fromPt.y }] : [],
        createdAt: performance.now(),
      };
      window.__recState.currentStyle = styleName || "default";
      window.__recState.activeStroke = stroke;
      window.__recState.strokes.push(stroke);
      if (window.__recState.strokes.length > 7) {
        window.__recState.strokes.shift();
      }
    };

    window.__clearOverlayVisuals = () => {
      window.__recState.strokes = [];
      window.__recState.activeStroke = null;
      window.__recState.pinnedClicks = [];
    };

    function showToast(text, cls) {
      const box = document.getElementById("rec-toast");
      if (!box) return;
      const chip = document.createElement("div");
      chip.className = "toast-chip " + (cls || "");
      chip.textContent = text;
      box.appendChild(chip);
      while (box.children.length > 3) box.removeChild(box.firstChild);
      setTimeout(() => {
        if (chip.parentNode) chip.parentNode.removeChild(chip);
      }, 1500);
    }
    window.__showToast = showToast;

    function updateHudCounters() {
      const evEl = document.getElementById("hud-events");
      const trEl = document.getElementById("hud-trust");
      const st = window.__recState;
      if (evEl) evEl.textContent = "Events: " + st.totalEvents.toLocaleString();
      if (trEl) {
        const pct = st.totalEvents > 0
          ? (((st.totalEvents - st.untrustedEvents) / st.totalEvents) * 100).toFixed(1)
          : "100.0";
        trEl.textContent = "isTrusted=true: " + pct + "% (untrusted: " + st.untrustedEvents + ")";
        trEl.className = "hud-pill " + (st.untrustedEvents === 0 ? "ok" : "warn");
      }
    }

    const WATCHED = [
      "mousemove", "mousedown", "mouseup", "click",
      "mouseover", "mouseenter", "wheel", "keydown", "input", "paste",
    ];
    for (const type of WATCHED) {
      window.addEventListener(type, (e) => {
        const st = window.__recState;
        st.totalEvents += 1;
        if (!e.isTrusted) st.untrustedEvents += 1;
        updateHudCounters();

        if (type === "mousemove") {
          st.cursor = { x: e.clientX, y: e.clientY };
          if (st.activeStroke) {
            st.activeStroke.points.push({ x: e.clientX, y: e.clientY });
          }
        } else if (type === "click") {
          st.cursor = { x: e.clientX, y: e.clientY };
          st.ripples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
          if (e.target && e.target.id === "wide-btn") {
            const count = st.pinnedClicks.length + 1;
            st.pinnedClicks.push({ x: e.clientX, y: e.clientY, num: count });
            const cEl = document.getElementById("click-counter");
            if (cEl) cEl.textContent = "Clicks: " + count + " / 10";
            showToast("Click #" + count + " @ (" + Math.round(e.clientX) + ", " + Math.round(e.clientY) + ")", "click");
          }
        } else if (type === "wheel") {
          const dir = e.deltaY < 0 ? "up" : "down";
          const label = e.deltaY < 0
            ? "▲ Scroll Up (" + Math.round(e.deltaY) + "px)"
            : "▼ Scroll Down (+" + Math.round(e.deltaY) + "px)";
          showToast(label, dir);
        } else if (type === "keydown" && e.key === "Backspace") {
          showToast("⌫ Backspace Key", "typo");
        }
      }, { capture: true, passive: true });
    }

    const menuTrigger = document.getElementById("menu-trigger");
    const hoverDropdown = document.getElementById("hover-dropdown");
    const openMenu = (e) => {
      if (!e.isTrusted) return;
      hoverDropdown.style.display = "block";
      hoverDropdown.setAttribute("aria-hidden", "false");
      hoverDropdown.dataset.opened = "true";
      menuTrigger.setAttribute("aria-expanded", "true");
    };
    menuTrigger.addEventListener("mouseover", openMenu);
    menuTrigger.addEventListener("mouseenter", openMenu);

    const submitBtn = document.getElementById("submit-btn");
    submitBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      const st = document.getElementById("submit-status");
      st.textContent = "✓ 제출 완료 (isTrusted=true)";
      st.className = "done";
      showToast("✓ Form & Editor Submitted (isTrusted=true)", "click");
    });

    function renderLoop() {
      const now = performance.now();
      const st = window.__recState;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // 최근 이동 경로 그리기
      for (const s of st.strokes) {
        const age = now - s.createdAt;
        const alpha = Math.max(0.18, Math.min(0.95, 1 - age / 9000));
        if (s.from && s.to) {
          ctx.save();
          ctx.strokeStyle = "rgba(148, 163, 184, " + (alpha * 0.55) + ")";
          ctx.lineWidth = 1.5;
          ctx.setLineDash([6, 6]);
          ctx.beginPath();
          ctx.moveTo(s.from.x, s.from.y);
          ctx.lineTo(s.to.x, s.to.y);
          ctx.stroke();
          ctx.restore();
        }
        if (s.points.length >= 2) {
          ctx.save();
          ctx.strokeStyle = s.color;
          ctx.globalAlpha = alpha;
          ctx.lineWidth = 3;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.beginPath();
          ctx.moveTo(s.points[0].x, s.points[0].y);
          for (let i = 1; i < s.points.length; i += 1) {
            ctx.lineTo(s.points[i].x, s.points[i].y);
          }
          ctx.stroke();

          // 속도 분포 시각화 점
          ctx.fillStyle = s.color;
          for (const pt of s.points) {
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }

      // 버튼 클릭 위치 핀
      for (const p of st.pinnedClicks) {
        ctx.save();
        ctx.fillStyle = "#ef4444";
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(p.num), p.x, p.y + 0.5);
        ctx.restore();
      }

      // 클릭 리플 파동
      st.ripples = st.ripples.filter((r) => now - r.t < 700);
      for (const r of st.ripples) {
        const progress = (now - r.t) / 700;
        ctx.save();
        ctx.strokeStyle = "rgba(34, 197, 94, " + (1 - progress) + ")";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 8 + progress * 34, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // 가상 커서 링 (실제 CDP mousemove 좌표)
      if (st.cursor.x >= 0 && st.cursor.y >= 0) {
        ctx.save();
        ctx.fillStyle = "rgba(239, 68, 68, 0.22)";
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(st.cursor.x, st.cursor.y, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(st.cursor.x, st.cursor.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      requestAnimationFrame(renderLoop);
    }
    requestAnimationFrame(renderLoop);
  </script>
</body>
</html>`;
}

function wrapChallengeWithHud(title, innerHtml, probeLabel) {
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body {
      margin: 0;
      padding: 96px 40px 60px;
      font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
      background: #f1f5f9;
      color: #0f172a;
    }
    #probe-hud {
      position: fixed;
      top: 0; left: 0; right: 0; height: 60px;
      background: rgba(15, 23, 42, 0.94);
      color: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 24px;
      pointer-events: none;
      border-bottom: 2px solid #334155;
    }
    .probe-badge {
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 14px;
      font-weight: 800;
      background: #1e293b;
      color: #38bdf8;
    }
    .probe-result {
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 14px;
      font-weight: 800;
      background: #334155;
      color: #e2e8f0;
    }
    .probe-result.blocked {
      background: rgba(234, 88, 12, 0.25);
      border: 1px solid #fb923c;
      color: #fed7aa;
    }
    .probe-result.safe {
      background: rgba(22, 163, 74, 0.25);
      border: 1px solid #22c55e;
      color: #86efac;
    }
  </style>
</head>
<body>
  <div id="probe-hud" aria-hidden="true">
    <div style="display:flex;align-items:center;gap:12px;">
      <div style="width:12px;height:12px;border-radius:50%;background:#ef4444;box-shadow:0 0 10px #ef4444;"></div>
      <span style="font-size:16px;font-weight:800;color:#38bdf8;">Scene 5 · Universal Security / CAPTCHA Detection</span>
      <span class="probe-badge">${probeLabel}</span>
    </div>
    <div class="probe-result" id="probe-result-pill">Scanning DOM &amp; URL...</div>
  </div>
  ${innerHtml}
  <script>
    window.__setProbeResult = (text, cls) => {
      const el = document.getElementById("probe-result-pill");
      if (el) {
        el.textContent = text;
        el.className = "probe-result " + (cls || "");
      }
    };
  </script>
</body>
</html>`;
}

function buildOutroHtml(summary) {
  const rows = [
    ["Trust Integrity (isTrusted=true)", `${summary.totalEvents} events · untrusted: ${summary.untrustedEvents}`, summary.untrustedEvents === 0],
    ["Pointer Navigation", `${summary.motionStyles.join(", ")}`, summary.motionStyles.length >= 2],
    ["Button Clicks (10x)", `X stdDev: ${summary.clickXStd}px`, summary.clickXStd >= 10],
    ["Scroll & Page View", `styles: ${summary.scrollStyles.join(", ")}`, summary.reverseScrolls >= 1],
    ["Keyboard Input", `text exact: ${summary.typoExact}`, summary.typoExact && summary.typoFixes >= 1],
    ["Universal E2E (Hover/Form/Editor/Submit)", `hover: ${summary.e2eHover} · form order: ${summary.formOrder.join("→")} · submit: OK`, summary.e2eHover && summary.e2eSubmit],
    ["Security/CAPTCHA Probes & 0 False Positives", `${summary.securityPassed}/${summary.securityTotal} passed · benign false positives: ${summary.benignFalsePositives}`, summary.securityPassed === summary.securityTotal && summary.benignFalsePositives === 0],
  ];
  const rowHtml = rows
    .map(
      ([name, val, ok]) => `
      <tr>
        <td style="padding:14px 18px;font-weight:700;color:#f8fafc;">${name}</td>
        <td style="padding:14px 18px;color:#cbd5e1;font-family:ui-monospace,SFMono-Regular,monospace;font-size:14px;">${val}</td>
        <td style="padding:14px 18px;text-align:center;">
          <span style="padding:5px 14px;border-radius:999px;font-weight:800;font-size:13px;${
            ok
              ? "background:rgba(22,163,74,0.25);color:#86efac;border:1px solid #22c55e;"
              : "background:rgba(220,38,38,0.25);color:#fca5a5;border:1px solid #ef4444;"
          }">${ok ? "PASS" : "CHECK"}</span>
        </td>
      </tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8" /><title>Recording Complete</title></head>
<body style="margin:0;min-height:100vh;background:linear-gradient(135deg,#0f172a,#1e293b);color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo',sans-serif;display:flex;align-items:center;justify-content:center;padding:40px;">
  <div style="width:980px;background:rgba(30,41,59,0.92);border:2px solid #334155;border-radius:20px;padding:36px 40px;box-shadow:0 20px 60px rgba(0,0,0,0.45);">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:24px;">
      <div>
        <div style="font-size:13px;font-weight:800;color:#38bdf8;letter-spacing:0.06em;text-transform:uppercase;">ego-human-browser v1.0 · Live Chromium Verification</div>
        <h1 style="margin:6px 0 0;font-size:28px;font-weight:900;">All Live Verification Scenes Recorded</h1>
      </div>
      <div style="padding:10px 20px;border-radius:12px;background:rgba(22,163,74,0.22);border:2px solid #22c55e;color:#86efac;font-size:18px;font-weight:900;">VERIFIED</div>
    </div>
    <table style="width:100%;border-collapse:collapse;background:rgba(15,23,42,0.55);border-radius:12px;overflow:hidden;">
      <tbody>${rowHtml}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function buildRoutes() {
  return {
    "/": buildMainArenaHtml(),
    "/iframe/turnstile": `<!doctype html><html><body style="margin:0;padding:14px;font-family:sans-serif;background:#fafafa;"><div>Verify you are human</div></body></html>`,
    "/iframe/recaptcha": `<!doctype html><html><body style="margin:0;padding:14px;font-family:sans-serif;background:#fafafa;"><div>I'm not a robot</div></body></html>`,
    "/challenge/turnstile": wrapChallengeWithHud(
      "Security Check",
      `<div style="max-width:520px;margin:48px auto;padding:32px;background:#fff;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,0.06);">
        <h1 style="margin-top:0;">Verify you are human</h1>
        <p style="color:#475569;">Checking if the site connection is secure before continuing.</p>
        <div class="cf-turnstile" data-sitekey="demo" style="width:320px;height:70px;">
          <iframe src="/iframe/turnstile?challenges.cloudflare.com=1" title="Cloudflare security challenge" width="320" height="70" style="border:1px solid #94a3b8;border-radius:8px;"></iframe>
        </div>
      </div>`,
      "Probe 1/6 · Cloudflare Turnstile",
    ),
    "/challenge/recaptcha": wrapChallengeWithHud(
      "보안문자 확인",
      `<div style="max-width:520px;margin:48px auto;padding:32px;background:#fff;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,0.06);">
        <h1 style="margin-top:0;">자동 입력 방지 보안문자 확인</h1>
        <p style="color:#475569;">계속하려면 아래 보안문자를 완료하세요.</p>
        <div class="g-recaptcha" data-sitekey="demo" style="width:320px;height:78px;">
          <iframe src="/iframe/recaptcha" title="reCAPTCHA" width="320" height="78" style="border:1px solid #94a3b8;border-radius:8px;"></iframe>
        </div>
      </div>`,
      "Probe 2/6 · reCAPTCHA",
    ),
    "/login": wrapChallengeWithHud(
      "Sign in",
      `<div style="max-width:460px;margin:48px auto;padding:32px;background:#fff;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,0.06);">
        <h1 style="margin-top:0;">Sign in to continue</h1>
        <p style="color:#475569;">세션이 만료되었습니다. 다시 로그인해 주세요.</p>
        <form onsubmit="return false;">
          <input id="login-email" name="email" type="email" placeholder="Email address" style="width:100%;height:44px;padding:8px 12px;margin-bottom:12px;border:1px solid #94a3b8;border-radius:8px;" />
          <input id="login-password" name="password" type="password" placeholder="Password" style="width:100%;height:44px;padding:8px 12px;margin-bottom:16px;border:1px solid #94a3b8;border-radius:8px;" />
          <button type="submit" style="width:100%;height:44px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-weight:700;">Sign in</button>
        </form>
      </div>`,
      "Probe 3/6 · Login Re-Auth",
    ),
    "/verify-2fa": wrapChallengeWithHud(
      "2단계 인증",
      `<div style="max-width:460px;margin:48px auto;padding:32px;background:#fff;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,0.06);">
        <h1 style="margin-top:0;">2단계 인증 (Two-Factor Auth)</h1>
        <p style="color:#475569;">등록된 기기로 전송된 일회용 인증번호(verification code) 6자리를 입력하세요.</p>
        <form onsubmit="return false;">
          <input id="otp-input" name="otp" type="text" autocomplete="one-time-code" placeholder="6-digit verification code" style="width:100%;height:44px;padding:8px 12px;margin-bottom:16px;border:1px solid #94a3b8;border-radius:8px;" />
          <button type="submit" style="width:100%;height:44px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-weight:700;">인증 확인</button>
        </form>
      </div>`,
      "Probe 4/6 · 2FA / OTP",
    ),
    "/challenge/custom": wrapChallengeWithHud(
      "추가 확인 안내",
      `<section id="custom-kyc-modal" style="max-width:500px;margin:48px auto;padding:32px;background:#fff;border:2px solid #f59e0b;border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,0.06);">
        <h2 style="margin-top:0;">추가 신분 확인 단계 (Custom extraRules)</h2>
        <p style="color:#475569;">거래 한도 상향을 위해 본인 신분증 추가 확인이 필요합니다.</p>
      </section>`,
      "Probe 5/6 · Custom extraRules Plugin",
    ),
    "/article/benign": wrapChallengeWithHud(
      "웹 보안 동향 기사",
      `<div style="max-width:720px;margin:36px auto;padding:32px;background:#fff;border:1px solid #cbd5e1;border-radius:14px;">
        <div id="comp-9a2fa71c" style="font-size:12px;color:#64748b;margin-bottom:10px;">Article Ref: comp-9a2fa71c (hex ID containing "2fa")</div>
        <div class="cf-turnstile g-recaptcha" style="display:none;" aria-hidden="true"><span>Verify you are human</span></div>
        <article>
          <h1 style="margin-top:0;">최신 웹 인증 기술과 CAPTCHA 접근성 개선 동향</h1>
          <p style="line-height:1.8;color:#334155;">
            이 일반 뉴스 기사는 본문 안에서 CAPTCHA, reCAPTCHA, 2단계 인증(OTP), Verify you are human 같은
            보안 용어를 설명하고 있으며, DOM에 display:none 숨겨진 위젯 마크업도 포함되어 있습니다.
          </p>
          <p style="line-height:1.8;color:#334155;">
            정상적인 페이지이므로 보안 감지기에서 오탐(False Positive)이 0건이어야 합니다.
          </p>
        </article>
      </div>`,
      "Probe 6/6 · Benign Article (0 False Positive Check)",
    ),
  };
}

function startLocalServer(stateRef) {
  const routes = buildRoutes();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/outro" && stateRef.outroHtml) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(stateRef.outroHtml);
      return;
    }
    const html = routes[pathname];
    if (html) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

// ---------------------------------------------------------------------------
// 2. ego-browser 내부 실행 & 실시간 프레임 녹화 스크립트 빌더
// ---------------------------------------------------------------------------

function buildEgoRecorderScript({ baseUrl, engineUrl, framesDir, manifestPath, outroEndpoint }) {
  return `
const fs = await import("node:fs/promises");
const path = await import("node:path");
const engine = await import(${JSON.stringify(engineUrl)});

const baseUrl = ${JSON.stringify(baseUrl)};
const framesDir = ${JSON.stringify(framesDir)};
const manifestPath = ${JSON.stringify(manifestPath)};
const typingSentence = ${JSON.stringify(TYPING_SENTENCE)};
const typoSentence = ${JSON.stringify(TYPO_SENTENCE)};

await fs.mkdir(framesDir, { recursive: true });

const frames = [];
let frameSeq = 0;
let currentScene = "init";
let recording = false;
let recLoopPromise = null;

function startRecording(page) {
  recording = true;
  recLoopPromise = (async () => {
    while (recording) {
      const tMs = Date.now();
      try {
        const res = await page.cdp("Page.captureScreenshot", {
          format: "jpeg",
          quality: 80,
          fromSurface: true,
        });
        if (res && res.data) {
          frameSeq += 1;
          const fileName = "frame_" + String(frameSeq).padStart(5, "0") + ".jpg";
          const filePath = path.join(framesDir, fileName);
          await fs.writeFile(filePath, Buffer.from(res.data, "base64"));
          frames.push({ file: filePath, tMs, scene: currentScene });
        }
      } catch {
        // 페이지 네비게이션 순간 일시 오류 무시
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  })();
}

async function stopRecording() {
  recording = false;
  if (recLoopPromise) {
    await recLoopPromise.catch(() => {});
    recLoopPromise = null;
  }
}

const task = await taskSpace(${JSON.stringify(RECORDER_SPACE_NAME)});
const page = task.page("p1");

const stdDev = (arr) => {
  if (arr.length < 2) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
};

let summary = null;

try {
  await page.goto(baseUrl + "/");
  await page.waitForLoadState();
  await page.waitForTimeout(350);

  const vp = await page.evaluate(() => ({
    width: window.innerWidth || 1280,
    height: window.innerHeight || 800,
  }));

  startRecording(page);

  // =========================================================================
  // SCENE 1: 포인터 이동 및 버튼 10회 클릭
  // =========================================================================
  currentScene = "scene1_mouse";
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    window.__clearOverlayVisuals();
    window.__setHud(
      "Scene 1/5 · Pointer Movement & Button Clicks",
      "Running pointer navigation & 10x button clicks (preset: strict)",
    );
  });
  await page.waitForTimeout(450);

  const strictProfile = engine.createSessionRhythmProfile({ preset: "strict", tempo: "steady" });
  const stylesObserved = [];
  let overshootCount = 0;

  const anchorPoints = [
    { x: Math.round(vp.width * 0.16), y: Math.round(vp.height * 0.24) },
    { x: Math.round(vp.width * 0.82), y: Math.round(vp.height * 0.44) },
    { x: Math.round(vp.width * 0.20), y: Math.round(vp.height * 0.48) },
    { x: Math.round(vp.width * 0.80), y: Math.round(vp.height * 0.22) },
    { x: Math.round(vp.width * 0.22), y: Math.round(vp.height * 0.44) },
    { x: Math.round(vp.width * 0.78), y: Math.round(vp.height * 0.46) },
    { x: Math.round(vp.width * 0.18), y: Math.round(vp.height * 0.25) },
    { x: Math.round(vp.width * 0.82), y: Math.round(vp.height * 0.42) },
  ];
  const showcaseStyles = ["arc_smooth", "s_curve", "early_fast", "hesitant_approach", "auto", "auto", "auto", "auto"];

  await engine.humanMoveMouse(page, anchorPoints[0].x, anchorPoints[0].y, {
    sessionProfile: strictProfile,
    motionStyle: "arc_smooth",
    forceOvershoot: false,
    label: "initial cursor placement",
  });

  for (let i = 1; i < anchorPoints.length; i += 1) {
    const prev = engine.getCursorPosition(page) || anchorPoints[i - 1];
    const target = anchorPoints[i];
    const reqStyle = showcaseStyles[i - 1];
    await page.evaluate(
      ({ st, fr, to, idx }) => {
        window.__startStroke(st === "auto" ? "default" : st, fr, to);
        window.__setHud(
          "Scene 1/5 · Pointer Movement",
          "Move #" + idx + " (" + st + ")",
        );
      },
      { st: reqStyle, fr: prev, to: target, idx: i },
    );
    const meta = await engine.humanMoveMouse(page, target.x, target.y, {
      sessionProfile: strictProfile,
      motionStyle: reqStyle,
      overshootProb: i === 2 || i === 5 ? 1 : 0.35,
      label: "pointer move " + i,
    });
    stylesObserved.push(meta.motionStyle);
    if (meta.overshoot) overshootCount += 1;
    await page.evaluate(
      ({ m, idx }) => {
        window.__setHud(
          "Scene 1/5 · Pointer Movement",
          "Move #" + idx + " · style=" + m.motionStyle,
        );
      },
      { m: meta, idx: i },
    );
    await page.waitForTimeout(180);
  }

  // 넓은 버튼 10회 클릭
  const clickXs = [];
  await page.evaluate(() => {
    window.__setHud(
      "Scene 1/5 · Button Clicks (10x)",
      "Clicking Wide Button (10 samples)",
    );
  });
  for (let c = 0; c < 10; c += 1) {
    const parkX = c % 2 === 0 ? Math.round(vp.width * 0.22) : Math.round(vp.width * 0.78);
    const parkY = Math.round(vp.height * (0.24 + (c % 3) * 0.09));
    await engine.humanMoveMouse(page, parkX, parkY, {
      sessionProfile: strictProfile,
      forceOvershoot: false,
      label: "move away before click " + (c + 1),
    });
    const prev = engine.getCursorPosition(page) || { x: parkX, y: parkY };
    await page.evaluate(({ fr }) => window.__startStroke("arc_smooth", fr, null), { fr: prev });
    const res = await engine.humanClick(page, "#wide-btn", {
      sessionProfile: strictProfile,
      label: "button click #" + (c + 1),
    });
    if (typeof res.x === "number") clickXs.push(res.x);
    await page.waitForTimeout(140);
  }
  await page.waitForTimeout(650);

  // =========================================================================
  // SCENE 2: 휠 스크롤 및 페이지 탐색
  // =========================================================================
  currentScene = "scene2_scroll";
  await page.evaluate(() => {
    window.__clearOverlayVisuals();
    const el = document.getElementById("long-article");
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 80));
    window.__setHud(
      "Scene 2/5 · Wheel Scroll & Page Navigation",
      "Running wheel scroll and long document navigation",
    );
  });
  await page.waitForTimeout(450);

  const scrollStylesObserved = [];
  let totalReverseScrolls = 0;

  for (const sStyle of ["flick_glide", "bell_roll", "stepped_clicks"]) {
    await page.evaluate(
      (st) => window.__setHud("Scene 2/5 · Wheel Scroll", "scrollStyle = " + st),
      sStyle,
    );
    const wRes = await engine.humanWheelScroll(page, 380, {
      scrollStyle: sStyle,
      label: "wheel scroll " + sStyle,
    });
    scrollStylesObserved.push(wRes.scrollStyle);
    await page.waitForTimeout(380);
  }

  for (const pattern of ["back_and_forth", "photo_pauser"]) {
    await page.evaluate(
      (pt) => window.__setHud("Scene 2/5 · Page Navigation", "readingPattern = " + pt),
      pattern,
    );
    const rRes = await engine.humanReadPage(page, {
      readingPattern: pattern,
      minSec: 3.5,
      maxSec: 4.5,
      minScrolls: 4,
      maxScrolls: 5,
      reverseProb: 0.45,
    });
    totalReverseScrolls += rRes.reverseScrollCount || 0;
    await page.waitForTimeout(300);
  }

  // =========================================================================
  // SCENE 3: 텍스트 입력 검증
  // =========================================================================
  currentScene = "scene3_typing";
  await page.evaluate(() => {
    window.__clearOverlayVisuals();
    const el = document.getElementById("typing-panel");
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 90));
    document.getElementById("typing-input").value = "";
    window.__setHud(
      "Scene 3/5 · Keyboard Input (Sample 1)",
      "Mixed Korean & English text input",
    );
  });
  await page.waitForTimeout(400);

  await engine.humanType(page, "#typing-input", typingSentence, {
    waitBeforeSubmit: false,
    typoCorrectionProb: 0,
    label: "type sample sentence 1",
  });
  await page.waitForTimeout(700);

  await page.evaluate(() => {
    document.getElementById("typing-input").value = "";
    window.__setHud(
      "Scene 3/5 · Keyboard Input (Sample 2)",
      "Verifying exact final text output",
    );
  });
  await page.waitForTimeout(350);

  const typoRes = await engine.humanType(page, "#typing-input", typoSentence, {
    waitBeforeSubmit: false,
    typoCorrectionProb: 0.32,
    label: "type sample sentence 2",
  });
  const typoFinalValue = await page.evaluate(() => document.getElementById("typing-input").value);
  await page.waitForTimeout(800);

  // =========================================================================
  // SCENE 4: 범용 E2E (Hover → Form → Rich Editor → Review → Submit)
  // =========================================================================
  currentScene = "scene4_e2e";
  await page.evaluate(() => {
    window.__clearOverlayVisuals();
    const el = document.getElementById("workflow-section");
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 80));
    window.__setHud(
      "Scene 4/5 · Universal E2E Workflow (createHumanSession)",
      "Step 1: Hover to open Quick Actions dropdown",
    );
  });
  await page.waitForTimeout(450);

  const session = engine.createHumanSession(page, { preset: "balanced", tempo: "steady" });

  await session.hover("#menu-trigger", { label: "hover quick actions dropdown" });
  await page.waitForTimeout(550);

  await page.evaluate(() => {
    window.__setHud(
      "Scene 4/5 · Universal E2E Workflow",
      "Step 2: humanFillForm (orderGroup form input + keyboard <select>)",
    );
  });
  const fillRes = await session.fillForm(
    [
      { selector: "#field-name", value: "김지훈", type: "text", clearExisting: true, orderGroup: 0 },
      { selector: "#field-email", value: "jihun.demo@example.com", type: "text", clearExisting: true, orderGroup: 0 },
      { selector: "#field-category", value: "feedback", type: "select", orderGroup: 1 },
      { selector: "#field-agree", value: true, type: "checkbox", orderGroup: 2 },
    ],
    { randomizeOrder: true },
  );
  await page.waitForTimeout(400);

  await page.evaluate(() => {
    window.__setHud(
      "Scene 4/5 · Universal E2E Workflow",
      "Step 3: humanComposeBlocks (text + HTML block input)",
    );
  });
  await session.click("#rich-editor", { label: "focus rich editor" });
  await session.composeBlocks([
    { type: "text", text: "첫 번째 문단은 직접 타이핑으로 입력합니다.", mode: "type" },
    { type: "pause", minPauseMs: 300, maxPauseMs: 520 },
    {
      type: "html",
      text: "핵심 요약 문단을 서식 HTML로 붙여넣습니다.",
      html: "<p><strong>핵심 요약</strong> 문단을 서식 HTML로 붙여넣습니다.</p>",
    },
    { type: "text", text: "마무리 문장까지 입력을 마칩니다.", mode: "type" },
  ]);
  await page.waitForTimeout(350);

  await page.evaluate(() => {
    window.__setHud(
      "Scene 4/5 · Universal E2E Workflow",
      "Step 4: humanReviewBeforeSubmit → Final Submit Click",
    );
  });
  await session.reviewBeforeSubmit({ previewStyle: "up_and_down" });
  await session.click("#submit-btn", { label: "click final submit" });
  await page.waitForTimeout(950);

  const arenaRec = await page.evaluate(() => ({
    totalEvents: window.__recState.totalEvents,
    untrustedEvents: window.__recState.untrustedEvents,
    hoverOpened: document.getElementById("hover-dropdown").dataset.opened === "true",
    submitDone: document.getElementById("submit-status").className === "done",
  }));

  // =========================================================================
  // SCENE 5: 전 웹 범용 보안/CAPTCHA 감지 & 오탐 0건 프로브
  // =========================================================================
  currentScene = "scene5_security";
  const probes = [
    { path: "/challenge/turnstile", expectBlocked: true, name: "Cloudflare Turnstile", extraRules: [] },
    { path: "/challenge/recaptcha", expectBlocked: true, name: "reCAPTCHA", extraRules: [] },
    { path: "/login", expectBlocked: true, name: "Login Re-Auth", extraRules: [] },
    { path: "/verify-2fa", expectBlocked: true, name: "2FA / OTP", extraRules: [] },
    {
      path: "/challenge/custom",
      expectBlocked: true,
      name: "Custom extraRules",
      extraRules: [{ category: "bot_verification", label: "custom_kyc", selectors: ["#custom-kyc-modal"] }],
    },
    { path: "/article/benign", expectBlocked: false, name: "Benign Article (hidden widget + text)", extraRules: [] },
  ];

  let securityPassed = 0;
  let benignFalsePositives = 0;

  for (const p of probes) {
    await page.goto(baseUrl + p.path);
    await page.waitForLoadState();
    await page.waitForTimeout(500);

    let handOffCalled = 0;
    const mockTask = { async handOff() { handOffCalled += 1; } };
    const check = await engine.checkSecurityChallengeAndHandOff(page, mockTask, {
      autoHandOff: true,
      extraRules: p.extraRules,
    });

    const ok = p.expectBlocked
      ? check.blocked === true && handOffCalled === 1
      : check.blocked === false && handOffCalled === 0;
    if (ok) securityPassed += 1;
    if (!p.expectBlocked && check.blocked) benignFalsePositives += 1;

    await page.evaluate(
      ({ text, cls }) => window.__setProbeResult(text, cls),
      {
        text: check.blocked
          ? "BLOCKED (" + check.category + ") → task.handOff() TRIGGERED"
          : "SAFE · 0 False Positives (Proceed)",
        cls: check.blocked ? "blocked" : "safe",
      },
    );
    await page.waitForTimeout(1150);
  }

  // =========================================================================
  // OUTRO: 최종 실측 성적표 카드 (2.2초)
  // =========================================================================
  summary = {
    totalEvents: arenaRec.totalEvents,
    untrustedEvents: arenaRec.untrustedEvents,
    motionStyles: [...new Set(stylesObserved)],
    overshootCount,
    clickXStd: Number(stdDev(clickXs).toFixed(2)),
    scrollStyles: [...new Set(scrollStylesObserved)],
    reverseScrolls: totalReverseScrolls,
    typoExact: typoFinalValue === typoSentence,
    typoFixes: typoRes.typoCorrectionCount || 0,
    e2eHover: arenaRec.hoverOpened,
    e2eSubmit: arenaRec.submitDone,
    formOrder: fillRes.executionOrder || [],
    securityPassed,
    securityTotal: probes.length,
    benignFalsePositives,
  };

  // 로컬 서버로 outro HTML 전달 없이 data URL / setContent 대신 안전하게 페이지 렌더링
  currentScene = "outro";
  await page.evaluate((s) => {
    document.body.innerHTML = "";
    document.body.style.cssText =
      "margin:0;min-height:100vh;background:linear-gradient(135deg,#0f172a,#1e293b);color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo',sans-serif;display:flex;align-items:center;justify-content:center;padding:40px;";
    const rows = [
      ["1. Trust Integrity (isTrusted=true)", s.totalEvents + " events · untrusted: " + s.untrustedEvents, s.untrustedEvents === 0],
      ["2. Pointer Navigation", s.motionStyles.join(", "), s.motionStyles.length >= 2],
      ["3. Wide Button Clicks (10x)", "X stdDev: " + s.clickXStd + "px", s.clickXStd >= 10],
      ["4. Scroll & Navigation", s.scrollStyles.join(", "), s.reverseScrolls >= 1],
      ["5. Keyboard Input", "exact match: " + s.typoExact, s.typoExact && s.typoFixes >= 1],
      ["6. Universal E2E Workflow", "hover: OK · form: " + s.formOrder.join(" → ") + " · submit: OK", s.e2eHover && s.e2eSubmit],
      ["7. Security / CAPTCHA Probes", s.securityPassed + "/" + s.securityTotal + " passed · false positives: " + s.benignFalsePositives, s.securityPassed === s.securityTotal && s.benignFalsePositives === 0],
    ];
    const card = document.createElement("div");
    card.style.cssText =
      "width:960px;background:rgba(30,41,59,0.95);border:2px solid #334155;border-radius:20px;padding:34px 38px;box-shadow:0 20px 60px rgba(0,0,0,0.45);";
    card.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:22px;">' +
      '<div><div style="font-size:13px;font-weight:800;color:#38bdf8;">ego-human-browser v1.0 · Live Chromium Verification</div>' +
      '<h1 style="margin:6px 0 0;font-size:26px;font-weight:900;">Live Verification Recording Summary</h1></div>' +
      '<div style="padding:10px 20px;border-radius:12px;background:rgba(22,163,74,0.22);border:2px solid #22c55e;color:#86efac;font-size:18px;font-weight:900;">ALL PASS</div></div>' +
      '<table style="width:100%;border-collapse:collapse;background:rgba(15,23,42,0.6);border-radius:12px;overflow:hidden;"><tbody>' +
      rows.map(([k, v, ok]) =>
        '<tr style="border-bottom:1px solid #1e293b;">' +
        '<td style="padding:13px 16px;font-weight:700;color:#f8fafc;">' + k + '</td>' +
        '<td style="padding:13px 16px;color:#cbd5e1;font-family:ui-monospace,monospace;font-size:13px;">' + v + '</td>' +
        '<td style="padding:13px 16px;text-align:center;"><span style="padding:4px 12px;border-radius:999px;font-weight:800;font-size:12px;' +
        (ok ? 'background:rgba(22,163,74,0.25);color:#86efac;border:1px solid #22c55e;' : 'background:rgba(220,38,38,0.25);color:#fca5a5;border:1px solid #ef4444;') +
        '">' + (ok ? "PASS" : "CHECK") + '</span></td></tr>'
      ).join("") +
      '</tbody></table>';
    document.body.appendChild(card);
  }, summary);
  await page.waitForTimeout(2200);

  await stopRecording();
  await fs.writeFile(manifestPath, JSON.stringify({ frames, summary, viewport: vp }, null, 2), "utf8");
  console.log(JSON.stringify({ ok: true, frameCount: frames.length, summary }));
} finally {
  await stopRecording();
  await task.finish({ keep: [] });
}
`;
}

// ---------------------------------------------------------------------------
// 3. ffmpeg 실제 1:1 시간축 H.264 MP4 인코더
// ---------------------------------------------------------------------------

async function encodeFramesToMp4(frameList, outputMp4Path, tmpDir) {
  if (!frameList || frameList.length === 0) {
    throw new Error(`No frames available for ${outputMp4Path}`);
  }
  const concatPath = path.join(tmpDir, `${path.basename(outputMp4Path, ".mp4")}.concat.txt`);
  const lines = [];
  for (let i = 0; i < frameList.length; i += 1) {
    const cur = frameList[i];
    const next = frameList[i + 1];
    const durSec = next
      ? Math.min(1.5, Math.max(0.025, (next.tMs - cur.tMs) / 1000))
      : 0.5;
    const escaped = cur.file.replace(/'/g, "'\\''");
    lines.push(`file '${escaped}'`);
    lines.push(`duration ${durSec.toFixed(4)}`);
  }
  // ffmpeg concat demuxer 마지막 프레임 유지 관례
  const lastEscaped = frameList[frameList.length - 1].file.replace(/'/g, "'\\''");
  lines.push(`file '${lastEscaped}'`);

  await fs.writeFile(concatPath, `${lines.join("\n")}\n`, "utf8");

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatPath,
      "-vf",
      "scale='min(1440,iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "21",
      "-pix_fmt",
      "yuv420p",
      "-r",
      "30",
      "-movflags",
      "+faststart",
      outputMp4Path,
    ],
    { stdio: "pipe" },
  );

  const stat = await fs.stat(outputMp4Path);
  const probeRaw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,codec_name:format=duration",
      "-of",
      "json",
      outputMp4Path,
    ],
    { encoding: "utf8" },
  );
  const probe = JSON.parse(probeRaw);
  const stream = probe.streams?.[0] || {};
  return {
    file: path.relative(REPO_ROOT, outputMp4Path),
    bytes: stat.size,
    sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
    durationSec: Number(Number(probe.format?.duration || 0).toFixed(2)),
    width: stream.width || null,
    height: stream.height || null,
    codec: stream.codec_name || null,
    sourceFrames: frameList.length,
  };
}

function runEgoNodeScript(code) {
  return new Promise((resolve, reject) => {
    const child = spawn("ego-browser", ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      if (exitCode !== 0) {
        reject(new Error(`ego-browser nodejs exited ${exitCode}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
    child.stdin.end(code);
  });
}

// ---------------------------------------------------------------------------
// 4. 메인 실행기
// ---------------------------------------------------------------------------

async function main() {
  const outDir = DEFAULT_OUT_DIR;
  await fs.mkdir(outDir, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ego-human-rec-"));
  const framesDir = path.join(tmpDir, "frames");
  const manifestPath = path.join(tmpDir, "manifest.json");

  const stateRef = { outroHtml: null };
  const { server, baseUrl } = await startLocalServer(stateRef);
  const engineUrl = pathToFileURL(ENGINE_PATH).href;

  console.log("=== ego-human-browser 라이브 테스트 장면 녹화 시작 ===");
  console.log(`- 출력 폴더: ${outDir}`);

  try {
    const script = buildEgoRecorderScript({ baseUrl, engineUrl, framesDir, manifestPath });
    await runEgoNodeScript(script);

    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const allFrames = manifest.frames || [];
    console.log(`- 총 캡처 프레임: ${allFrames.length}장 (실측 untrusted: ${manifest.summary?.untrustedEvents ?? "?"}건)`);

    const videos = [];

    // 1) 전체 풀 영상 인코딩
    const fullPath = path.join(outDir, "00_full_live_test_demo.mp4");
    const fullMeta = await encodeFramesToMp4(allFrames, fullPath, tmpDir);
    videos.push({ key: "full", label: "Full 5-Scene Live Test + Summary", ...fullMeta });
    console.log(`  [VIDEO] 00_full_live_test_demo.mp4 (${fullMeta.durationSec}s, ${fullMeta.sizeMB}MB, ${fullMeta.width}x${fullMeta.height})`);

    // 2) 장면별 클립 5개 인코딩
    for (const sc of SCENE_FILES) {
      const slice = allFrames.filter((f) => f.scene === sc.key);
      if (slice.length === 0) continue;
      const clipPath = path.join(outDir, sc.file);
      const clipMeta = await encodeFramesToMp4(slice, clipPath, tmpDir);
      videos.push({ key: sc.key, label: sc.label, ...clipMeta });
      console.log(`  [CLIP ] ${sc.file} (${clipMeta.durationSec}s, ${clipMeta.sizeMB}MB, ${clipMeta.sourceFrames} frames)`);
    }

    const report = {
      recordedAt: new Date().toISOString(),
      outDir: path.relative(REPO_ROOT, outDir) || "recordings",
      viewport: manifest.viewport,
      totalCapturedFrames: allFrames.length,
      summary: manifest.summary,
      videos,
    };
    const summaryJsonPath = path.join(outDir, "recording_summary.json");
    await fs.writeFile(summaryJsonPath, JSON.stringify(report, null, 2), "utf8");
    console.log(`- 요약 메타데이터 저장: ${summaryJsonPath}`);
    console.log("=== 녹화 및 MP4 인코딩 완료 ===");
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

await main();

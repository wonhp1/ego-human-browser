/**
 * test_engine.mjs
 *
 * ego_human_browser.mjs (v1.0)
 * Export 계약·정적 위생·프리셋·인터랙션 API·보안 감지·세션 래퍼 검증 스크립트.
 * 실행: node ".agents/skills/ego-human-browser/scripts/test_engine.mjs"
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";

import * as engine from "./ego_human_browser.mjs";

const {
  BEHAVIOR_PRESETS,
  createSessionRhythmProfile,
  randomInt,
  randomWait,
  shuffleArray,
  getCursorPosition,
  resetCursorPosition,
  humanMoveMouse,
  humanClick,
  humanHover,
  humanWheelScroll,
  humanReadPage,
  humanType,
  humanFillForm,
  humanComposeBlocks,
  humanReviewBeforeSubmit,
  humanCooldown,
  randomScheduleJitter,
  captureRegionWithJitter,
  checkSecurityChallengeAndHandOff,
  createHumanSession,
} = engine;

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_PATH = path.join(__dirname, "ego_human_browser.mjs");

const results = [];

function mean(arr) {
  return arr.reduce((acc, v) => acc + v, 0) / Math.max(1, arr.length);
}

function stdDev(arr) {
  if (arr.length <= 1) return 0;
  const m = mean(arr);
  const variance = arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / arr.length;
  return Math.sqrt(variance);
}

function coefficientOfVariation(arr) {
  const m = mean(arr);
  if (m === 0) return 0;
  return stdDev(arr) / m;
}

async function runTest(name, fn) {
  const started = Date.now();
  try {
    await fn();
    const ms = Date.now() - started;
    results.push({ name, ok: true, ms });
    console.log(`  [PASS] ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - started;
    results.push({ name, ok: false, ms, err });
    console.error(`  [FAIL] ${name} (${ms}ms)\n    ${err?.stack || err}`);
  }
}

/**
 * 실제 page.evaluate 콜백을 vm 컨텍스트에서 실행할 수 있는 경량 가상 DOM/Window 환경 생성기.
 */
function createVirtualPage({
  url = "https://example.com/articles/web-automation-guide",
  title = "Web Guide",
  viewport = { width: 1280, height: 800 },
  scrollY = 0,
  scrollHeight = 2800,
  elements = {},
  obscuredSelectors = new Set(),
  bodyInnerText = "",
  articleInnerText = "",
  hasArticle = false,
  scriptInnerText = "",
  supportSelectOption = true,
  onScreenshot,
} = {}) {
  const state = {
    url,
    scrollY,
    syntheticClicks: 0,
    calls: [],
    typedChunks: [],
    backspaceCount: 0,
    pastedItems: [],
    selectedOptions: [],
  };

  function makeElement(sel, cfg) {
    const el = {
      _sel: sel,
      _cfg: cfg,
      id: cfg.id ?? "",
      checked: cfg.checked,
      getBoundingClientRect() {
        const top = cfg.docTop - state.scrollY;
        return {
          left: cfg.left,
          top,
          right: cfg.left + cfg.width,
          bottom: top + cfg.height,
          width: cfg.width,
          height: cfg.height,
        };
      },
      contains(other) {
        return other === el;
      },
      click() {
        state.syntheticClicks += 1;
        throw new Error(`FORBIDDEN synthetic DOM click invoked on ${sel}`);
      },
      dispatchEvent() {
        state.syntheticClicks += 1;
        throw new Error(`FORBIDDEN synthetic dispatchEvent invoked on ${sel}`);
      },
    };
    return el;
  }

  function buildVmGlobals() {
    const elInstances = new Map();
    for (const [sel, cfg] of Object.entries(elements)) {
      elInstances.set(sel, makeElement(sel, cfg));
    }

    const combinedRawText = [bodyInnerText, articleInnerText, scriptInnerText]
      .filter(Boolean)
      .join("\n");

    const fakeBody = {
      innerText: [bodyInnerText, articleInnerText].filter(Boolean).join("\n"),
      textContent: combinedRawText,
      cloneNode() {
        let strippedArticle = false;
        let strippedScript = false;
        return {
          querySelectorAll(selList) {
            return [
              {
                remove() {
                  if (selList.includes("article")) strippedArticle = true;
                  if (selList.includes("script")) strippedScript = true;
                },
              },
            ];
          },
          get textContent() {
            const parts = [];
            if (bodyInnerText) parts.push(bodyInnerText);
            if (!strippedArticle && articleInnerText) parts.push(articleInnerText);
            if (!strippedScript && scriptInnerText) parts.push(scriptInnerText);
            return parts.join("\n");
          },
          get innerText() {
            return this.textContent;
          },
        };
      },
    };

    const fakeDoc = {
      title,
      body: fakeBody,
      documentElement: {
        clientWidth: viewport.width,
        clientHeight: viewport.height,
        scrollHeight,
      },
      querySelector(sel) {
        if (sel.includes("article")) {
          return hasArticle || Boolean(articleInnerText) ? { _article: true } : null;
        }
        return elInstances.get(sel) || null;
      },
      querySelectorAll(sel) {
        if (sel === "iframe") {
          const iframes = [];
          for (const [k, v] of elInstances.entries()) {
            if (k.startsWith("iframe")) iframes.push(v);
          }
          return iframes;
        }
        if (sel.includes(",")) {
          const matched = [];
          for (const part of sel.split(",").map((s) => s.trim())) {
            const hit = elInstances.get(part);
            if (hit && !matched.includes(hit)) matched.push(hit);
          }
          return matched;
        }
        const hit = elInstances.get(sel);
        return hit ? [hit] : [];
      },
      elementFromPoint(x, y) {
        for (const [sel, el] of elInstances.entries()) {
          const cfg = el._cfg || {};
          if (cfg.display === "none" || cfg.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            if (obscuredSelectors.has(sel)) {
              return { _overlay: true, contains: () => false };
            }
            return el;
          }
        }
        return null;
      },
    };

    const fakeWindow = {
      innerWidth: viewport.width,
      innerHeight: viewport.height,
      get scrollY() {
        return state.scrollY;
      },
      getComputedStyle(el) {
        const cfg = el?._cfg || {};
        return {
          display: cfg.display || "block",
          visibility: cfg.visibility || "visible",
          opacity: cfg.opacity || "1",
        };
      },
    };

    fakeDoc.defaultView = fakeWindow;
    for (const el of elInstances.values()) {
      el.ownerDocument = fakeDoc;
    }

    return { window: fakeWindow, document: fakeDoc };
  }

  const page = {
    async url() {
      return state.url;
    },
    async waitForSelector(selector, opts) {
      assert.equal("label" in (opts || {}), false, "waitForSelector must not receive label");
      state.calls.push({ api: "page.waitForSelector", selector, opts });
    },
    async click(selector, opts = {}) {
      state.calls.push({ api: "page.click", selector, opts, isTrusted: true });
    },
    async hover(selector, opts = {}) {
      state.calls.push({ api: "page.hover", selector, opts, isTrusted: true });
    },
    async evaluate(fn, arg) {
      state.calls.push({ api: "page.evaluate", arg });
      const sandbox = buildVmGlobals();
      const wrapped = `(${fn.toString()})(arg)`;
      return vm.runInNewContext(wrapped, { ...sandbox, arg });
    },
    mouse: {
      async move(x, y, opts = {}) {
        state.calls.push({ api: "page.mouse.move", x, y, opts });
      },
      async click(x, y, opts = {}) {
        state.calls.push({ api: "page.mouse.click", x, y, opts, isTrusted: true });
      },
      async wheel(dx, dy, opts = {}) {
        const maxScroll = Math.max(0, scrollHeight - viewport.height);
        state.scrollY = Math.min(Math.max(0, state.scrollY + dy), maxScroll);
        state.calls.push({ api: "page.mouse.wheel", dx, dy, opts, newScrollY: state.scrollY });
      },
    },
    keyboard: {
      async type(ch, opts = {}) {
        assert.equal("label" in (opts || {}), false, "keyboard.type must not receive label");
        state.calls.push({ api: "page.keyboard.type", ch, opts });
        state.typedChunks.push(ch);
      },
      async insertText(ch, ...extra) {
        assert.equal(extra.length, 0, "keyboard.insertText takes only text arg (no label)");
        state.calls.push({ api: "page.keyboard.insertText", ch });
        state.typedChunks.push(ch);
      },
      async press(chord, opts = {}) {
        assert.equal("label" in (opts || {}), false, "keyboard.press must not receive label");
        state.calls.push({ api: "page.keyboard.press", chord, opts });
        if (chord === "Enter") {
          state.typedChunks.push("\n");
        } else if (chord === "Backspace") {
          state.backspaceCount += 1;
          if (state.typedChunks.length > 0) {
            state.typedChunks.pop();
          }
        }
      },
      async paste(content, ...extra) {
        assert.equal(extra.length, 0, "keyboard.paste must not receive label");
        state.calls.push({ api: "page.keyboard.paste", content });
        state.pastedItems.push(content);
      },
    },
    async screenshot(opts = {}) {
      assert.equal("label" in (opts || {}), false, "page.screenshot must not receive label");
      state.calls.push({ api: "page.screenshot", opts });
      if (typeof onScreenshot === "function") {
        await onScreenshot(opts);
      }
      return opts.path;
    },
  };

  if (supportSelectOption) {
    page.selectOption = async (selector, value, ...extra) => {
      assert.equal(extra.length, 0, "selectOption must not receive extra cursor label options");
      state.calls.push({ api: "page.selectOption", selector, value });
      state.selectedOptions.push({ selector, value });
    };
  }

  return { page, state };
}

console.log("=== ego_human_browser.mjs (v1.0) 엔진·계약 검증 시작 ===");

// 1. Export 시그니처 & BEHAVIOR_PRESETS 검증
await runTest("1. Export 계약 & BEHAVIOR_PRESETS(strict/balanced/fast) 검증", async () => {
  assert.equal(typeof BEHAVIOR_PRESETS, "object");
  assert.equal(Object.isFrozen(BEHAVIOR_PRESETS), true);
  assert.deepEqual(Object.keys(BEHAVIOR_PRESETS).sort(), ["balanced", "fast", "strict"]);

  for (const key of ["strict", "balanced", "fast"]) {
    const p = BEHAVIOR_PRESETS[key];
    assert.equal(Object.isFrozen(p), true, `Preset ${key} must be frozen`);
    assert.equal(Object.isFrozen(p.curveStrength), true, `Preset ${key}.curveStrength must be frozen`);
    assert.equal(p.name, key);
  }

  assert.deepEqual(BEHAVIOR_PRESETS.strict.curveStrength, [0.1, 0.24]);
  assert.equal(BEHAVIOR_PRESETS.strict.overshootProb, 0.3);
  assert.equal(BEHAVIOR_PRESETS.strict.reverseScrollProb, 0.25);
  assert.equal(BEHAVIOR_PRESETS.strict.typoCorrectionProb, 0.025);
  assert.equal(BEHAVIOR_PRESETS.strict.longPauseProb, 0.16);
  assert.equal(BEHAVIOR_PRESETS.strict.cooldownLongTailProb, 0.18);
  assert.equal(BEHAVIOR_PRESETS.strict.speedMultiplier, 1.0);

  assert.deepEqual(BEHAVIOR_PRESETS.balanced.curveStrength, [0.08, 0.2]);
  assert.equal(BEHAVIOR_PRESETS.balanced.overshootProb, 0.18);
  assert.equal(BEHAVIOR_PRESETS.balanced.reverseScrollProb, 0.18);
  assert.equal(BEHAVIOR_PRESETS.balanced.typoCorrectionProb, 0.015);
  assert.equal(BEHAVIOR_PRESETS.balanced.longPauseProb, 0.1);
  assert.equal(BEHAVIOR_PRESETS.balanced.cooldownLongTailProb, 0.12);
  assert.ok(BEHAVIOR_PRESETS.balanced.speedMultiplier > 0.7 && BEHAVIOR_PRESETS.balanced.speedMultiplier < 1.0);

  assert.deepEqual(BEHAVIOR_PRESETS.fast.curveStrength, [0.05, 0.12]);
  assert.equal(BEHAVIOR_PRESETS.fast.overshootProb, 0);
  assert.equal(BEHAVIOR_PRESETS.fast.reverseScrollProb, 0);
  assert.equal(BEHAVIOR_PRESETS.fast.typoCorrectionProb, 0);
  assert.equal(BEHAVIOR_PRESETS.fast.longPauseProb, 0);
  assert.equal(BEHAVIOR_PRESETS.fast.cooldownLongTailProb, 0);
  assert.ok(BEHAVIOR_PRESETS.fast.speedMultiplier < BEHAVIOR_PRESETS.balanced.speedMultiplier);

  const requiredFns = [
    "createSessionRhythmProfile",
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
    "createHumanSession",
  ];
  for (const fnName of requiredFns) {
    assert.equal(typeof engine[fnName], "function", `Missing export function: ${fnName}`);
  }
});

// 2. 정적 감사: Playwright 미지원 API 0건, synthetic DOM 이벤트 0건, 도메인 중립성 100%
await runTest("2. 정적 감사: Playwright 미지원 API 0건 · synthetic DOM 0건 · 도메인 중립성 100%", async () => {
  const src = await fs.readFile(ENGINE_PATH, "utf8");

  const forbiddenPlaywrightPatterns = [
    /\.\s*locator\s*\(/,
    /\.\s*getByRole\s*\(/,
    /\.\s*getByText\s*\(/,
    /\.\s*getByLabel\s*\(/,
    /\.\s*getByPlaceholder\s*\(/,
    /\.\s*setViewportSize\s*\(/,
    /\.\s*context\s*\(/,
    /\.\s*frameLocator\s*\(/,
    /\.\s*mainFrame\s*\(/,
    /\bdispatchEvent\s*\(/,
  ];
  for (const pat of forbiddenPlaywrightPatterns) {
    assert.equal(pat.test(src), false, `Forbidden pattern found: ${pat}`);
  }

  const clickCalls = [...src.matchAll(/([A-Za-z0-9_.$]+)\.click\s*\(/g)].map((m) => m[1]);
  assert.ok(clickCalls.length >= 2, "Expected page.click and page.mouse.click calls");
  for (const receiver of clickCalls) {
    assert.ok(
      receiver === "page" || receiver === "page.mouse",
      `Unexpected .click() receiver (must only be page or page.mouse): ${receiver}`,
    );
  }

  const hoverCalls = [...src.matchAll(/([A-Za-z0-9_.$]+)\.hover\s*\(/g)].map((m) => m[1]);
  assert.ok(hoverCalls.length >= 1, "Expected page.hover fallback call");
  for (const receiver of hoverCalls) {
    assert.equal(receiver, "page", `Unexpected .hover() receiver: ${receiver}`);
  }

  // 개인 경로 및 특정 사이트 전용 토큰 잔재 0건 검증
  assert.equal(/\/Users\/|C:\\Users\\/i.test(src), false, "Personal user path found in engine");
  const domainSpecificTokens = [
    "na" + "ver",
    "nid" + "login",
    "PostWrite" + "Form",
    "se-main-" + "container",
    "Smart" + "Editor",
    "brand" + "connect",
    "서로" + "이웃",
    "이웃" + "소통",
  ];
  for (const token of domainSpecificTokens) {
    assert.equal(
      src.toLowerCase().includes(token.toLowerCase()),
      false,
      `Domain-specific leftover token detected in ego_human_browser.mjs: ${token}`,
    );
  }
});

// 3. shuffleArray & createSessionRhythmProfile 검증
await runTest("3. shuffleArray & createSessionRhythmProfile 검증", async () => {
  const orig = [1, 2, 3, 4, 5];
  const snapshot = [...orig];
  const perms = new Set();
  for (let i = 0; i < 60; i += 1) {
    const out = shuffleArray(orig);
    assert.deepEqual(orig, snapshot, "shuffleArray must not mutate original array");
    assert.notEqual(out, orig, "shuffleArray must return a new array");
    assert.deepEqual([...out].sort((a, b) => a - b), snapshot);
    perms.add(out.join(","));
  }
  assert.ok(perms.size >= 20, `Expected >=20 distinct permutations, got ${perms.size}`);
  assert.throws(() => shuffleArray("invalid"), TypeError);

  // 기본 balanced 40회 생성 검증
  const tempos = new Set();
  const previewHints = new Set();
  const mouseScales = [];
  const typingScales = [];
  for (let i = 0; i < 40; i += 1) {
    const p = createSessionRhythmProfile();
    assert.equal(p.preset, "balanced");
    tempos.add(p.tempo);
    previewHints.add(p.previewStyleHint);
    mouseScales.push(p.mouseSpeedScale);
    typingScales.push(p.typingSpeedScale);
    assert.deepEqual(p.curveStrength, [0.08, 0.2]);
    assert.ok(Number.isFinite(p.cooldownLongTailProb));
    assert.ok(!Number.isNaN(Date.parse(p.createdAt)));
  }
  assert.ok(tempos.size >= 3, `Expected >=3 tempos in 40 profiles, got ${[...tempos]}`);
  assert.ok(previewHints.size >= 3, `Expected >=3 previewStyleHints, got ${[...previewHints]}`);
  assert.ok(stdDev(mouseScales) > 0.05, `mouseSpeedScale std <= 0.05: ${stdDev(mouseScales)}`);
  assert.ok(stdDev(typingScales) > 0.05, `typingSpeedScale std <= 0.05: ${stdDev(typingScales)}`);

  // 프리셋별 파라미터 범위 비교 검증
  for (const tempo of ["brisk", "steady", "relaxed", "distracted"]) {
    const s = createSessionRhythmProfile({ preset: "strict", tempo });
    const b = createSessionRhythmProfile({ preset: "balanced", tempo });
    const f = createSessionRhythmProfile({ preset: "fast", tempo });

    assert.ok(s.mouseSpeedScale > b.mouseSpeedScale && b.mouseSpeedScale > f.mouseSpeedScale);
    assert.ok(s.typingSpeedScale > b.typingSpeedScale && b.typingSpeedScale > f.typingSpeedScale);
    assert.ok(s.dwellScale > b.dwellScale && b.dwellScale > f.dwellScale);
    assert.ok(s.pauseScale > b.pauseScale && b.pauseScale > f.pauseScale);
    assert.ok(s.overshootProb > b.overshootProb && b.overshootProb > f.overshootProb);
    assert.ok(s.reverseScrollProb > b.reverseScrollProb && b.reverseScrollProb > f.reverseScrollProb);
    assert.ok(s.typoCorrectionProb > b.typoCorrectionProb && b.typoCorrectionProb > f.typoCorrectionProb);
    assert.ok(s.longPauseProb > b.longPauseProb && b.longPauseProb > f.longPauseProb);
    assert.ok(
      s.cooldownLongTailProb > b.cooldownLongTailProb &&
        b.cooldownLongTailProb > f.cooldownLongTailProb,
    );
    assert.equal(f.overshootProb, 0);
    assert.equal(f.reverseScrollProb, 0);
    assert.equal(f.typoCorrectionProb, 0);
    assert.equal(f.longPauseProb, 0);
    assert.equal(f.cooldownLongTailProb, 0);
  }

  // 오버라이드 & 에러 검증
  const custom = createSessionRhythmProfile({
    preset: "strict",
    tempo: "random",
    mouseSpeedScale: 1.07,
    curveStrength: [0.12, 0.22],
  });
  assert.equal(custom.mouseSpeedScale, 1.07);
  assert.deepEqual(custom.curveStrength, [0.12, 0.22]);
  assert.throws(() => createSessionRhythmProfile({ preset: "turbo" }), RangeError);
  assert.throws(() => createSessionRhythmProfile({ tempo: "sleepy" }), RangeError);
});

// 4. humanMoveMouse 검증
await runTest("4. humanMoveMouse: 커서 추적·이동 경로·속도·프리셋 검증", async () => {
  const { page, state } = createVirtualPage();
  assert.equal(getCursorPosition(page), null);

  const initMove = await humanMoveMouse(page, 820, 460, {
    label: "initial pointer move",
    dryRun: true,
    forceOvershoot: false,
  });
  assert.ok(initMove.from.x >= 0 && initMove.from.x <= 1280);
  assert.ok(initMove.from.y >= 0 && initMove.from.y <= 800);
  assert.deepEqual(getCursorPosition(page), { x: 820, y: 460 });

  const moveCalls = state.calls.filter((c) => c.api === "page.mouse.move");
  assert.equal(moveCalls.length, initMove.steps);
  for (let i = 0; i < moveCalls.length; i += 1) {
    assert.equal(moveCalls[i].opts.steps, 1);
    if (i < moveCalls.length - 1) {
      assert.equal("label" in moveCalls[i].opts, false);
    } else {
      assert.equal(moveCalls[i].opts.label, "initial pointer move");
    }
  }

  assert.deepEqual(resetCursorPosition(page, { x: 120, y: 140 }), { x: 120, y: 140 });
  assert.deepEqual(getCursorPosition(page), { x: 120, y: 140 });
  assert.equal(resetCursorPosition(page), null);
  assert.equal(getCursorPosition(page), null);

  const pairs = [
    [{ x: 110, y: 120 }, { x: 960, y: 620 }],
    [{ x: 1050, y: 140 }, { x: 180, y: 610 }],
    [{ x: 200, y: 30 }, { x: 860, y: 45 }],
    [{ x: 160, y: 680 }, { x: 740, y: 220 }],
    [{ x: 900, y: 690 }, { x: 320, y: 190 }],
  ];
  let curvedCount = 0;
  let decelCount = 0;
  let cvPassCount = 0;
  const seenStyles = new Set();

  for (let i = 0; i < 36; i += 1) {
    const [fromPt, toPt] = pairs[i % pairs.length];
    const ctx = createVirtualPage();
    resetCursorPosition(ctx.page, fromPt);
    const res = await humanMoveMouse(ctx.page, toPt.x, toPt.y, {
      dryRun: true,
      forceOvershoot: false,
    });
    seenStyles.add(res.motionStyle);
    assert.deepEqual(res.to, toPt);
    if (res.maxDeviationPx >= 8) curvedCount += 1;

    const stepDelays = res.points.slice(1).map((pt) => pt.delayMs);
    if (coefficientOfVariation(stepDelays) > 0.15) cvPassCount += 1;

    const segs = [];
    for (let k = 1; k < res.points.length; k += 1) {
      const ds = Math.hypot(
        res.points[k].x - res.points[k - 1].x,
        res.points[k].y - res.points[k - 1].y,
      );
      segs.push({ ds, dt: Math.max(1, res.points[k].delayMs) });
    }
    const third = Math.floor(segs.length / 3);
    const midSegs = segs.slice(third, third * 2);
    const lateSegs = segs.slice(third * 2);
    const midSpeed =
      midSegs.reduce((a, s) => a + s.ds, 0) / Math.max(1, midSegs.reduce((a, s) => a + s.dt, 0));
    const lateSpeed =
      lateSegs.reduce((a, s) => a + s.ds, 0) / Math.max(1, lateSegs.reduce((a, s) => a + s.dt, 0));
    if (midSpeed > lateSpeed) decelCount += 1;
  }

  assert.ok(seenStyles.size >= 3, `Expected >=3 motionStyles in 36 moves, got ${[...seenStyles]}`);
  assert.ok(curvedCount >= 33, `Expected >=33/36 curved(>=8px), got ${curvedCount}/36`);
  assert.ok(decelCount >= 31, `Expected >=31/36 mid>late decel, got ${decelCount}/36`);
  assert.equal(cvPassCount, 36, `Expected 36/36 CV > 0.15, got ${cvPassCount}/36`);

  // 프리셋별 이동 동작 및 속도 비교 검증
  const overCtx = createVirtualPage();
  resetCursorPosition(overCtx.page, { x: 140, y: 300 });
  const overRes = await humanMoveMouse(overCtx.page, 760, 320, {
    dryRun: true,
    forceOvershoot: true,
  });
  assert.equal(overRes.overshoot, true);
  assert.ok(overRes.correctionSteps >= 3 && overRes.correctionSteps <= 6);
  const lastPt = overRes.points[overRes.points.length - 1];
  assert.deepEqual({ x: lastPt.x, y: lastPt.y }, { x: 760, y: 320 });

  const strictProf = createSessionRhythmProfile({ preset: "strict", tempo: "steady" });
  const balancedProf = createSessionRhythmProfile({ preset: "balanced", tempo: "steady" });
  const fastProf = createSessionRhythmProfile({ preset: "fast", tempo: "steady" });

  let strictOvershoots = 0;
  let fastOvershoots = 0;
  const strictDurs = [];
  const balancedDurs = [];
  const fastDurs = [];

  for (let i = 0; i < 40; i += 1) {
    const cS = createVirtualPage();
    resetCursorPosition(cS.page, { x: 100, y: 160 });
    const rS = await humanMoveMouse(cS.page, 820, 520, { sessionProfile: strictProf, dryRun: true });
    if (rS.overshoot) strictOvershoots += 1;
    strictDurs.push(rS.plannedDurationMs);

    const cB = createVirtualPage();
    resetCursorPosition(cB.page, { x: 100, y: 160 });
    const rB = await humanMoveMouse(cB.page, 820, 520, {
      sessionProfile: balancedProf,
      forceOvershoot: false,
      dryRun: true,
    });
    balancedDurs.push(rB.plannedDurationMs);

    const cF = createVirtualPage();
    resetCursorPosition(cF.page, { x: 100, y: 160 });
    const rF = await humanMoveMouse(cF.page, 820, 520, { sessionProfile: fastProf, dryRun: true });
    if (rF.overshoot) fastOvershoots += 1;
    fastDurs.push(rF.plannedDurationMs);
  }

  assert.ok(strictOvershoots >= 2, `Expected >=2 strict overshoots in 40 moves, got ${strictOvershoots}`);
  assert.equal(fastOvershoots, 0, "fast preset must produce 0 overshoots");
  assert.ok(mean(fastDurs) < mean(balancedDurs), "fast must be quicker than balanced");
  assert.ok(mean(balancedDurs) < mean(strictDurs), "balanced must be quicker than strict");
});

// 5. humanClick 검증
await runTest("5. humanClick: 요소 클릭·오프스크린 스크롤·폴백 검증", async () => {
  const xs = [];
  const btnLeft = 300;
  const btnTop = 240;
  const btnW = 220;
  const btnH = 48;
  const btnCtx = createVirtualPage({
    elements: { "#primary-cta": { left: btnLeft, docTop: btnTop, width: btnW, height: btnH } },
  });
  for (let i = 0; i < 80; i += 1) {
    const r = await humanClick(btnCtx.page, "#primary-cta", { label: "click primary cta", dryRun: true });
    assert.equal(r.isTrusted, true);
    assert.equal(r.method, "mouse.click");
    assert.ok(r.x >= btnLeft + 3 && r.x <= btnLeft + btnW - 3);
    assert.ok(r.y >= btnTop + 3 && r.y <= btnTop + btnH - 3);
    assert.ok(Math.abs(r.x - (btnLeft + btnW / 2)) <= btnW * 0.3 + 1);
    xs.push(r.x);
  }
  assert.ok(stdDev(xs) >= 10, `Expected X std >= 10px, got ${stdDev(xs).toFixed(2)}px`);
  assert.equal(btnCtx.state.syntheticClicks, 0);

  // 오프스크린 요소 스크롤 진입
  const landedRatios = [];
  for (let i = 0; i < 12; i += 1) {
    const { page, state } = createVirtualPage({
      scrollY: 0,
      scrollHeight: 3200,
      elements: { "#bottom-submit": { left: 220, docTop: 1650, width: 140, height: 42 } },
    });
    const res = await humanClick(page, "#bottom-submit", { label: "click bottom submit", dryRun: true });
    assert.equal(res.isTrusted, true);
    assert.equal(res.method, "mouse.click");
    assert.ok(res.scrolledSteps >= 2);
    assert.ok(res.wheelTicks >= res.scrolledSteps * 3);
    const landedCenterY = 1650 + 21 - state.scrollY;
    const ratio = landedCenterY / 800;
    assert.ok(ratio >= 0.15 && ratio <= 0.85, `Landed ratio out of band: ${ratio}`);
    landedRatios.push(ratio);
  }
  assert.ok(stdDev(landedRatios) > 0.03, "Expected varied scroll landing ratio");

  // loc= 폴백, 가려진 요소 폴백, 좌표 직접 클릭
  const c1 = createVirtualPage();
  const r1 = await humanClick(c1.page, "loc=role:button[name='Submit']", { dryRun: true });
  assert.equal(r1.method, "page.click");
  assert.equal(r1.isTrusted, true);

  const c2 = createVirtualPage({
    elements: { ".covered": { left: 100, docTop: 200, width: 90, height: 32 } },
    obscuredSelectors: new Set([".covered"]),
  });
  const r2 = await humanClick(c2.page, ".covered", { dryRun: true });
  assert.equal(r2.method, "page.click");

  const c3 = createVirtualPage();
  const r3 = await humanClick(c3.page, { x: 420, y: 260 }, { dryRun: true });
  assert.equal(r3.method, "mouse.click");
  assert.equal(r3.x, 420);
  assert.equal(r3.y, 260);
});

// 6. humanHover 검증
await runTest("6. humanHover: 요소 호버·체류·오프스크린 스크롤·폴백 검증", async () => {
  const trigger = { left: 260, docTop: 180, width: 160, height: 42 };
  const { page, state } = createVirtualPage({
    elements: { "#menu-trigger": trigger },
  });

  const res = await humanHover(page, "#menu-trigger", {
    label: "hover dropdown menu trigger",
    dryRun: true,
  });
  assert.equal(res.method, "mouse.move");
  assert.equal(res.isTrusted, true);
  assert.equal(res.scrolledSteps, 0);
  assert.equal(res.microJitterApplied, true);
  assert.ok(res.hoverMs >= 180 && res.hoverMs <= 520, `hoverMs out of 180..520: ${res.hoverMs}`);
  assert.ok(res.motion && res.motion.steps >= 10);
  // 요소 안전 경계 내부 유지 검증
  assert.ok(res.x >= trigger.left + 3 && res.x <= trigger.left + trigger.width - 3);
  assert.ok(res.y >= trigger.docTop + 3 && res.y <= trigger.docTop + trigger.height - 3);
  assert.equal(state.syntheticClicks, 0);

  // microJitter: false 시 추가 이동 없음
  const cNoJitter = createVirtualPage({ elements: { "#menu-trigger": trigger } });
  const rNoJitter = await humanHover(cNoJitter.page, "#menu-trigger", {
    microJitter: false,
    dryRun: true,
  });
  assert.equal(rNoJitter.microJitterApplied, false);
  const noJitterMoves = cNoJitter.state.calls.filter((c) => c.api === "page.mouse.move");
  assert.equal(noJitterMoves.length, rNoJitter.motion.steps);

  // 오프스크린 요소 스크롤 후 호버
  const cOff = createVirtualPage({
    scrollY: 0,
    scrollHeight: 3200,
    elements: { "#footer-tooltip": { left: 300, docTop: 1800, width: 150, height: 36 } },
  });
  const rOff = await humanHover(cOff.page, "#footer-tooltip", { dryRun: true });
  assert.equal(rOff.method, "mouse.move");
  assert.ok(rOff.scrolledSteps >= 2);
  assert.equal(rOff.isTrusted, true);

  // non-plain CSS 셀렉터 -> page.hover 폴백 + label 전달
  const cFallback = createVirtualPage();
  const rFallback = await humanHover(cFallback.page, "loc=role:button[name='More']", {
    label: "hover more menu",
    dryRun: true,
  });
  assert.equal(rFallback.method, "page.hover");
  assert.equal(rFallback.isTrusted, true);
  assert.equal(rFallback.x, null);
  assert.equal(rFallback.y, null);
  assert.equal(rFallback.motion, null);
  const hoverCall = cFallback.state.calls.find((c) => c.api === "page.hover");
  assert.ok(hoverCall && hoverCall.opts.label === "hover more menu");

  // 좌표 직접 호버 + 실제 대기 검증
  const cLive = createVirtualPage();
  const t0 = Date.now();
  const rLive = await humanHover(cLive.page, { x: 400, y: 260 }, {
    minHoverMs: 45,
    maxHoverMs: 65,
    moveOptions: { dryRun: true },
  });
  const elapsed = Date.now() - t0;
  assert.equal(rLive.method, "mouse.move");
  assert.equal(rLive.isTrusted, true);
  assert.ok(Math.hypot(rLive.x - 400, rLive.y - 260) <= 6);
  assert.ok(elapsed >= 35, `Expected real hover dwell >= 35ms, got ${elapsed}ms`);
});

// 7. humanWheelScroll 검증
await runTest("7. humanWheelScroll: 휠 스크롤 분할 및 스타일 검증", async () => {
  const observedStyles = new Set();
  for (let i = 0; i < 36; i += 1) {
    const { page, state } = createVirtualPage({ scrollY: 400, scrollHeight: 4000 });
    const res = await humanWheelScroll(page, 420, { dryRun: true });
    assert.equal(res.appliedDeltaY, 420);
    observedStyles.add(res.scrollStyle);
    assert.ok(res.ticks >= 3 && res.ticks <= 7);
    assert.ok(stdDev(res.tickDeltas) > 0);
    assert.equal(state.calls.filter((c) => c.api === "page.mouse.wheel").length, res.ticks);
    if (res.scrollStyle === "stepped_clicks") {
      assert.ok(res.tickDelays.some((ms) => ms >= 75 && ms <= 165));
    }
  }
  assert.ok(observedStyles.size >= 2, `Expected >=2 scroll styles, got ${[...observedStyles]}`);

  const upCtx = createVirtualPage({ scrollY: 900, scrollHeight: 4000 });
  const upRes = await humanWheelScroll(upCtx.page, -220, { dryRun: true });
  assert.equal(upRes.appliedDeltaY, -220);
  assert.ok(upRes.tickDeltas.every((d) => d < 0));
  assert.ok(stdDev(upRes.tickDeltas) > 0);
});

// 8. humanReadPage 검증
await runTest("8. humanReadPage: 페이지 스크롤 탐색·패턴·프리셋 검증", async () => {
  const patterns = new Set();
  let totalReverse = 0;
  let nonEqualRuns = 0;

  for (let i = 0; i < 36; i += 1) {
    const { page, state } = createVirtualPage({ scrollY: 0, scrollHeight: 4500 });
    const res = await humanReadPage(page, { dryRun: true });
    patterns.add(res.readingPattern);
    assert.ok(res.targetMs >= 8000 && res.targetMs <= 16000);
    assert.equal(res.intervals.reduce((a, b) => a + b, 0), res.targetMs);
    assert.ok(res.intervalRatio >= 1.8, `intervalRatio < 1.8: ${res.intervalRatio}`);
    assert.ok(res.intervalModes.includes("skim") && res.intervalModes.includes("deep"));
    assert.ok(res.bursts.every((b) => b.ticks >= 3 && b.ticks <= 7));

    const firstMove = state.calls.findIndex((c) => c.api === "page.mouse.move");
    const firstWheel = state.calls.findIndex((c) => c.api === "page.mouse.wheel");
    assert.ok(firstMove >= 0 && firstMove < firstWheel);

    totalReverse += res.reverseScrollCount;
    const deepAfterScroll = res.intervalModes.slice(1).filter((m) => m === "deep").length;
    if (res.cursorDriftCount !== deepAfterScroll) nonEqualRuns += 1;
  }

  assert.ok(patterns.size >= 3, `Expected >=3 readingPatterns, got ${[...patterns]}`);
  assert.ok(totalReverse >= 5, `Expected natural reverse scrolls >= 5, got ${totalReverse}`);
  assert.ok(nonEqualRuns >= 8, `Expected non-fixed cursor drift runs >= 8, got ${nonEqualRuns}`);

  // 방향 전환 스크롤 검증
  const revCtx = createVirtualPage({ scrollY: 0, scrollHeight: 4200 });
  const revRes = await humanReadPage(revCtx.page, {
    minScrolls: 5,
    maxScrolls: 5,
    reverseProb: 1,
    dryRun: true,
  });
  assert.ok(revRes.reverseScrollCount >= 1 && revRes.reverseScrollCount <= 2);
  for (let i = 1; i < revRes.scrolls.length; i += 1) {
    assert.equal(revRes.scrolls[i] < 0 && revRes.scrolls[i - 1] < 0, false);
  }

  // fast 프리셋 검증
  const fastProf = createSessionRhythmProfile({ preset: "fast", tempo: "steady" });
  const strictProf = createSessionRhythmProfile({ preset: "strict", tempo: "steady" });
  const fastTargets = [];
  const strictTargets = [];
  for (let i = 0; i < 15; i += 1) {
    const rF = await humanReadPage(createVirtualPage({ scrollHeight: 4000 }).page, {
      sessionProfile: fastProf,
      dryRun: true,
    });
    assert.equal(rF.reverseScrollCount, 0, "fast preset must not reverse scroll");
    fastTargets.push(rF.targetMs);
    const rS = await humanReadPage(createVirtualPage({ scrollHeight: 4000 }).page, {
      sessionProfile: strictProf,
      dryRun: true,
    });
    strictTargets.push(rS.targetMs);
  }
  assert.ok(mean(fastTargets) < mean(strictTargets));
});

// 9. humanType 검증
await runTest("9. humanType: 텍스트 입력 및 원문 무결성 검증", async () => {
  const sentence = "안녕하세요, 오늘 날씨 정말 좋네요! 커피 한 잔 마실까요?";
  const { page, state } = createVirtualPage({
    elements: { "#comment": { left: 120, docTop: 220, width: 520, height: 48 } },
  });

  const res = await humanType(page, "#comment", sentence, {
    waitBeforeSubmit: false,
    dryRun: true,
  });
  assert.equal(state.typedChunks.join(""), sentence);
  assert.equal(res.charsTyped, [...sentence].length);

  const activeIntervals = res.charIntervals.slice(0, -1);
  const wordDelays = activeIntervals.filter((c) => c.category === "word").map((c) => c.totalDelayMs);
  const boundaryDelays = activeIntervals
    .filter((c) => c.category === "space" || c.category === "punctuation")
    .map((c) => c.totalDelayMs);
  assert.ok(mean(boundaryDelays) / mean(wordDelays) >= 1.5);
  assert.ok(coefficientOfVariation(activeIntervals.map((c) => c.totalDelayMs)) > 0.25);

  // 다회 입력 원문 100% 일치 검증
  const samples = [
    "안녕하세요, 오늘 하루도 즐거운 기록을 남겨봅니다!",
    "Hello world 2026! Testing mixed 한글과 English typing.",
    "첫 번째 줄입니다.\n두 번째 줄도 정확히 입력되어야 해요?",
    "커피 한 잔 ☕ 마시면서 천천히 정리해보는 주말 노트 123",
  ];
  let totalTypos = 0;
  for (let i = 0; i < 30; i += 1) {
    const text = samples[i % samples.length];
    const ctx = createVirtualPage({
      elements: { "#input": { left: 50, docTop: 100, width: 400, height: 40 } },
    });
    const r = await humanType(ctx.page, "#input", text, {
      typoCorrectionProb: 0.35,
      waitBeforeSubmit: false,
      dryRun: true,
    });
    assert.equal(ctx.state.typedChunks.join(""), text);
    assert.equal(ctx.state.backspaceCount, r.typoCorrectionCount);
    assert.ok(r.typoCorrectionCount <= 2);
    totalTypos += r.typoCorrectionCount;
  }
  assert.ok(totalTypos >= 18, `Expected >=18 corrections at prob=0.35, got ${totalTypos}`);

  // fast 프리셋 검증
  const fastProf = createSessionRhythmProfile({ preset: "fast" });
  for (let i = 0; i < 15; i += 1) {
    const ctx = createVirtualPage({
      elements: { "#input": { left: 50, docTop: 100, width: 400, height: 40 } },
    });
    const r = await humanType(ctx.page, "#input", samples[0], {
      sessionProfile: fastProf,
      waitBeforeSubmit: false,
      dryRun: true,
    });
    assert.equal(r.typoCorrectionCount, 0);
  }
});

// 10. humanFillForm 검증
await runTest("10. humanFillForm: orderGroup 순서·5종 필드·옵션 처리 검증", async () => {
  const formFields = [
    { selector: "#first-name", value: "지민", type: "text", orderGroup: 0 },
    { selector: "#last-name", value: "김", type: "text", orderGroup: 0 },
    { selector: "#email", value: "jimin@example.com", type: "text", orderGroup: 0 },
    { selector: "#country", value: "KR", type: "select", orderGroup: 0 },
    { selector: "#region", value: "Seoul", type: "select", orderGroup: 1 },
    { selector: "#plan-pro", type: "radio", orderGroup: 1 },
    { selector: "#agree-terms", value: true, type: "checkbox", orderGroup: 2 },
  ];

  const distinctOrders = new Set();
  let totalLongPauses = 0;

  for (let i = 0; i < 24; i += 1) {
    const ctx = createVirtualPage({
      elements: {
        "#first-name": { left: 100, docTop: 100, width: 220, height: 38 },
        "#last-name": { left: 340, docTop: 100, width: 220, height: 38 },
        "#email": { left: 100, docTop: 160, width: 320, height: 38 },
        "#country": { left: 100, docTop: 220, width: 200, height: 38 },
        "#region": { left: 320, docTop: 220, width: 200, height: 38 },
        "#plan-pro": { left: 100, docTop: 280, width: 24, height: 24 },
        "#agree-terms": { left: 100, docTop: 330, width: 24, height: 24, checked: false },
      },
    });

    const res = await humanFillForm(ctx.page, formFields, { dryRun: true });
    assert.equal(res.filledCount, formFields.length);
    assert.equal(res.dryRun, true);
    assert.equal(res.executionOrder.length, formFields.length);
    assert.equal(ctx.state.syntheticClicks, 0);

    // orderGroup 오름차순 불변성 100% 검증
    const groups = res.results.map((r) => r.orderGroup);
    for (let k = 1; k < groups.length; k += 1) {
      assert.ok(groups[k] >= groups[k - 1], `orderGroup violated: ${groups}`);
    }
    assert.deepEqual(groups, [0, 0, 0, 0, 1, 1, 2]);
    assert.equal(res.executionOrder[6], "#agree-terms");

    // selectOption 정상 호출 검증
    assert.equal(ctx.state.selectedOptions.length, 2);
    assert.ok(ctx.state.selectedOptions.some((s) => s.selector === "#country" && s.value === "KR"));
    assert.ok(ctx.state.selectedOptions.some((s) => s.selector === "#region" && s.value === "Seoul"));

    distinctOrders.add(res.executionOrder.join("|"));
    totalLongPauses += res.longPauseCount;
  }

  assert.ok(
    distinctOrders.size >= 8,
    `Expected >=8 distinct execution orders in 24 runs, got ${distinctOrders.size}`,
  );
  assert.ok(
    totalLongPauses >= 1,
    `Expected >=1 long pause across 24 form fills, got ${totalLongPauses}`,
  );

  // 이미 체크된 checkbox(value: true)는 중복 클릭 방지, selectOption 미지원 페이지 안전 처리, randomizeOrder: false
  const edgeCtx = createVirtualPage({
    supportSelectOption: false,
    elements: {
      "#cat": { left: 100, docTop: 100, width: 200, height: 36 },
      "#already-checked": { left: 100, docTop: 160, width: 24, height: 24, checked: true },
      "#cta": { left: 100, docTop: 220, width: 120, height: 36 },
    },
  });
  const edgeRes = await humanFillForm(
    edgeCtx.page,
    [
      { selector: "#cat", value: "news", type: "select", orderGroup: 0 },
      { selector: "#already-checked", value: true, type: "checkbox", orderGroup: 0 },
      { selector: "#cta", type: "click", orderGroup: 0 },
    ],
    { randomizeOrder: false, dryRun: true },
  );
  assert.deepEqual(edgeRes.executionOrder, ["#cat", "#already-checked", "#cta"]);
  assert.equal(edgeRes.results[0].method, "click_only_no_selectOption");
  assert.equal(edgeRes.results[1].method, "already_matching_state");
  assert.equal(edgeRes.results[2].method, "humanClick");

  // page=null dryRun 계획 시뮬레이션 검증
  const planOnly = await humanFillForm(null, formFields, { dryRun: true });
  assert.equal(planOnly.filledCount, formFields.length);
  assert.equal(planOnly.results[0].method, "dry_plan");
});

// 11. humanComposeBlocks & humanReviewBeforeSubmit 검증
await runTest("11. humanComposeBlocks & humanReviewBeforeSubmit 검증", async () => {
  const blocks = [
    { type: "heading", text: "핵심 요약" },
    { type: "text", text: "짧은 문단은 직접 타이핑으로 입력됩니다." },
    {
      type: "text",
      text: "이 문단은 예순 글자를 넘기는 장문 테스트 문단입니다. 장문 텍스트는 블록 입력 경로로 처리되며 단락 구분과 함께 정상적으로 입력되는지 확인합니다.",
    },
    { type: "html", text: "강조 문단", html: "<p><strong>강조</strong> 서식 문단</p>" },
    { type: "divider" },
    { type: "image", filePath: "/tmp/example.png" },
    { type: "pause", minPauseMs: 300, maxPauseMs: 500 },
    { type: "quote", text: "마무리 한 줄 인용" },
  ];

  let totalLongPauses = 0;
  const microTypes = new Set();
  for (let i = 0; i < 20; i += 1) {
    const { page, state } = createVirtualPage({ scrollY: 400, scrollHeight: 3400 });
    const imgHits = [];
    const r = await humanComposeBlocks(page, blocks, {
      dryRun: true,
      onImageBlock: async (b, idx) => imgHits.push(idx),
    });
    assert.equal(r.totalBlocks, blocks.length);
    assert.equal(r.typedBlocks, 3);
    assert.equal(r.pastedBlocks, 3);
    assert.equal(r.imageBlocks, 1);
    assert.equal(r.pauseBlocks, 1);
    assert.deepEqual(imgHits, [5]);
    assert.equal(
      state.calls.filter((c) => c.api === "page.mouse.click" || c.api === "page.click").length,
      0,
    );
    totalLongPauses += r.longPauseCount;
    for (const mt of r.microActionTypes) microTypes.add(mt);
  }
  assert.ok(totalLongPauses >= 2);
  assert.ok(microTypes.size >= 3, `Expected >=3 microAction types, got ${[...microTypes]}`);

  // humanReviewBeforeSubmit: 4종 개별 검증 + 28회 auto 다양성
  const rQuick = await humanReviewBeforeSubmit(createVirtualPage({ scrollY: 900 }).page, {
    previewStyle: "quick_pause_only",
    dryRun: true,
  });
  assert.equal(rQuick.scrolledUpDeltaY, 0);
  assert.equal(rQuick.scrolledDownDeltaY, 0);
  assert.ok(rQuick.inspectMs >= 1500 && rQuick.inspectMs <= 3500);

  const rNudge = await humanReviewBeforeSubmit(createVirtualPage({ scrollY: 900 }).page, {
    previewStyle: "small_nudge",
    dryRun: true,
  });
  assert.ok(rNudge.scrolledUpDeltaY <= -140 && rNudge.scrolledUpDeltaY >= -260);
  assert.equal(rNudge.scrolledDownDeltaY, 0);

  const rDeep = await humanReviewBeforeSubmit(createVirtualPage({ scrollY: 1600 }).page, {
    previewStyle: "deep_top_check",
    dryRun: true,
  });
  assert.ok(rDeep.upBursts.length >= 2 && rDeep.upBursts.length <= 3);
  assert.ok(rDeep.scrolledDownDeltaY > 0);

  const rUpDown = await humanReviewBeforeSubmit(createVirtualPage({ scrollY: 900 }).page, {
    previewStyle: "up_and_down",
    dryRun: true,
  });
  assert.ok(rUpDown.scrolledUpDeltaY <= -260 && rUpDown.scrolledDownDeltaY > 0);

  const seenPreview = new Set();
  for (let i = 0; i < 28; i += 1) {
    const r = await humanReviewBeforeSubmit(null, { dryRun: true });
    seenPreview.add(r.previewStyle);
  }
  assert.ok(seenPreview.size >= 3, `Expected >=3 previewStyles, got ${[...seenPreview]}`);
});

// 12. humanCooldown & randomScheduleJitter 검증
await runTest("12. humanCooldown & randomScheduleJitter 검증", async () => {
  let normalCount = 0;
  let longTailCount = 0;
  const delays = new Set();

  for (let i = 0; i < 60; i += 1) {
    const r = await humanCooldown(10, 30, { dryRun: true });
    assert.equal(typeof r.isLongTail, "boolean");
    assert.equal(r.waited, false);
    assert.equal(r.dryRun, true);
    if (r.isLongTail) {
      assert.ok(r.delayMs >= 45_000 && r.delayMs <= 90_000);
      longTailCount += 1;
    } else {
      assert.ok(r.delayMs >= 10_000 && r.delayMs <= 30_000);
      normalCount += 1;
    }
    delays.add(r.delayMs);
  }
  assert.ok(delays.size > 30);
  assert.ok(normalCount >= 20);
  assert.ok(longTailCount >= 1, `Expected >=1 long-tail cooldown in 60 trials, got ${longTailCount}`);

  // fast 프리셋 검증
  const fastProf = createSessionRhythmProfile({ preset: "fast" });
  for (let i = 0; i < 30; i += 1) {
    const r = await humanCooldown(10, 30, { sessionProfile: fastProf, dryRun: true });
    assert.equal(r.isLongTail, false);
  }

  // 단기 대기 및 실제 대기 검증
  const shortCd = await humanCooldown({ minSec: 0.03, maxSec: 0.05, dryRun: false });
  assert.equal(shortCd.isLongTail, false);
  assert.equal(shortCd.waited, true);
  assert.ok(shortCd.delayMs >= 30 && shortCd.delayMs <= 50);

  // randomScheduleJitter
  const jitterSeen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const r = await randomScheduleJitter({ dryRun: true });
    assert.ok(r.delayMs >= 60_000 && r.delayMs <= 480_000);
    assert.ok(r.delayMin >= 1 && r.delayMin <= 8);
    jitterSeen.add(r.delayMs);
  }
  assert.ok(jitterSeen.size > 30);
});

// 13. captureRegionWithJitter 검증
await runTest("13. captureRegionWithJitter: 캡처 · sips 크롭 · SHA-256 검증", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ego-human-capture-"));
  try {
    await assert.rejects(
      () => captureRegionWithJitter(createVirtualPage().page, "relative/out.png"),
      /absolute outputPath/,
    );

    async function writePng(outPath, seedOffset = 0) {
      await execFileAsync("/usr/bin/python3", [
        "-c",
        `
import sys
from PIL import Image
p, off = sys.argv[1], int(sys.argv[2])
im = Image.new("RGB", (640, 480))
px = im.load()
for y in range(480):
    for x in range(640):
        px[x, y] = ((x + off) % 256, (y + off * 3) % 256, ((x + y) // 2) % 256)
im.save(p)
`,
        outPath,
        String(seedOffset),
      ]);
    }

    const p1Path = path.join(tmpDir, "cap1.png");
    const c1 = createVirtualPage({
      scrollY: 0,
      scrollHeight: 2400,
      onScreenshot: async ({ path: out }) => writePng(out, c1.state.scrollY),
    });
    const r1 = await captureRegionWithJitter(c1.page, p1Path, { settleMs: 10 });
    assert.ok(r1.scrollJitterApplied >= 15 && r1.scrollJitterApplied <= 45);
    assert.equal(r1.cropped, true);
    assert.equal(r1.cropTool, "sips");
    assert.deepEqual(r1.originalSize, { width: 640, height: 480 });
    assert.ok(r1.finalSize.width < 640 && r1.finalSize.height < 480);
    assert.match(r1.sha256, /^[0-9a-f]{64}$/);

    const p2Path = path.join(tmpDir, "cap2.png");
    const c2 = createVirtualPage({
      scrollY: 400,
      scrollHeight: 2400,
      onScreenshot: async ({ path: out }) => writePng(out, c2.state.scrollY),
    });
    const r2 = await captureRegionWithJitter(c2.page, p2Path, {
      cropRatio: false,
      settleMs: 10,
    });
    assert.equal(r2.cropped, false);
    assert.equal(r2.cropTool, null);
    assert.notEqual(r1.sha256, r2.sha256);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// 14. checkSecurityChallengeAndHandOff: 4종 챌린지 + extraRules + 오탐 0건
await runTest("14. checkSecurityChallengeAndHandOff: 4종 챌린지·extraRules·아티클/해시 오탐 0건", async () => {
  // 14-a: <article> 일반 기사 본문에 CAPTCHA/2FA/보안 확인 문구 언급 -> 오탐 0건
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://news.example.com/tech/what-is-captcha",
      title: "CAPTCHA와 2단계 인증 동작 원리 완벽 정리",
      hasArticle: true,
      articleInnerText:
        "이 글에서는 CAPTCHA, 보안문자 입력, 2단계 인증, verify you are human, sign in to continue 패턴을 설명합니다.",
      scriptInnerText: 'window.__ERR__ = "session expired 비정상적인 접근";',
      elements: {
        // 16진 해시/UUID ID 내 '2fa' 및 숨겨진 Turnstile 오탐 방지 검증
        'input[id*="2fa" i]': { left: 10, docTop: 10, width: 100, height: 30, id: "a92fa3b1-1234-4abc-9def-001122334455" },
        ".cf-turnstile": { left: 10, docTop: 50, width: 300, height: 65, display: "none" },
      },
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, false, `Unexpected false positive on article: ${JSON.stringify(res)}`);
    assert.equal(res.handedOff, false);
    assert.equal(handOffCount, 0);
  }

  // 14-b: <article> 없는 일반 페이지에서도 단순 CAPTCHA 단어 언급 -> 오탐 0건
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://docs.example.com/security/overview",
      title: "Security Overview",
      bodyInnerText: "Modern web apps use CAPTCHA and rate limiting for access control.",
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, false, `Unexpected false positive on plain docs page: ${JSON.stringify(res)}`);
    assert.equal(handOffCount, 0);
  }

  // 14-c: Turnstile / reCAPTCHA 위젯 -> captcha 감지 & 즉시 handOff
  for (const sel of [".cf-turnstile", ".g-recaptcha", 'iframe[src*="hcaptcha" i]']) {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://shop.example.com/checkout",
      elements: { [sel]: { left: 200, docTop: 180, width: 300, height: 70 } },
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true, `Failed to detect ${sel}`);
    assert.equal(res.category, "captcha");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
  }

  // 14-d: 2FA / OTP 입력창 & 프롬프트 -> two_factor_auth 감지
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://account.example.com/verify",
      elements: {
        'input[autocomplete="one-time-code"]': { left: 240, docTop: 220, width: 180, height: 40 },
      },
      bodyInnerText: "Enter the verification code from your authenticator app.",
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true);
    assert.equal(res.category, "two_factor_auth");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
  }

  // 14-e: 범용 로그인 폼(email + password 동시 가시) & 로그인 URL -> login_reauth 감지
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://app.example.com/workspace",
      elements: {
        'input[type="email"]': { left: 200, docTop: 180, width: 260, height: 38 },
        'input[type="password"]': { left: 200, docTop: 230, width: 260, height: 38 },
      },
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true);
    assert.equal(res.category, "login_reauth");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
  }
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({ url: "https://portal.example.com/signin?next=/home" });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true);
    assert.equal(res.category, "login_reauth");
    assert.equal(handOffCount, 1);
  }

  // 14-f: 접근 보안 확인 인터스티셜 감지
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://challenges.cloudflare.com/cdn-cgi/challenge",
      bodyInnerText: "Verify you are human before proceeding.",
    });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true);
    assert.equal(res.category, "bot_verification");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
  }

  // 14-g: extraRules 플러그인 (URL / selector / text) & autoHandOff: false 검증
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const { page } = createVirtualPage({
      url: "https://custom.example.com/gate/phone-check",
      elements: { "#custom-gate-modal": { left: 100, docTop: 120, width: 400, height: 240 } },
      bodyInnerText: "휴대폰 본인인증이 필요합니다.",
    });
    const res = await checkSecurityChallengeAndHandOff(page, task, {
      extraRules: [
        {
          category: "phone_verification",
          label: "custom_phone_gate",
          urlPatterns: [/\/gate\/phone-check/],
          selectors: ["#custom-gate-modal"],
          textPatterns: [/휴대폰\s*본인인증/],
        },
      ],
    });
    assert.equal(res.blocked, true);
    assert.equal(res.category, "phone_verification");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
    assert.ok(res.signals.some((s) => s.includes("extra_url:custom_phone_gate")));
    assert.ok(res.signals.some((s) => s.includes("extra_dom:custom_phone_gate")));
    assert.ok(res.signals.some((s) => s.includes("extra_text:custom_phone_gate")));

    // autoHandOff: false 시 handOff 미호출
    const resNoHandOff = await checkSecurityChallengeAndHandOff(page, task, {
      autoHandOff: false,
      extraRules: [{ category: "phone_verification", label: "p", urlPatterns: ["phone-check"] }],
    });
    assert.equal(resNoHandOff.blocked, true);
    assert.equal(resNoHandOff.handedOff, false);
    assert.equal(handOffCount, 1);
  }
});

// 15. createHumanSession 세션 래퍼 통합 검증
await runTest("15. createHumanSession: 바인딩 메서드·프리셋·securityExtraRules 통합 검증", async () => {
  let handOffCalls = 0;
  const task = { async handOff() { handOffCalls += 1; } };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ego-session-test-"));

  try {
    const { page, state } = createVirtualPage({
      url: "https://example.com/dashboard",
      scrollY: 300,
      scrollHeight: 3200,
      elements: {
        "#nav-menu": { left: 120, docTop: 360, width: 140, height: 38 },
        "#name-field": { left: 120, docTop: 430, width: 260, height: 38 },
        "#role-select": { left: 120, docTop: 490, width: 200, height: 38 },
        "#opt-in": { left: 120, docTop: 550, width: 24, height: 24, checked: false },
        "#submit-btn": { left: 120, docTop: 610, width: 160, height: 42 },
      },
      onScreenshot: async ({ path: out }) => {
        await fs.writeFile(out, Buffer.from("fake-png-bytes"));
      },
    });

    const session = createHumanSession(page, {
      task,
      preset: "strict",
      tempo: "steady",
      securityExtraRules: [
        { category: "custom_wall", label: "paywall", textPatterns: [/구독자\s*전용\s*인증/] },
      ],
    });

    const expectedKeys = [
      "profile",
      "preset",
      "move",
      "click",
      "hover",
      "wheel",
      "readPage",
      "type",
      "fillForm",
      "composeBlocks",
      "reviewBeforeSubmit",
      "cooldown",
      "captureRegion",
      "checkSecurity",
      "getCursor",
      "resetCursor",
    ];
    for (const k of expectedKeys) {
      assert.ok(k in session, `createHumanSession missing property/method: ${k}`);
    }
    assert.equal(session.preset, "strict");
    assert.equal(session.profile.preset, "strict");
    assert.equal(session.profile.tempo, "steady");

    assert.equal(session.getCursor(), null);
    session.resetCursor({ x: 150, y: 150 });
    assert.deepEqual(session.getCursor(), { x: 150, y: 150 });

    const mv = await session.move(640, 420, { dryRun: true, forceOvershoot: false });
    assert.deepEqual(mv.to, { x: 640, y: 420 });
    assert.deepEqual(session.getCursor(), { x: 640, y: 420 });

    const hv = await session.hover("#nav-menu", { dryRun: true });
    assert.equal(hv.isTrusted, true);

    const wh = await session.wheel(240, { dryRun: true });
    assert.equal(wh.appliedDeltaY, 240);

    const rd = await session.readPage({ dryRun: true });
    assert.ok(rd.intervalRatio >= 1.8);

    const tp = await session.type("#name-field", "홍길동", { waitBeforeSubmit: false, dryRun: true });
    assert.equal(tp.charsTyped, 3);

    const ff = await session.fillForm(
      [
        { selector: "#name-field", value: "테스터", type: "text", orderGroup: 0 },
        { selector: "#role-select", value: "editor", type: "select", orderGroup: 0 },
        { selector: "#opt-in", value: true, type: "checkbox", orderGroup: 1 },
      ],
      { dryRun: true },
    );
    assert.equal(ff.filledCount, 3);
    assert.equal(ff.executionOrder[2], "#opt-in");

    const cb = await session.composeBlocks([{ type: "text", text: "짧은 메모입니다." }], { dryRun: true });
    assert.equal(cb.typedBlocks, 1);

    const rv = await session.reviewBeforeSubmit({ dryRun: true });
    assert.ok(typeof rv.previewStyle === "string");

    const cl = await session.click("#submit-btn", { dryRun: true });
    assert.equal(cl.isTrusted, true);

    const cd = await session.cooldown(10, 30, { dryRun: true });
    assert.equal(cd.dryRun, true);
    assert.ok(cd.delayMs >= 10_000);

    const cap = await session.captureRegion(path.join(tmpDir, "shot.png"), {
      cropRatio: false,
      settleMs: 10,
    });
    assert.match(cap.sha256, /^[0-9a-f]{64}$/);

    const secOk = await session.checkSecurity();
    assert.equal(secOk.blocked, false);
    assert.equal(handOffCalls, 0);

    // securityExtraRules 자동 병합 검증
    const secPage = createVirtualPage({
      url: "https://example.com/vip",
      bodyInnerText: "구독자 전용 인증 화면입니다.",
    }).page;
    const secSession = createHumanSession(secPage, {
      task,
      preset: "fast",
      securityExtraRules: [
        { category: "custom_wall", label: "paywall", textPatterns: [/구독자\s*전용\s*인증/] },
      ],
    });
    const secBlocked = await secSession.checkSecurity();
    assert.equal(secBlocked.blocked, true);
    assert.equal(secBlocked.category, "custom_wall");
    assert.equal(secBlocked.handedOff, true);
    assert.equal(handOffCalls, 1);
    assert.equal(state.syntheticClicks, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// 16. 회귀 검증: <select> 네이티브 키보드(isTrusted=true) 선택 (ASCII/한글 CDP 타이프어헤드 & Arrow 보조)
await runTest("16. 회귀: humanFillForm <select> 네이티브 신뢰 키보드 선택(page.selectOption 0회)", async () => {
  function createInteractiveSelectPage({ options, initialIndex = 0, allowTypeahead = true, allowArrows = true }) {
    const state = {
      selectedIndex: initialIndex,
      focused: false,
      popupOpen: false,
      typeaheadBuf: "",
      selectOptionCalls: 0,
      cdpCalls: [],
      keyPresses: [],
      typedChars: [],
    };

    const optNodes = options.map((o, idx) => ({
      index: idx,
      value: o.value,
      label: o.label,
      textContent: o.label,
      disabled: Boolean(o.disabled),
    }));

    const applyTypeahead = (ch) => {
      if (!allowTypeahead || !state.focused || state.popupOpen) return;
      state.typeaheadBuf += String(ch).toLowerCase();
      const hitIdx = optNodes.findIndex(
        (o) => !o.disabled && o.label.trim().toLowerCase().startsWith(state.typeaheadBuf),
      );
      if (hitIdx >= 0) {
        state.selectedIndex = hitIdx;
      }
    };

    const selectEl = {
      nodeType: 1,
      tagName: "SELECT",
      id: "field-category",
      multiple: false,
      options: optNodes,
      get selectedIndex() {
        return state.selectedIndex;
      },
      get value() {
        return optNodes[state.selectedIndex]?.value ?? "";
      },
      getBoundingClientRect() {
        return { left: 100, top: 200, right: 320, bottom: 240, width: 220, height: 40 };
      },
      contains(other) {
        return other === selectEl;
      },
    };

    const page = {
      async evaluate(fn, arg) {
        const fakeWin = {
          innerWidth: 1280,
          innerHeight: 800,
          scrollY: 0,
          getComputedStyle() {
            return { display: "inline-block", visibility: "visible", opacity: "1" };
          },
        };
        const fakeDoc = {
          defaultView: fakeWin,
          documentElement: { clientWidth: 1280, clientHeight: 800, scrollHeight: 1200 },
          querySelector(sel) {
            return sel === "#field-category" ? selectEl : null;
          },
          querySelectorAll(sel) {
            return sel === "#field-category" ? [selectEl] : [];
          },
          elementFromPoint(x, y) {
            return x >= 100 && x <= 320 && y >= 200 && y <= 240 ? selectEl : null;
          },
        };
        selectEl.ownerDocument = fakeDoc;
        const wrapped = `(${fn.toString()})(arg)`;
        return vm.runInNewContext(wrapped, { window: fakeWin, document: fakeDoc, arg });
      },
      mouse: {
        async move() {},
        async click(x, y) {
          if (x >= 100 && x <= 320 && y >= 200 && y <= 240) {
            state.focused = true;
            state.popupOpen = true;
          }
        },
        async wheel() {},
      },
      keyboard: {
        async press(key) {
          state.keyPresses.push(key);
          if (key === "Escape") {
            state.popupOpen = false;
            state.typeaheadBuf = "";
          } else if (allowArrows && !state.popupOpen && state.focused) {
            if (key === "ArrowDown" && state.selectedIndex < optNodes.length - 1) {
              state.selectedIndex += 1;
            } else if (key === "ArrowUp" && state.selectedIndex > 0) {
              state.selectedIndex -= 1;
            }
          }
        },
        async type(ch) {
          state.typedChars.push(ch);
          applyTypeahead(ch);
        },
        async insertText() {},
      },
      async cdp(method, params) {
        state.cdpCalls.push({ method, params });
        if (method === "Input.dispatchKeyEvent" && params?.type === "keyDown" && params?.text) {
          applyTypeahead(params.text);
        }
      },
      async selectOption() {
        state.selectOptionCalls += 1;
      },
    };

    return { page, state };
  }

  // 16-a: 한글 옵션 -> Escape + CDP Input.dispatchKeyEvent 타이프어헤드, selectOption 0회
  {
    const { page, state } = createInteractiveSelectPage({
      options: [
        { value: "", label: "선택하세요" },
        { value: "general", label: "일반 문의" },
        { value: "feedback", label: "피드백 / 제안" },
        { value: "support", label: "기술 지원" },
      ],
    });
    const res = await humanFillForm(
      page,
      [{ selector: "#field-category", type: "select", value: "feedback" }],
      { dryRun: true },
    );
    assert.equal(res.results[0].method, "keyboard_typeahead");
    assert.equal(res.results[0].detail.selected, "feedback");
    assert.equal(res.results[0].detail.isTrusted, true);
    assert.equal(state.selectedIndex, 2);
    assert.equal(state.selectOptionCalls, 0, "Must not call synthetic page.selectOption");
    assert.ok(state.keyPresses.includes("Escape"), "Must dismiss native popup via Escape");
    assert.ok(
      state.cdpCalls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.text === "피"),
      "Expected Korean typeahead via Input.dispatchKeyEvent",
    );
  }

  // 16-b: 영문 ASCII 옵션 -> Escape + keyboard.type 타이프어헤드, selectOption 0회
  {
    const { page, state } = createInteractiveSelectPage({
      options: [
        { value: "", label: "Choose..." },
        { value: "general", label: "General" },
        { value: "feedback", label: "Feedback" },
      ],
    });
    const res = await humanFillForm(
      page,
      [{ selector: "#field-category", type: "select", value: "feedback" }],
      { dryRun: true },
    );
    assert.equal(res.results[0].method, "keyboard_typeahead");
    assert.equal(state.selectedIndex, 2);
    assert.equal(state.selectOptionCalls, 0);
    assert.ok(state.typedChars.includes("f"));
  }

  // 16-c: 이미 선택된 옵션 -> 즉시 완료, selectOption 0회
  {
    const { page, state } = createInteractiveSelectPage({
      initialIndex: 2,
      options: [
        { value: "", label: "선택" },
        { value: "a", label: "옵션 A" },
        { value: "b", label: "옵션 B" },
      ],
    });
    const res = await humanFillForm(
      page,
      [{ selector: "#field-category", type: "select", value: "b" }],
      { dryRun: true },
    );
    assert.equal(res.results[0].method, "keyboard_select_already_selected");
    assert.equal(state.selectOptionCalls, 0);
  }

  // 16-d: 타이프어헤드 미응답 환경 -> ArrowDown 보조 선택, selectOption 0회
  {
    const { page, state } = createInteractiveSelectPage({
      allowTypeahead: false,
      allowArrows: true,
      options: [
        { value: "0", label: "Zero" },
        { value: "1", label: "One" },
        { value: "2", label: "Two" },
      ],
    });
    const res = await humanFillForm(
      page,
      [{ selector: "#field-category", type: "select", value: "2" }],
      { dryRun: true },
    );
    assert.equal(res.results[0].method, "keyboard_arrow_select");
    assert.equal(state.selectedIndex, 2);
    assert.equal(state.selectOptionCalls, 0);
  }
});

// 17. 회귀 검증: display:none / visibility:hidden / opacity:0 / aria-hidden="true" 숨겨진 챌린지 텍스트 오탐 0건
await runTest("17. 회귀: checkSecurityChallengeAndHandOff 숨겨진(display:none/aria-hidden) 텍스트 오탐 0건", async () => {
  function buildDomTreePage({ includeVisibleChallenge = false } = {}) {
    function makeTextNode(text) {
      return { nodeType: 3, nodeValue: text };
    }
    function makeEl(tag, { attrs = {}, style = {}, hidden = false, rect = { width: 300, height: 40 }, children = [] } = {}) {
      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: attrs.id || "",
        className: attrs.class || "",
        hidden,
        _style: {
          display: hidden ? "none" : (style.display || "block"),
          visibility: style.visibility || "visible",
          opacity: style.opacity || "1",
          overflow: style.overflow || "visible",
        },
        _rect: hidden || style.display === "none" ? { left: 0, top: 0, width: 0, height: 0 } : rect,
        parentElement: null,
        childNodes: [],
        getAttribute(name) {
          return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
        },
        getBoundingClientRect() {
          return this._rect;
        },
      };
      for (const ch of children) {
        if (ch.nodeType === 1) ch.parentElement = node;
        node.childNodes.push(ch);
      }
      return node;
    }

    const hiddenTurnstile = makeEl("div", {
      attrs: { class: "cf-turnstile g-recaptcha", "aria-hidden": "true" },
      style: { display: "none" },
      children: [makeEl("span", { children: [makeTextNode("Verify you are human")] })],
    });
    const hiddenVis = makeEl("div", {
      style: { visibility: "hidden" },
      children: [makeEl("span", { children: [makeTextNode("Enter the verification code")] })],
    });
    const hiddenOpacity = makeEl("div", {
      style: { opacity: "0" },
      children: [makeEl("span", { children: [makeTextNode("다시 로그인해 주세요")] })],
    });
    const article = makeEl("article", {
      children: [
        makeEl("h1", { children: [makeTextNode("CAPTCHA와 웹 보안 인증 원리")] }),
        makeEl("p", { children: [makeTextNode("Verify you are human 및 보안문자 설명")] }),
      ],
    });
    const visibleMain = makeEl("main", {
      children: [
        article,
        ...(includeVisibleChallenge
          ? [makeEl("div", { children: [makeTextNode("Verify you are human")] })]
          : [makeEl("p", { children: [makeTextNode("일반 웹 페이지의 정상 안내 문구입니다.")] })]),
      ],
    });

    const body = makeEl("body", {
      rect: { width: 1280, height: 800 },
      children: [hiddenTurnstile, hiddenVis, hiddenOpacity, visibleMain],
    });

    const allElements = [];
    const collect = (n) => {
      if (n.nodeType === 1) {
        allElements.push(n);
        for (const c of n.childNodes) collect(c);
      }
    };
    collect(body);

    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle(el) {
        return el?._style || { display: "block", visibility: "visible", opacity: "1" };
      },
    };
    const fakeDoc = {
      title: "일반 웹 아티클",
      body,
      defaultView: fakeWin,
      querySelector(sel) {
        if (sel.includes("article")) return article;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === ".cf-turnstile" || sel === ".g-recaptcha") return [hiddenTurnstile];
        return [];
      },
    };
    for (const el of allElements) el.ownerDocument = fakeDoc;

    return {
      async url() {
        return "https://example.com/article/benign";
      },
      async evaluate(fn, arg) {
        const wrapped = `(${fn.toString()})(arg)`;
        return vm.runInNewContext(wrapped, { window: fakeWin, document: fakeDoc, arg });
      },
    };
  }

  // 숨겨진 display:none + aria-hidden="true" 내 "Verify you are human" -> 오탐 0건!
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const page = buildDomTreePage({ includeVisibleChallenge: false });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, false, `Unexpected false positive on hidden DOM text: ${JSON.stringify(res)}`);
    assert.equal(res.handedOff, false);
    assert.equal(handOffCount, 0);
  }

  // 가시적인 "Verify you are human" 텍스트가 실제로 렌더링된 경우 -> 즉시 감지 & handOff!
  {
    let handOffCount = 0;
    const task = { async handOff() { handOffCount += 1; } };
    const page = buildDomTreePage({ includeVisibleChallenge: true });
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true);
    assert.equal(res.category, "bot_verification");
    assert.equal(res.handedOff, true);
    assert.equal(handOffCount, 1);
  }
});

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n=== 검증 요약: ${passed}/${results.length} PASS, ${failed} FAIL ===`);
if (failed > 0) {
  process.exitCode = 1;
}

/**
 * ego_human_browser.mjs (v1.0)
 *
 * ego-browser용 범용 브라우저 인터랙션 헬퍼.
 * 공식 ego-browser API와 isTrusted=true 네이티브 입력만 사용합니다.
 *
 * 제약:
 * - 공식 지원 API만 사용:
 *   page.click, page.hover, page.selectOption, page.mouse.click, page.mouse.move,
 *   page.mouse.wheel, page.keyboard.type, page.keyboard.insertText, page.keyboard.press,
 *   page.keyboard.paste, page.screenshot, page.evaluate, page.url,
 *   page.waitForSelector, page.cdp, task.handOff
 * - page.evaluate 내부에서는 읽기 전용 좌표/상태/보안 확인 조회만 수행합니다.
 * - label 옵션은 포인터 액션(click, hover, mouse.click, mouse.move, mouse.wheel)에만 전달합니다.
 */

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const NON_PLAIN_CSS_PREFIXES = ["@", "ref=", "loc=", "text=", "xpath=", "css="];
const PUNCTUATION_PAUSE_RE = /[,.?!~…:;]/;

const SESSION_TEMPOS = Object.freeze(["brisk", "steady", "relaxed", "distracted"]);
const PRESET_NAMES = Object.freeze(["strict", "balanced", "fast"]);
const MOTION_STYLES = Object.freeze([
  "arc_smooth",
  "s_curve",
  "early_fast",
  "hesitant_approach",
]);
const SCROLL_STYLES = Object.freeze(["flick_glide", "bell_roll", "stepped_clicks"]);
const READING_PATTERNS = Object.freeze([
  "skimmer",
  "careful_reader",
  "back_and_forth",
  "photo_pauser",
]);
const PREVIEW_STYLES = Object.freeze([
  "up_and_down",
  "deep_top_check",
  "quick_pause_only",
  "small_nudge",
]);
const FORM_FIELD_TYPES = Object.freeze(["text", "select", "checkbox", "radio", "click"]);

/**
 * 인터랙션 프리셋 (동결 객체):
 * - strict: 정밀 프리셋
 * - balanced (기본): 균형 프리셋
 * - fast: 경량 고속 프리셋
 */
export const BEHAVIOR_PRESETS = Object.freeze({
  strict: Object.freeze({
    name: "strict",
    description: "정밀 인터랙션 프리셋",
    speedMultiplier: 1.0,
    curveStrength: Object.freeze([0.1, 0.24]),
    overshootProb: 0.3,
    reverseScrollProb: 0.25,
    typoCorrectionProb: 0.025,
    longPauseProb: 0.16,
    cooldownLongTailProb: 0.18,
    midPauseProb: 0.12,
    hesitationProb: 0.08,
    microActionProb: 0.38,
    cursorDriftProb: 0.62,
    skimCursorDriftProb: 0.15,
  }),
  balanced: Object.freeze({
    name: "balanced",
    description: "일반 웹 인터랙션 균형 프리셋",
    speedMultiplier: 0.85,
    curveStrength: Object.freeze([0.08, 0.2]),
    overshootProb: 0.18,
    reverseScrollProb: 0.18,
    typoCorrectionProb: 0.015,
    longPauseProb: 0.1,
    cooldownLongTailProb: 0.12,
    midPauseProb: 0.08,
    hesitationProb: 0.05,
    microActionProb: 0.26,
    cursorDriftProb: 0.48,
    skimCursorDriftProb: 0.1,
  }),
  fast: Object.freeze({
    name: "fast",
    description: "경량 웹 UI 인터랙션 프리셋",
    speedMultiplier: 0.55,
    curveStrength: Object.freeze([0.05, 0.12]),
    overshootProb: 0,
    reverseScrollProb: 0,
    typoCorrectionProb: 0,
    longPauseProb: 0,
    cooldownLongTailProb: 0,
    midPauseProb: 0,
    hesitationProb: 0,
    microActionProb: 0,
    cursorDriftProb: 0.2,
    skimCursorDriftProb: 0,
  }),
});

/** 세션 템포별 기준 배율 범위 (strict=1.0x 기준). */
const TEMPO_RANGES = Object.freeze({
  brisk: Object.freeze({
    mouseSpeedScale: [0.8, 0.92],
    typingSpeedScale: [0.8, 0.92],
    scrollDepthScale: [1.04, 1.26],
    dwellScale: [0.8, 0.92],
    pauseScale: [0.8, 0.92],
    overshootFactor: 1.24,
    reverseScrollFactor: 0.88,
    typoFactor: 1.18,
    longPauseFactor: 0.84,
    cooldownLongTailFactor: 0.86,
  }),
  steady: Object.freeze({
    mouseSpeedScale: [0.94, 1.06],
    typingSpeedScale: [0.94, 1.06],
    scrollDepthScale: [0.92, 1.1],
    dwellScale: [0.94, 1.06],
    pauseScale: [0.94, 1.06],
    overshootFactor: 1.06,
    reverseScrollFactor: 1.0,
    typoFactor: 1.0,
    longPauseFactor: 1.0,
    cooldownLongTailFactor: 1.0,
  }),
  relaxed: Object.freeze({
    mouseSpeedScale: [1.08, 1.22],
    typingSpeedScale: [1.08, 1.22],
    scrollDepthScale: [0.82, 1.02],
    dwellScale: [1.08, 1.22],
    pauseScale: [1.08, 1.22],
    overshootFactor: 0.96,
    reverseScrollFactor: 1.12,
    typoFactor: 0.9,
    longPauseFactor: 1.12,
    cooldownLongTailFactor: 1.12,
  }),
  distracted: Object.freeze({
    mouseSpeedScale: [1.14, 1.3],
    typingSpeedScale: [1.14, 1.3],
    scrollDepthScale: [0.78, 1.15],
    dwellScale: [1.14, 1.3],
    pauseScale: [1.14, 1.3],
    overshootFactor: 1.04,
    reverseScrollFactor: 1.16,
    typoFactor: 1.12,
    longPauseFactor: 1.24,
    cooldownLongTailFactor: 1.22,
  }),
});

const QWERTY_NEIGHBORS = Object.freeze({
  q: "wa",
  w: "qeas",
  e: "wrds",
  r: "etdf",
  t: "ryfg",
  y: "tugh",
  u: "yihj",
  i: "uojk",
  o: "ipkl",
  p: "ol",
  a: "qwsz",
  s: "awedxz",
  d: "serfcx",
  f: "drtgvc",
  g: "ftyhbv",
  h: "gyujnb",
  j: "huikmn",
  k: "jiolm",
  l: "kop",
  z: "asx",
  x: "zsdc",
  c: "xdfv",
  v: "cfgb",
  b: "vghn",
  n: "bhjm",
  m: "njk",
  0: "9",
  1: "2",
  2: "13",
  3: "24",
  4: "35",
  5: "46",
  6: "57",
  7: "68",
  8: "79",
  9: "80",
});

// 한글 음절 인덱스 테이블
const HANGUL_VOWEL_NEIGHBORS = Object.freeze({
  0: [4, 2, 1],
  1: [5, 0, 3],
  2: [0, 6, 4],
  3: [1, 7, 5],
  4: [0, 6, 5],
  5: [1, 4, 7],
  6: [4, 2, 0],
  7: [5, 3, 1],
  8: [13, 12, 18],
  9: [0, 8, 10],
  10: [1, 9, 11],
  11: [8, 20, 10],
  12: [8, 17, 13],
  13: [8, 17, 18],
  14: [4, 13, 15],
  15: [5, 14, 16],
  16: [13, 20, 15],
  17: [13, 12, 18],
  18: [20, 13, 8],
  19: [18, 20],
  20: [18, 0, 4],
});
const HANGUL_COMMON_BATCHIM = Object.freeze([1, 4, 7, 8, 16, 17, 19, 21]);

/** Page 인스턴스별 커서 좌표 { x, y } 상태 */
const cursorStateByPage = new WeakMap();

/**
 * [min, max] 구간(양끝 포함) 정수 난수 반환.
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function randomInt(min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError(`randomInt requires finite numbers, got (${min}, ${max})`);
  }
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (lo > hi) {
    throw new RangeError(`randomInt invalid range: min(${min}) > max(${max})`);
  }
  if (lo === hi) return lo;
  return crypto.randomInt(lo, hi + 1);
}

function randomFloat(min, max) {
  if (min === max) return min;
  const u = crypto.randomInt(0, 1_000_001) / 1_000_000;
  return min + (max - min) * u;
}

function randomChoice(list) {
  return list[crypto.randomInt(0, list.length)];
}

/**
 * 원본을 변경하지 않고 요소를 재배열한 새 배열을 반환.
 * @template T
 * @param {readonly T[]} items
 * @returns {T[]}
 */
export function shuffleArray(items) {
  if (!Array.isArray(items)) {
    throw new TypeError("shuffleArray requires an array");
  }
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * 프리셋(strict | balanced | fast)과 세션 템포를 결합한 세션 프로파일 객체를 생성합니다.
 *
 * @param {object} [options]
 * @param {"strict" | "balanced" | "fast"} [options.preset="balanced"]
 * @param {"random" | "brisk" | "steady" | "relaxed" | "distracted"} [options.tempo="random"]
 */
export function createSessionRhythmProfile({
  preset = "balanced",
  tempo = "random",
  ...overrides
} = {}) {
  if (!PRESET_NAMES.includes(preset)) {
    throw new RangeError(
      `createSessionRhythmProfile invalid preset: "${preset}" (expected one of ${PRESET_NAMES.join(", ")})`,
    );
  }

  let resolvedTempo = tempo;
  if (
    resolvedTempo === undefined ||
    resolvedTempo === null ||
    resolvedTempo === "" ||
    resolvedTempo === "random"
  ) {
    resolvedTempo = randomChoice(SESSION_TEMPOS);
  } else if (!SESSION_TEMPOS.includes(resolvedTempo)) {
    throw new RangeError(
      `createSessionRhythmProfile invalid tempo: "${resolvedTempo}" (expected one of ${SESSION_TEMPOS.join(", ")}, or "random")`,
    );
  }

  const presetCfg = BEHAVIOR_PRESETS[preset];
  const tempoCfg = TEMPO_RANGES[resolvedTempo];
  const speedMul = presetCfg.speedMultiplier;

  const sampleScale = (key, applySpeedMul = true, digits = 3) => {
    const overrideVal = overrides[key];
    if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
      return Number(overrideVal.toFixed(digits));
    }
    const [lo, hi] = tempoCfg[key];
    const base = randomFloat(lo, hi);
    return Number((applySpeedMul ? base * speedMul : base).toFixed(digits));
  };

  const sampleProb = (probKey, factorKey, digits = 3) => {
    const overrideVal = overrides[probKey];
    if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
      return Number(clamp(overrideVal, 0, 1).toFixed(digits));
    }
    const baseProb = presetCfg[probKey];
    if (baseProb <= 0) return 0;
    const factor = tempoCfg[factorKey] ?? 1.0;
    const val = clamp(baseProb * factor * randomFloat(0.92, 1.08), 0, 1);
    return Number(val.toFixed(digits));
  };

  let curveStrength = [presetCfg.curveStrength[0], presetCfg.curveStrength[1]];
  if (Array.isArray(overrides.curveStrength) && overrides.curveStrength.length === 2) {
    const [cLo, cHi] = overrides.curveStrength;
    if (!Number.isFinite(cLo) || !Number.isFinite(cHi) || cLo < 0 || cLo > cHi) {
      throw new RangeError(
        `createSessionRhythmProfile invalid curveStrength: [${cLo}, ${cHi}]`,
      );
    }
    curveStrength = [Number(cLo.toFixed(3)), Number(cHi.toFixed(3))];
  } else if (typeof overrides.curveStrength === "number" && Number.isFinite(overrides.curveStrength)) {
    if (overrides.curveStrength < 0) {
      throw new RangeError(
        `createSessionRhythmProfile invalid curveStrength: ${overrides.curveStrength}`,
      );
    }
    const v = Number(overrides.curveStrength.toFixed(3));
    curveStrength = [v, v];
  }

  let previewStyleHint = overrides.previewStyleHint;
  if (
    previewStyleHint === undefined ||
    previewStyleHint === null ||
    previewStyleHint === "" ||
    previewStyleHint === "auto"
  ) {
    previewStyleHint = randomChoice(PREVIEW_STYLES);
  } else if (!PREVIEW_STYLES.includes(previewStyleHint)) {
    throw new RangeError(
      `createSessionRhythmProfile invalid previewStyleHint: "${previewStyleHint}"`,
    );
  }

  return {
    preset,
    tempo: resolvedTempo,
    mouseSpeedScale: sampleScale("mouseSpeedScale", true, 3),
    typingSpeedScale: sampleScale("typingSpeedScale", true, 3),
    scrollDepthScale: sampleScale("scrollDepthScale", false, 3),
    dwellScale: sampleScale("dwellScale", true, 3),
    pauseScale: sampleScale("pauseScale", true, 3),
    curveStrength,
    overshootProb: sampleProb("overshootProb", "overshootFactor", 3),
    reverseScrollProb: sampleProb("reverseScrollProb", "reverseScrollFactor", 3),
    typoCorrectionProb: sampleProb("typoCorrectionProb", "typoFactor", 4),
    longPauseProb: sampleProb("longPauseProb", "longPauseFactor", 3),
    cooldownLongTailProb: sampleProb("cooldownLongTailProb", "cooldownLongTailFactor", 3),
    previewStyleHint,
    createdAt: new Date().toISOString(),
  };
}

/** [-halfRange, +halfRange] 범위의 대칭 분포 난수 반환. */
function randomTriangular(halfRange) {
  if (!Number.isFinite(halfRange) || halfRange <= 0) return 0;
  const u1 = crypto.randomInt(0, 1_000_001) / 1_000_000;
  const u2 = crypto.randomInt(0, 1_000_001) / 1_000_000;
  return (u1 + u2 - 1) * halfRange;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPresetConfigFromProfile(sessionProfile) {
  if (sessionProfile && typeof sessionProfile.preset === "string") {
    return BEHAVIOR_PRESETS[sessionProfile.preset] || null;
  }
  return null;
}

function isPlainCssSelector(selector) {
  if (typeof selector !== "string") return false;
  const trimmed = selector.trim();
  if (!trimmed) return false;
  for (const prefix of NON_PLAIN_CSS_PREFIXES) {
    if (trimmed.startsWith(prefix)) return false;
  }
  if (
    trimmed.includes(">>") ||
    trimmed.includes(":has-text(") ||
    trimmed.includes(":text-is(")
  ) {
    return false;
  }
  return true;
}

function isAsciiBasicKey(ch) {
  return typeof ch === "string" && ch.length === 1 && /^[\x20-\x7E]$/.test(ch);
}

function perpendicularDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return 0;
  return Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function plainTextToHtml(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  return lines.map((line) => (line ? `<p>${escapeHtml(line)}</p>` : "<p><br></p>")).join("");
}

function stripHtmlTags(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

async function measureViewport(page) {
  let viewport = { width: 1280, height: 800, scrollY: 0, maxScrollY: 0 };
  if (page && typeof page.evaluate === "function") {
    try {
      const measured = await page.evaluate(() => {
        const width = window.innerWidth || document.documentElement.clientWidth || 1280;
        const height = window.innerHeight || document.documentElement.clientHeight || 800;
        const scrollY = window.scrollY || 0;
        const maxScrollY = Math.max(0, (document.documentElement.scrollHeight || 0) - height);
        return { width, height, scrollY, maxScrollY };
      });
      if (measured && measured.width > 0 && measured.height > 0) {
        viewport = measured;
      }
    } catch {
      // fallback to default viewport estimate
    }
  }
  return viewport;
}

function setCursorPosition(page, x, y) {
  if (!page || typeof page !== "object") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const pos = { x: Math.round(x), y: Math.round(y) };
  cursorStateByPage.set(page, pos);
  return { ...pos };
}

/**
 * 해당 page 인스턴스의 마지막 추적 커서 좌표를 반환합니다. (미기록 시 null)
 * @param {object} page
 * @returns {{ x: number, y: number } | null}
 */
export function getCursorPosition(page) {
  if (!page || typeof page !== "object") return null;
  const pos = cursorStateByPage.get(page);
  return pos ? { x: pos.x, y: pos.y } : null;
}

/**
 * 해당 page 인스턴스의 추적 커서 좌표를 초기화하거나 지정 좌표로 재설정합니다.
 * @param {object} page
 * @param {{ x: number, y: number } | null} [coords]
 * @returns {{ x: number, y: number } | null}
 */
export function resetCursorPosition(page, coords = null) {
  if (!page || typeof page !== "object") return null;
  if (coords == null) {
    cursorStateByPage.delete(page);
    return null;
  }
  if (
    typeof coords !== "object" ||
    !Number.isFinite(coords.x) ||
    !Number.isFinite(coords.y)
  ) {
    throw new TypeError(
      "resetCursorPosition requires null/undefined or { x, y } with finite numbers",
    );
  }
  return setCursorPosition(page, coords.x, coords.y);
}

/**
 * [minMs, maxMs] 범위의 랜덤 밀리초 동안 대기하고 실제 선택된 지연(ms)을 반환.
 * @param {number} minMs
 * @param {number} maxMs
 * @param {{ dryRun?: boolean }} [options]
 * @returns {Promise<number>}
 */
export async function randomWait(minMs, maxMs, { dryRun = false } = {}) {
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || minMs < 0 || minMs > maxMs) {
    throw new RangeError(`randomWait invalid range: (${minMs}, ${maxMs})`);
  }
  const ms = randomInt(Math.round(minMs), Math.round(maxMs));
  if (!dryRun && ms > 0) {
    await sleep(ms);
  }
  return ms;
}

/**
 * 지정 좌표로 포인터를 이동합니다.
 * - WeakMap으로 page별 커서 좌표를 추적합니다.
 * - 각 스텝은 page.mouse.move(px, py, { steps: 1 })로 호출하며 마지막 포인트에만 label을 전달합니다.
 */
export async function humanMoveMouse(
  page,
  targetX,
  targetY,
  {
    from,
    viewport,
    curveStrength,
    motionStyle = "auto",
    overshootProb,
    minOvershootDist = 220,
    forceOvershoot,
    midPauseProb,
    tremorPx = 1.6,
    minSteps = 10,
    maxSteps = 44,
    sessionProfile = null,
    label,
    dryRun = false,
  } = {},
) {
  if (!page || !page.mouse || typeof page.mouse.move !== "function") {
    throw new TypeError("humanMoveMouse requires an ego-browser page instance with mouse.move()");
  }
  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
    throw new RangeError(
      `humanMoveMouse requires finite coordinates, got (${targetX}, ${targetY})`,
    );
  }
  if (motionStyle !== "auto" && !MOTION_STYLES.includes(motionStyle)) {
    throw new RangeError(
      `humanMoveMouse invalid motionStyle: "${motionStyle}" (expected "auto" or ${MOTION_STYLES.join(", ")})`,
    );
  }

  const presetCfg = getPresetConfigFromProfile(sessionProfile);
  const resolvedMotionStyle =
    motionStyle === "auto" ? randomChoice(MOTION_STYLES) : motionStyle;
  const speedScale =
    Number.isFinite(sessionProfile?.mouseSpeedScale) && sessionProfile.mouseSpeedScale > 0
      ? sessionProfile.mouseSpeedScale
      : 1.0;
  const effectiveOvershootProb =
    typeof overshootProb === "number" && Number.isFinite(overshootProb)
      ? overshootProb
      : typeof sessionProfile?.overshootProb === "number" &&
          Number.isFinite(sessionProfile.overshootProb)
        ? sessionProfile.overshootProb
        : 0.3;
  const effectiveMidPauseProb =
    typeof midPauseProb === "number" && Number.isFinite(midPauseProb)
      ? midPauseProb
      : typeof presetCfg?.midPauseProb === "number"
        ? presetCfg.midPauseProb
        : 0.12;
  const resolvedCurveStrength =
    curveStrength !== undefined
      ? curveStrength
      : sessionProfile?.curveStrength ?? [0.1, 0.24];

  const startedAt = Date.now();
  const toX = Math.round(targetX);
  const toY = Math.round(targetY);

  const vp =
    viewport && Number.isFinite(viewport.width) && Number.isFinite(viewport.height)
      ? { width: viewport.width, height: viewport.height }
      : await measureViewport(page);
  const vpW = Math.max(200, vp.width || 1280);
  const vpH = Math.max(200, vp.height || 800);

  let startPos = null;
  let wasUntracked = false;

  if (from && Number.isFinite(from.x) && Number.isFinite(from.y)) {
    startPos = { x: Math.round(from.x), y: Math.round(from.y) };
  } else {
    const tracked = getCursorPosition(page);
    if (tracked) {
      startPos = tracked;
    } else {
      wasUntracked = true;
      const minX = Math.round(vpW * 0.12);
      const maxX = Math.round(vpW * 0.88);
      const minY = Math.round(vpH * 0.12);
      const maxY = Math.round(vpH * 0.88);
      startPos = { x: randomInt(minX, maxX), y: randomInt(minY, maxY) };
      for (let retry = 0; retry < 3; retry += 1) {
        if (Math.hypot(toX - startPos.x, toY - startPos.y) >= 120) break;
        startPos = { x: randomInt(minX, maxX), y: randomInt(minY, maxY) };
      }
    }
  }

  const dx = toX - startPos.x;
  const dy = toY - startPos.y;
  const distance = Math.hypot(dx, dy);

  if (distance < 1) {
    const moveOpts = label ? { steps: 1, label } : { steps: 1 };
    await page.mouse.move(toX, toY, moveOpts);
    setCursorPosition(page, toX, toY);
    return {
      from: { ...startPos },
      to: { x: toX, y: toY },
      distance: 0,
      motionStyle: resolvedMotionStyle,
      steps: 1,
      mainSteps: 1,
      correctionSteps: 0,
      overshoot: false,
      overshootPoint: null,
      overshootPauseMs: 0,
      maxDeviationPx: 0,
      durationMs: dryRun ? 0 : Date.now() - startedAt,
      plannedDurationMs: 0,
      points: [{ x: toX, y: toY, delayMs: 0, phase: "main" }],
    };
  }

  const ux = dx / distance;
  const uy = dy / distance;
  const nx = -uy;
  const ny = ux;

  let shouldOvershoot = false;
  if (forceOvershoot === true) {
    shouldOvershoot = distance >= 20;
  } else if (forceOvershoot === false) {
    shouldOvershoot = false;
  } else {
    shouldOvershoot = distance >= minOvershootDist && randomFloat(0, 1) < effectiveOvershootProb;
  }

  const boundMinX = Math.min(1, toX, startPos.x);
  const boundMaxX = Math.max(vpW - 1, toX, startPos.x);
  const boundMinY = Math.min(1, toY, startPos.y);
  const boundMaxY = Math.max(vpH - 1, toY, startPos.y);

  let overshootPoint = null;
  let overshootPauseMs = 0;
  let primaryEndX = toX;
  let primaryEndY = toY;

  if (shouldOvershoot) {
    const overAlong = randomInt(5, 14);
    const overPerpSign = randomInt(0, 1) === 0 ? -1 : 1;
    const overPerp = overPerpSign * randomInt(3, 6);
    const ox = Math.round(clamp(toX + ux * overAlong + nx * overPerp, boundMinX, boundMaxX));
    const oy = Math.round(clamp(toY + uy * overAlong + ny * overPerp, boundMinY, boundMaxY));

    if (Math.hypot(ox - toX, oy - toY) >= 4) {
      overshootPoint = { x: ox, y: oy };
      overshootPauseMs =
        sessionProfile != null
          ? clamp(Math.round(randomInt(35, 95) * speedScale), 25, 130)
          : randomInt(35, 95);
      primaryEndX = ox;
      primaryEndY = oy;
    } else {
      shouldOvershoot = false;
    }
  }

  const primaryDx = primaryEndX - startPos.x;
  const primaryDy = primaryEndY - startPos.y;
  const primaryDist = Math.hypot(primaryDx, primaryDy);
  const pux = primaryDx / primaryDist;
  const puy = primaryDy / primaryDist;
  const pnx = -puy;
  const pny = pux;

  let strengthLo = 0.1;
  let strengthHi = 0.24;
  if (Array.isArray(resolvedCurveStrength) && resolvedCurveStrength.length === 2) {
    [strengthLo, strengthHi] = resolvedCurveStrength;
  } else if (typeof resolvedCurveStrength === "number" && Number.isFinite(resolvedCurveStrength)) {
    strengthLo = resolvedCurveStrength;
    strengthHi = resolvedCurveStrength;
  }
  const strength = randomFloat(Math.max(0, strengthLo), Math.max(0, strengthHi));

  const midX = (startPos.x + primaryEndX) / 2;
  const midY = (startPos.y + primaryEndY) / 2;
  const maxArcCap = Math.max(140, Math.min(vpW, vpH) * 0.28);
  const nominalOffset = Math.min(primaryDist * strength, maxArcCap);

  const probeFits = (side, probeMag = nominalOffset * 0.75) => {
    const px = midX + pnx * side * probeMag;
    const py = midY + pny * side * probeMag;
    return px >= 8 && px <= vpW - 8 && py >= 8 && py <= vpH - 8;
  };
  let arcSide = randomInt(0, 1) === 0 ? -1 : 1;
  if (!probeFits(arcSide) && probeFits(-arcSide)) {
    arcSide = -arcSide;
  }

  let a1;
  let a2;
  let h1;
  let h2;

  if (resolvedMotionStyle === "s_curve") {
    a1 = randomFloat(0.2, 0.34);
    a2 = randomFloat(0.66, 0.82);
    const isLowCurve = strengthHi <= 0.13;
    const dominantBase =
      primaryDist * Math.max(strength, isLowCurve ? 0.06 : 0.14) * randomFloat(1.4, 1.85);
    const counterBase =
      primaryDist * Math.max(strength, isLowCurve ? 0.04 : 0.12) * randomFloat(0.65, 1.0);
    const dominantFloor = isLowCurve
      ? primaryDist >= 220
        ? 16
        : primaryDist * 0.08
      : primaryDist >= 220
        ? 36
        : primaryDist * 0.16;
    const counterFloor = isLowCurve
      ? primaryDist >= 220
        ? 8
        : primaryDist * 0.04
      : primaryDist >= 220
        ? 18
        : primaryDist * 0.08;
    const dominantMag = Math.min(Math.max(dominantBase, dominantFloor), maxArcCap);
    const counterMag = Math.min(Math.max(counterBase, counterFloor), maxArcCap * 0.7);
    if (!probeFits(arcSide, dominantMag * 0.6) && probeFits(-arcSide, dominantMag * 0.6)) {
      arcSide = -arcSide;
    }
    if (randomInt(0, 1) === 0) {
      h1 = arcSide * dominantMag;
      h2 = -arcSide * counterMag;
    } else {
      h1 = -arcSide * counterMag;
      h2 = arcSide * dominantMag;
    }
  } else {
    a1 = randomFloat(0.22, 0.36);
    a2 = randomFloat(0.64, 0.8);
    const heavyFactor = randomFloat(0.95, 1.35);
    const lightFactor = randomFloat(0.55, 0.92);
    const [f1, f2] =
      randomInt(0, 1) === 0 ? [heavyFactor, lightFactor] : [lightFactor, heavyFactor];
    h1 = arcSide * Math.min(primaryDist * strength * f1, maxArcCap);
    h2 = arcSide * Math.min(primaryDist * strength * f2, maxArcCap);
  }

  const cp1x = startPos.x + primaryDx * a1 + pnx * h1;
  const cp1y = startPos.y + primaryDy * a1 + pny * h1;
  const cp2x = startPos.x + primaryDx * a2 + pnx * h2;
  const cp2y = startPos.y + primaryDy * a2 + pny * h2;

  const mainSteps = clamp(Math.round(primaryDist / 20) + randomInt(5, 10), minSteps, maxSteps);
  const delayScale = mainSteps > 30 ? clamp(28 / mainSteps, 0.82, 1.0) : 1.0;

  const accelExp =
    resolvedMotionStyle === "early_fast" ? randomFloat(0.74, 0.84) : randomFloat(0.8, 1.08);
  const decelStart =
    resolvedMotionStyle === "early_fast" ? randomFloat(0.54, 0.62) : randomFloat(0.58, 0.72);
  const earlyEnd =
    resolvedMotionStyle === "early_fast" ? randomFloat(0.12, 0.18) : randomFloat(0.19, 0.25);

  let hesitateStepIdx = -1;
  let hesitateExtraMs = 0;
  if (resolvedMotionStyle === "hesitant_approach" && mainSteps >= 6) {
    hesitateStepIdx = clamp(
      Math.round(mainSteps * randomFloat(0.75, 0.88)),
      Math.max(2, Math.floor(mainSteps * 0.72)),
      mainSteps - 1,
    );
    hesitateExtraMs = Math.max(18, Math.round(randomInt(25, 70) * speedScale));
  } else if (
    effectiveMidPauseProb > 0 &&
    mainSteps >= 8 &&
    randomFloat(0, 1) < effectiveMidPauseProb
  ) {
    hesitateStepIdx = clamp(
      Math.round(mainSteps * randomFloat(0.36, 0.56)),
      2,
      mainSteps - 2,
    );
    hesitateExtraMs = Math.max(12, Math.round(randomInt(16, 42) * speedScale));
  }

  const points = [];
  if (wasUntracked) {
    points.push({ x: startPos.x, y: startPos.y, delayMs: 0, phase: "init" });
  }

  for (let i = 1; i <= mainSteps; i += 1) {
    const p = i / mainSteps;
    const q = Math.pow(p, accelExp);
    const cubicEase = 3 * q * q - 2 * q * q * q;
    const u = 0.85 * cubicEase + 0.15 * q;
    const inv = 1 - u;

    let bx =
      inv * inv * inv * startPos.x +
      3 * inv * inv * u * cp1x +
      3 * inv * u * u * cp2x +
      u * u * u * primaryEndX;
    let by =
      inv * inv * inv * startPos.y +
      3 * inv * inv * u * cp1y +
      3 * inv * u * u * cp2y +
      u * u * u * primaryEndY;

    if (i < mainSteps && tremorPx > 0) {
      const envelope = Math.sin(Math.PI * p);
      const jitter = tremorPx * envelope;
      bx += randomFloat(-jitter, jitter);
      by += randomFloat(-jitter, jitter);
    }

    const px = i === mainSteps ? primaryEndX : Math.round(clamp(bx, boundMinX, boundMaxX));
    const py = i === mainSteps ? primaryEndY : Math.round(clamp(by, boundMinY, boundMaxY));

    let baseDelay;
    if (p < earlyEnd) {
      const k = 1 - p / earlyEnd;
      baseDelay = resolvedMotionStyle === "early_fast" ? 7 + k * k * 15 : 10 + k * k * 25;
    } else if (p <= decelStart) {
      const midCenter = (earlyEnd + decelStart) / 2;
      baseDelay =
        resolvedMotionStyle === "early_fast"
          ? 4.5 + Math.abs(p - midCenter) * 10
          : 5 + Math.abs(p - midCenter) * 12;
    } else {
      const k = (p - decelStart) / Math.max(0.05, 1 - decelStart);
      const tailGain = resolvedMotionStyle === "early_fast" ? 52 : 46;
      baseDelay = 10 + Math.pow(k, 1.5) * tailGain;
    }

    let rawDelay = Math.max(
      3,
      Math.round(baseDelay * delayScale * speedScale * randomFloat(0.78, 1.24)),
    );
    if (i === hesitateStepIdx) {
      rawDelay += hesitateExtraMs;
    }
    const delayMs = !wasUntracked && i === 1 ? 0 : rawDelay;

    points.push({ x: px, y: py, delayMs, phase: "main" });
  }

  let correctionSteps = 0;
  if (shouldOvershoot && overshootPoint) {
    correctionSteps = randomInt(3, 6);
    const cdx = toX - overshootPoint.x;
    const cdy = toY - overshootPoint.y;
    const cLen = Math.max(1, Math.hypot(cdx, cdy));
    const cnx = -cdy / cLen;
    const cny = cdx / cLen;
    const bow = (randomInt(0, 1) === 0 ? -1 : 1) * randomFloat(0.8, 2.2);

    for (let j = 1; j <= correctionSteps; j += 1) {
      const cp = j / correctionSteps;
      const cu = 1 - Math.pow(1 - cp, 2);
      const arc = Math.sin(Math.PI * cp) * bow;
      const cx =
        j === correctionSteps
          ? toX
          : Math.round(clamp(overshootPoint.x + cdx * cu + cnx * arc, boundMinX, boundMaxX));
      const cy =
        j === correctionSteps
          ? toY
          : Math.round(clamp(overshootPoint.y + cdy * cu + cny * arc, boundMinY, boundMaxY));

      const corrDelay =
        j === 1
          ? overshootPauseMs + Math.max(10, Math.round(randomInt(16, 30) * speedScale))
          : Math.max(12, Math.round(randomInt(22, 46) * speedScale));

      points.push({ x: cx, y: cy, delayMs: corrDelay, phase: "overshoot_correction" });
    }
  }

  let maxDeviationPx = 0;
  let plannedDurationMs = 0;
  for (let idx = 0; idx < points.length; idx += 1) {
    const pt = points[idx];
    plannedDurationMs += pt.delayMs;
    const dev = perpendicularDistance(pt.x, pt.y, startPos.x, startPos.y, toX, toY);
    if (dev > maxDeviationPx) maxDeviationPx = dev;

    if (!dryRun && pt.delayMs > 0) {
      await sleep(pt.delayMs);
    }
    const isLast = idx === points.length - 1;
    const moveOpts = isLast && label ? { steps: 1, label } : { steps: 1 };
    await page.mouse.move(pt.x, pt.y, moveOpts);
  }

  setCursorPosition(page, toX, toY);

  return {
    from: { ...startPos },
    to: { x: toX, y: toY },
    distance: Number(distance.toFixed(2)),
    motionStyle: resolvedMotionStyle,
    steps: points.length,
    mainSteps,
    correctionSteps,
    overshoot: shouldOvershoot,
    overshootPoint,
    overshootPauseMs,
    maxDeviationPx: Number(maxDeviationPx.toFixed(2)),
    durationMs: dryRun ? plannedDurationMs : Date.now() - startedAt,
    plannedDurationMs,
    points,
  };
}

/**
 * 마우스 휠 스크롤 헬퍼.
 */
export async function humanWheelScroll(
  page,
  totalDeltaY,
  {
    minTicks = 3,
    maxTicks = 7,
    minTickDelayMs = 18,
    maxTickDelayMs = 62,
    jitterRatio = 0.15,
    scrollStyle = "auto",
    sessionProfile = null,
    label = "scroll page",
    dryRun = false,
  } = {},
) {
  if (!page || !page.mouse || typeof page.mouse.wheel !== "function") {
    throw new TypeError("humanWheelScroll requires an ego-browser page instance with mouse.wheel()");
  }
  if (!Number.isFinite(totalDeltaY)) {
    throw new RangeError(`humanWheelScroll requires a finite totalDeltaY, got ${totalDeltaY}`);
  }
  if (minTicks < 1 || minTicks > maxTicks) {
    throw new RangeError(`humanWheelScroll invalid tick range: (${minTicks}, ${maxTicks})`);
  }
  if (scrollStyle !== "auto" && !SCROLL_STYLES.includes(scrollStyle)) {
    throw new RangeError(
      `humanWheelScroll invalid scrollStyle: "${scrollStyle}" (expected "auto" or ${SCROLL_STYLES.join(", ")})`,
    );
  }

  const resolvedScrollStyle =
    scrollStyle === "auto" ? randomChoice(SCROLL_STYLES) : scrollStyle;
  const speedScale =
    Number.isFinite(sessionProfile?.mouseSpeedScale) && sessionProfile.mouseSpeedScale > 0
      ? sessionProfile.mouseSpeedScale
      : 1.0;

  const startedAt = Date.now();
  const targetTotal = Math.round(totalDeltaY);
  if (targetTotal === 0) {
    return {
      totalDeltaY: 0,
      appliedDeltaY: 0,
      scrollStyle: resolvedScrollStyle,
      ticks: 0,
      tickDeltas: [],
      tickDelays: [],
      durationMs: 0,
    };
  }

  const sign = Math.sign(targetTotal);
  const absTotal = Math.abs(targetTotal);
  const desiredTicks = randomInt(minTicks, maxTicks);
  const tickCount = Math.min(desiredTicks, Math.max(1, absTotal));

  const weights = [];
  const breakIndices = new Set();

  if (resolvedScrollStyle === "flick_glide") {
    for (let i = 0; i < tickCount; i += 1) {
      const pos = tickCount > 1 ? i / (tickCount - 1) : 0;
      const glide = Math.exp(-2.15 * pos) + 0.14;
      const jitter = 1 + randomFloat(-jitterRatio, jitterRatio);
      weights.push(Math.max(0.05, glide * jitter));
    }
  } else if (resolvedScrollStyle === "stepped_clicks") {
    if (tickCount >= 5) {
      const numBreaks = randomInt(1, 2);
      if (numBreaks === 1) {
        breakIndices.add(randomInt(1, tickCount - 2));
      } else {
        const b1 = randomInt(1, Math.floor((tickCount - 1) / 2));
        const b2 = randomInt(Math.max(b1 + 1, Math.floor(tickCount / 2)), tickCount - 2);
        breakIndices.add(b1);
        if (b2 !== b1) breakIndices.add(b2);
      }
    } else if (tickCount >= 3) {
      breakIndices.add(randomInt(0, tickCount - 2));
    }

    let groupGain = randomFloat(0.85, 1.35);
    let inGroupIdx = 0;
    for (let i = 0; i < tickCount; i += 1) {
      const localDecay = Math.pow(0.76, inGroupIdx);
      const jitter = 1 + randomFloat(-jitterRatio, jitterRatio);
      weights.push(Math.max(0.05, groupGain * localDecay * jitter));
      if (breakIndices.has(i)) {
        groupGain = randomFloat(0.78, 1.32);
        inGroupIdx = 0;
      } else {
        inGroupIdx += 1;
      }
    }
  } else {
    for (let i = 0; i < tickCount; i += 1) {
      const pos = (i + 0.5) / tickCount;
      const bell = Math.exp(-Math.pow((pos - 0.38) / 0.34, 2)) + 0.18;
      const jitter = 1 + randomFloat(-jitterRatio, jitterRatio);
      weights.push(Math.max(0.05, bell * jitter));
    }
  }

  const sumWeights = weights.reduce((acc, w) => acc + w, 0);
  const magnitudes = [];
  let remaining = absTotal;

  for (let i = 0; i < tickCount; i += 1) {
    const slotsLeft = tickCount - 1 - i;
    if (i === tickCount - 1) {
      magnitudes.push(Math.max(1, remaining));
    } else {
      const ideal = Math.round((absTotal * weights[i]) / sumWeights);
      const bounded = clamp(ideal, 1, Math.max(1, remaining - slotsLeft));
      magnitudes.push(bounded);
      remaining -= bounded;
    }
  }

  if (tickCount >= 2 && magnitudes.every((m) => m === magnitudes[0]) && absTotal >= tickCount + 2) {
    const peakIdx = resolvedScrollStyle === "flick_glide" ? 0 : Math.min(1, tickCount - 1);
    const tailIdx = tickCount - 1;
    if (peakIdx !== tailIdx && magnitudes[tailIdx] > 1) {
      magnitudes[peakIdx] += 1;
      magnitudes[tailIdx] -= 1;
    }
  }

  const tickDeltas = magnitudes.map((m) => sign * m);
  const tickDelays = [];
  let appliedDeltaY = 0;
  let plannedDurationMs = 0;

  for (let i = 0; i < tickDeltas.length; i += 1) {
    const dy = tickDeltas[i];
    await page.mouse.wheel(0, dy, { label });
    appliedDeltaY += dy;

    if (i < tickDeltas.length - 1) {
      let delay;
      const span = maxTickDelayMs - minTickDelayMs;
      const progress = i / Math.max(1, tickDeltas.length - 2);

      if (resolvedScrollStyle === "stepped_clicks" && breakIndices.has(i)) {
        const breakLo = Math.max(75, maxTickDelayMs + 13);
        const breakHi = Math.max(138, Math.min(162, maxTickDelayMs + 76));
        const rawBreak = randomInt(breakLo, Math.max(breakLo, breakHi));
        delay =
          sessionProfile != null ? clamp(Math.round(rawBreak * speedScale), 75, 162) : rawBreak;
      } else if (resolvedScrollStyle === "flick_glide") {
        const lo = clamp(
          Math.round(minTickDelayMs + span * 0.1 * progress),
          minTickDelayMs,
          maxTickDelayMs,
        );
        const hi = clamp(
          Math.round(minTickDelayMs + span * (0.4 + 0.6 * progress)),
          lo,
          maxTickDelayMs,
        );
        delay = randomInt(lo, hi);
        if (sessionProfile != null) {
          delay = Math.max(10, Math.round(delay * speedScale));
        }
      } else {
        const tailBias = 0.72 + progress * 0.52;
        const lo = clamp(
          Math.round(minTickDelayMs + span * 0.12 * progress),
          minTickDelayMs,
          maxTickDelayMs,
        );
        const hi = clamp(
          Math.round(minTickDelayMs + span * Math.min(1, tailBias)),
          lo,
          maxTickDelayMs,
        );
        delay = randomInt(lo, hi);
        if (sessionProfile != null) {
          delay = Math.max(10, Math.round(delay * speedScale));
        }
      }

      tickDelays.push(delay);
      plannedDurationMs += delay;
      if (!dryRun && delay > 0) {
        await sleep(delay);
      }
    }
  }

  return {
    totalDeltaY: targetTotal,
    appliedDeltaY,
    scrollStyle: resolvedScrollStyle,
    ticks: tickDeltas.length,
    tickDeltas,
    tickDelays,
    durationMs: dryRun ? plannedDurationMs : Date.now() - startedAt,
  };
}

function buildReadingIntervals(targetMs, count, readingPattern = "careful_reader") {
  if (count <= 0) return { intervals: [], modes: [] };
  if (count === 1) return { intervals: [targetMs], modes: ["deep"] };

  let modes;
  if (readingPattern === "skimmer") {
    modes = Array.from({ length: count }, () => (randomInt(0, 99) < 70 ? "skim" : "deep"));
  } else if (readingPattern === "careful_reader") {
    modes = Array.from({ length: count }, () => (randomInt(0, 99) < 30 ? "skim" : "deep"));
  } else if (readingPattern === "back_and_forth") {
    modes = Array.from({ length: count }, () => (randomInt(0, 99) < 48 ? "skim" : "deep"));
  } else if (readingPattern === "photo_pauser") {
    modes = Array.from({ length: count }, () => (randomInt(0, 99) < 58 ? "skim" : "deep"));
    if (count >= 4) {
      const burstStart = randomInt(0, count - 3);
      modes[burstStart] = "skim";
      modes[burstStart + 1] = "skim";
      modes[burstStart + 2] = "deep";
    }
  } else {
    modes = Array.from({ length: count }, () => (randomInt(0, 99) < 48 ? "skim" : "deep"));
  }

  if (count >= 4) {
    const betweenIndices = Array.from({ length: count - 2 }, (_, idx) => idx + 1);
    const hasSkimBetween = betweenIndices.some((idx) => modes[idx] === "skim");
    const hasDeepBetween = betweenIndices.some((idx) => modes[idx] === "deep");
    if (!hasSkimBetween) {
      modes[betweenIndices[randomInt(0, betweenIndices.length - 1)]] = "skim";
    }
    if (!hasDeepBetween) {
      const candidates = betweenIndices.filter(
        (idx) => modes[idx] !== "skim" || betweenIndices.length === 1,
      );
      const pick =
        candidates.length > 0
          ? candidates[randomInt(0, candidates.length - 1)]
          : betweenIndices[betweenIndices.length - 1];
      modes[pick] = "deep";
      if (!betweenIndices.some((idx) => modes[idx] === "skim")) {
        modes[betweenIndices[0] === pick ? betweenIndices[1] : betweenIndices[0]] = "skim";
      }
    }
  } else {
    if (!modes.includes("skim")) modes[0] = "skim";
    if (!modes.includes("deep")) modes[count - 1] = "deep";
  }

  const rawWeights = modes.map((mode) => {
    if (readingPattern === "skimmer") {
      return mode === "skim" ? randomInt(380, 920) : randomInt(1900, 3900);
    }
    if (readingPattern === "back_and_forth") {
      return mode === "skim" ? randomInt(360, 840) : randomInt(2800, 5800);
    }
    if (readingPattern === "photo_pauser") {
      return mode === "skim" ? randomInt(380, 880) : randomInt(3400, 6400);
    }
    return mode === "skim" ? randomInt(450, 1150) : randomInt(2200, 5500);
  });

  const ensureContrast = (indices) => {
    if (indices.length < 2) return;
    let minIdx = indices[0];
    let maxIdx = indices[0];
    for (const idx of indices) {
      if (rawWeights[idx] < rawWeights[minIdx]) minIdx = idx;
      if (rawWeights[idx] > rawWeights[maxIdx]) maxIdx = idx;
    }
    if (rawWeights[maxIdx] < rawWeights[minIdx] * 2.6) {
      rawWeights[minIdx] = randomInt(420, 700);
      rawWeights[maxIdx] = randomInt(2600, 4400);
    }
  };
  ensureContrast(Array.from({ length: count }, (_, idx) => idx));
  if (count >= 4) {
    ensureContrast(Array.from({ length: count - 2 }, (_, idx) => idx + 1));
  }

  const sumWeights = rawWeights.reduce((acc, w) => acc + w, 0);
  const intervals = [];
  let assigned = 0;
  for (let i = 0; i < count; i += 1) {
    if (i === count - 1) {
      intervals.push(Math.max(1, targetMs - assigned));
    } else {
      const part = Math.max(1, Math.round((targetMs * rawWeights[i]) / sumWeights));
      intervals.push(part);
      assigned += part;
    }
  }

  const diff = targetMs - intervals.reduce((a, b) => a + b, 0);
  if (diff !== 0) {
    let largestIdx = 0;
    for (let i = 1; i < intervals.length; i += 1) {
      if (intervals[i] > intervals[largestIdx]) largestIdx = i;
    }
    intervals[largestIdx] = Math.max(1, intervals[largestIdx] + diff);
  }

  return { intervals, modes };
}

/**
 * 읽기 전용 DOM 조회: plain CSS 셀렉터의 뷰포트 기준 경계 사각형과 hit-test 결과를 반환.
 * (상위 문서 및 접근 가능한 동일 출처 iframe 지원, DOM 조작/합성 이벤트 0건)
 */
async function inspectElementGeometry(page, cssSelector) {
  return page.evaluate((sel) => {
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1280;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 800;
    const maxScrollY = Math.max(
      0,
      (document.documentElement.scrollHeight || 0) - viewportHeight,
    );

    function resolveInDoc(doc, offsetX, offsetY, frameEl) {
      let nodes = null;
      try {
        nodes = doc.querySelectorAll(sel);
      } catch {
        return { found: false, invalidSelector: true };
      }
      if (!nodes || nodes.length === 0) return null;

      let el = null;
      let rectRaw = null;
      const docWin = doc.defaultView || window;
      for (const candidate of nodes) {
        const style = docWin.getComputedStyle(candidate);
        if (style && (style.display === "none" || style.visibility === "hidden")) {
          continue;
        }
        const cr = candidate.getBoundingClientRect();
        if (cr && cr.width > 0 && cr.height > 0) {
          el = candidate;
          rectRaw = cr;
          break;
        }
      }

      if (!el) {
        const first = nodes[0];
        const r = first.getBoundingClientRect();
        return {
          found: true,
          visible: false,
          inIframe: Boolean(frameEl),
          rect: {
            left: r ? r.left + offsetX : 0,
            top: r ? r.top + offsetY : 0,
            right: r ? r.right + offsetX : 0,
            bottom: r ? r.bottom + offsetY : 0,
            width: r ? r.width : 0,
            height: r ? r.height : 0,
          },
          viewport: { width: viewportWidth, height: viewportHeight },
          scrollY: window.scrollY || 0,
          maxScrollY,
          hitMatches: false,
        };
      }

      const r = rectRaw;
      const rect = {
        left: r.left + offsetX,
        top: r.top + offsetY,
        right: r.right + offsetX,
        bottom: r.bottom + offsetY,
        width: r.width,
        height: r.height,
      };

      const visLeft = Math.max(0, rect.left);
      const visRight = Math.min(viewportWidth, rect.right);
      const visTop = Math.max(0, rect.top);
      const visBottom = Math.min(viewportHeight, rect.bottom);

      let hitMatches = false;
      if (visRight - visLeft >= 2 && visBottom - visTop >= 2) {
        const cx = (visLeft + visRight) / 2;
        const cy = (visTop + visBottom) / 2;
        if (frameEl) {
          const topHit = document.elementFromPoint(cx, cy);
          const localHit = doc.elementFromPoint(cx - offsetX, cy - offsetY);
          const topOk = topHit === frameEl || (topHit && frameEl.contains(topHit));
          const localOk =
            localHit === el ||
            el.contains(localHit) ||
            (localHit && localHit.contains(el));
          hitMatches = Boolean(topOk && localOk);
        } else {
          const hit = document.elementFromPoint(cx, cy);
          hitMatches = Boolean(
            hit === el || el.contains(hit) || (hit && hit.contains(el)),
          );
        }
      }

      return {
        found: true,
        visible: true,
        inIframe: Boolean(frameEl),
        rect,
        viewport: { width: viewportWidth, height: viewportHeight },
        scrollY: window.scrollY || 0,
        maxScrollY,
        hitMatches,
      };
    }

    const topResult = resolveInDoc(document, 0, 0, null);
    if (topResult) return topResult;

    const frames = document.querySelectorAll("iframe");
    for (const frame of frames) {
      try {
        const frameDoc = frame.contentDocument;
        if (!frameDoc) continue;
        const fr = frame.getBoundingClientRect();
        if (fr.width <= 0 || fr.height <= 0) continue;
        const nested = resolveInDoc(frameDoc, fr.left, fr.top, frame);
        if (nested) return nested;
      } catch {
        // Cross-origin iframe는 건너뜀
      }
    }

    return {
      found: false,
      visible: false,
      inIframe: false,
      rect: null,
      viewport: { width: viewportWidth, height: viewportHeight },
      scrollY: window.scrollY || 0,
      maxScrollY,
      hitMatches: false,
    };
  }, cssSelector);
}

/** 뷰포트 밖 요소를 가시 영역으로 스크롤하는 내부 헬퍼. */
async function scrollElementIntoComfortableBand(
  page,
  selector,
  {
    maxScrollSteps = 12,
    minScrollPauseMs = 110,
    maxScrollPauseMs = 220,
    dryRun = false,
    sharedMoveOpts = {},
    sharedScrollOpts = {},
  } = {},
) {
  let geo = await inspectElementGeometry(page, selector);
  let scrolledSteps = 0;
  let wheelTicks = 0;

  if (!geo || !geo.found || !geo.visible || !geo.rect) {
    return { geo, scrolledSteps, wheelTicks };
  }

  const isFullyInViewport = (g) =>
    g.rect.top >= 0 &&
    g.rect.bottom <= g.viewport.height &&
    g.rect.left >= 0 &&
    g.rect.right <= g.viewport.width;

  const targetRatio = randomFloat(0.26, 0.74);

  const isInComfortableBand = (g) => {
    const vpH = g.viewport.height;
    const bandTop = Math.round(vpH * 0.22);
    const bandBottom = Math.round(vpH * 0.78);
    if (g.rect.height >= bandBottom - bandTop) {
      return g.rect.top < bandBottom && g.rect.bottom > bandTop;
    }
    const elCenterY = (g.rect.top + g.rect.bottom) / 2;
    return (
      g.rect.top >= 4 &&
      g.rect.bottom <= vpH - 4 &&
      elCenterY >= bandTop &&
      elCenterY <= bandBottom
    );
  };

  if (!isFullyInViewport(geo)) {
    const vpW = geo.viewport.width;
    const vpH = geo.viewport.height;
    const scrollMouseX = Math.round(vpW * (randomInt(36, 64) / 100));
    const scrollMouseY = Math.round(vpH * (randomInt(34, 66) / 100));
    await humanMoveMouse(page, scrollMouseX, scrollMouseY, {
      viewport: geo.viewport,
      label: "position cursor for wheel scroll",
      dryRun,
      forceOvershoot: false,
      ...sharedMoveOpts,
    });

    let stallCount = 0;
    for (let step = 0; step < maxScrollSteps; step += 1) {
      if (isInComfortableBand(geo)) break;

      const prevTop = geo.rect.top;
      const elCenterY = (geo.rect.top + geo.rect.bottom) / 2;
      const desiredCenterY = geo.viewport.height * targetRatio;
      const diffY = elCenterY - desiredCenterY;
      const direction = Math.sign(diffY) || 1;

      if (
        (direction < 0 && geo.scrollY <= 0) ||
        (direction > 0 && typeof geo.maxScrollY === "number" && geo.scrollY >= geo.maxScrollY)
      ) {
        break;
      }

      const maxChunk = randomInt(260, 480);
      const deltaY = Math.round(
        Math.min(Math.max(Math.abs(diffY), 140), maxChunk) * direction,
      );

      const scrollRes = await humanWheelScroll(page, deltaY, {
        label: "scroll toward target element",
        dryRun,
        ...sharedScrollOpts,
      });
      scrolledSteps += 1;
      wheelTicks += scrollRes.ticks;

      if (maxScrollPauseMs > 0) {
        await randomWait(minScrollPauseMs, maxScrollPauseMs, { dryRun });
      }

      const nextGeo = await inspectElementGeometry(page, selector);
      if (!nextGeo || !nextGeo.found || !nextGeo.visible || !nextGeo.rect) {
        geo = nextGeo;
        break;
      }
      if (Math.abs(nextGeo.rect.top - prevTop) < 1) {
        stallCount += 1;
        geo = nextGeo;
        if (stallCount >= 2) break;
      } else {
        stallCount = 0;
        geo = nextGeo;
      }
    }
  }

  return { geo, scrolledSteps, wheelTicks };
}

/** 요소 가시 영역 내 클릭/호버 안전 좌표 계산. */
function pickSafeElementPoint(geo) {
  const vpW = geo.viewport.width;
  const vpH = geo.viewport.height;
  const visLeft = Math.max(0, geo.rect.left);
  const visRight = Math.min(vpW, geo.rect.right);
  const visTop = Math.max(0, geo.rect.top);
  const visBottom = Math.min(vpH, geo.rect.bottom);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;

  if (visW < 2 || visH < 2) return null;

  const centerX = (visLeft + visRight) / 2;
  const centerY = (visTop + visBottom) / 2;

  const marginX = visW >= 8 ? 3 : Math.min(1, Math.floor((visW - 1) / 2));
  const marginY = visH >= 8 ? 3 : Math.min(1, Math.floor((visH - 1) / 2));
  const safeLeft = visLeft + marginX;
  const safeRight = visRight - marginX;
  const safeTop = visTop + marginY;
  const safeBottom = visBottom - marginY;

  const halfRangeX = Math.max(0, Math.min(visW * 0.3, (safeRight - safeLeft) / 2));
  const halfRangeY = Math.max(0, Math.min(visH * 0.3, (safeBottom - safeTop) / 2));

  const targetX = Math.round(clamp(centerX + randomTriangular(halfRangeX), safeLeft, safeRight));
  const targetY = Math.round(clamp(centerY + randomTriangular(halfRangeY), safeTop, safeBottom));

  return {
    targetX,
    targetY,
    safeLeft: Math.ceil(safeLeft),
    safeRight: Math.floor(safeRight),
    safeTop: Math.ceil(safeTop),
    safeBottom: Math.floor(safeBottom),
  };
}

/**
 * isTrusted=true 네이티브 클릭 헬퍼.
 * - 뷰포트 밖 요소는 스크롤 후 클릭합니다.
 * - @ref / loc= / 가려진 요소 등은 ego-browser 네이티브 page.click으로 폴백합니다.
 */
export async function humanClick(
  page,
  selectorOrCoords,
  {
    label = "click target element",
    strategy = "auto",
    button = "left",
    clickCount = 1,
    minDelayMs = 45,
    maxDelayMs = 115,
    delay,
    minSettleMs = 70,
    maxSettleMs = 220,
    minScrollPauseMs = 110,
    maxScrollPauseMs = 220,
    maxScrollSteps = 12,
    timeout,
    force = false,
    waitForVisible = false,
    dryRun = false,
    sessionProfile = null,
    moveOptions = {},
    scrollOptions = {},
  } = {},
) {
  if (!page) {
    throw new TypeError("humanClick requires an ego-browser page instance");
  }

  const pauseScale =
    Number.isFinite(sessionProfile?.pauseScale) && sessionProfile.pauseScale > 0
      ? sessionProfile.pauseScale
      : 1.0;
  const effMinSettleMs =
    sessionProfile != null && minSettleMs > 0
      ? Math.max(15, Math.round(minSettleMs * pauseScale))
      : minSettleMs;
  const effMaxSettleMs =
    sessionProfile != null && maxSettleMs > 0
      ? Math.max(effMinSettleMs, Math.round(maxSettleMs * pauseScale))
      : maxSettleMs;
  const sharedMoveOpts =
    sessionProfile != null && !("sessionProfile" in moveOptions)
      ? { sessionProfile, ...moveOptions }
      : moveOptions;
  const sharedScrollOpts =
    sessionProfile != null && !("sessionProfile" in scrollOptions)
      ? { sessionProfile, ...scrollOptions }
      : scrollOptions;

  const clickDelay = Number.isFinite(delay) ? delay : randomInt(minDelayMs, maxDelayMs);

  // 1) 좌표 객체({ x, y }) 직접 전달 경로
  if (
    selectorOrCoords &&
    typeof selectorOrCoords === "object" &&
    Number.isFinite(selectorOrCoords.x) &&
    Number.isFinite(selectorOrCoords.y)
  ) {
    const x = Math.round(selectorOrCoords.x);
    const y = Math.round(selectorOrCoords.y);
    const motion = await humanMoveMouse(page, x, y, {
      label: "move cursor to coordinates",
      dryRun,
      ...sharedMoveOpts,
    });
    if (effMaxSettleMs > 0) {
      await randomWait(effMinSettleMs, effMaxSettleMs, { dryRun });
    }
    await page.mouse.click(x, y, {
      button,
      clickCount,
      delay: clickDelay,
      label,
    });
    setCursorPosition(page, x, y);
    return {
      method: "mouse.click",
      isTrusted: true,
      delay: clickDelay,
      scrolledSteps: 0,
      wheelTicks: 0,
      x,
      y,
      motion,
    };
  }

  if (typeof selectorOrCoords !== "string" || !selectorOrCoords.trim()) {
    throw new TypeError("humanClick requires a non-empty selector string or { x, y } object");
  }

  const selector = selectorOrCoords.trim();

  if (waitForVisible && typeof page.waitForSelector === "function") {
    await page.waitForSelector(selector, {
      state: "visible",
      ...(timeout != null ? { timeout } : {}),
    });
  }

  let scrolledSteps = 0;
  let wheelTicks = 0;
  let geo = null;

  if (isPlainCssSelector(selector) && typeof page.evaluate === "function") {
    ({ geo, scrolledSteps, wheelTicks } = await scrollElementIntoComfortableBand(page, selector, {
      maxScrollSteps,
      minScrollPauseMs,
      maxScrollPauseMs,
      dryRun,
      sharedMoveOpts,
      sharedScrollOpts,
    }));
  }

  const canUseMouseCoords =
    strategy !== "selector" &&
    geo &&
    geo.found &&
    geo.visible &&
    geo.rect &&
    (strategy === "mouse" || geo.hitMatches);

  if (canUseMouseCoords) {
    const picked = pickSafeElementPoint(geo);
    if (picked) {
      const { targetX, targetY } = picked;
      const motion = await humanMoveMouse(page, targetX, targetY, {
        viewport: geo.viewport,
        label: "move cursor to element",
        dryRun,
        ...sharedMoveOpts,
      });
      if (effMaxSettleMs > 0) {
        await randomWait(effMinSettleMs, effMaxSettleMs, { dryRun });
      }
      await page.mouse.click(targetX, targetY, {
        button,
        clickCount,
        delay: clickDelay,
        label,
      });
      setCursorPosition(page, targetX, targetY);

      return {
        method: "mouse.click",
        isTrusted: true,
        delay: clickDelay,
        scrolledSteps,
        wheelTicks,
        x: targetX,
        y: targetY,
        selector,
        motion,
      };
    }
  }

  if (strategy === "mouse") {
    throw new Error(
      `humanClick(strategy="mouse") could not resolve visible viewport coordinates for "${selector}"`,
    );
  }

  const clickOpts = {
    button,
    clickCount,
    delay: clickDelay,
    label,
  };
  if (force) clickOpts.force = true;
  if (timeout != null) clickOpts.timeout = timeout;

  await page.click(selector, clickOpts);
  return {
    method: "page.click",
    isTrusted: true,
    delay: clickDelay,
    scrolledSteps,
    wheelTicks,
    selector,
  };
}

/**
 * isTrusted=true 네이티브 호버 헬퍼 (드롭다운·서브메뉴·툴팁용).
 * - 뷰포트 밖 요소는 스크롤 후 포인터를 이동합니다.
 * - plain CSS 불가 시 ego-browser 네이티브 page.hover(selector, { label })로 폴백합니다.
 */
export async function humanHover(
  page,
  selectorOrCoords,
  {
    label = "hover over target element",
    strategy = "auto",
    minHoverMs = 180,
    maxHoverMs = 520,
    microJitter = true,
    minScrollPauseMs = 110,
    maxScrollPauseMs = 220,
    maxScrollSteps = 12,
    timeout,
    waitForVisible = false,
    dryRun = false,
    sessionProfile = null,
    moveOptions = {},
    scrollOptions = {},
  } = {},
) {
  if (!page) {
    throw new TypeError("humanHover requires an ego-browser page instance");
  }
  if (!Number.isFinite(minHoverMs) || !Number.isFinite(maxHoverMs) || minHoverMs < 0 || minHoverMs > maxHoverMs) {
    throw new RangeError(`humanHover invalid hover duration range: (${minHoverMs}, ${maxHoverMs})`);
  }

  const dwellScale =
    Number.isFinite(sessionProfile?.dwellScale) && sessionProfile.dwellScale > 0
      ? sessionProfile.dwellScale
      : 1.0;
  const effMinHoverMs =
    sessionProfile != null && minHoverMs > 0
      ? Math.max(40, Math.round(minHoverMs * dwellScale))
      : minHoverMs;
  const effMaxHoverMs =
    sessionProfile != null && maxHoverMs > 0
      ? Math.max(effMinHoverMs, Math.round(maxHoverMs * dwellScale))
      : maxHoverMs;
  const sharedMoveOpts =
    sessionProfile != null && !("sessionProfile" in moveOptions)
      ? { sessionProfile, ...moveOptions }
      : moveOptions;
  const sharedScrollOpts =
    sessionProfile != null && !("sessionProfile" in scrollOptions)
      ? { sessionProfile, ...scrollOptions }
      : scrollOptions;

  const hoverMs = effMaxHoverMs > 0 ? randomInt(effMinHoverMs, effMaxHoverMs) : 0;

  const performHoverDwell = async (baseX, baseY, bounds) => {
    let finalX = baseX;
    let finalY = baseY;
    let microJitterApplied = false;

    if (microJitter && page.mouse && typeof page.mouse.move === "function") {
      const preMs = hoverMs > 0 ? Math.round(hoverMs * randomFloat(0.36, 0.62)) : 0;
      const postMs = Math.max(0, hoverMs - preMs);
      if (!dryRun && preMs > 0) {
        await sleep(preMs);
      }

      const candidates = shuffleArray([
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
        [1, 1],
        [1, -1],
        [-1, 1],
        [-1, -1],
      ]);
      for (const [sx, sy] of candidates) {
        const mag = randomInt(2, 5);
        const dx = sx === 0 ? 0 : sx * (sy === 0 ? mag : Math.max(2, Math.round(mag * 0.72)));
        const dy = sy === 0 ? 0 : sy * (sx === 0 ? mag : Math.max(2, Math.round(mag * 0.72)));
        const jx = Math.round(clamp(baseX + dx, bounds.minX, bounds.maxX));
        const jy = Math.round(clamp(baseY + dy, bounds.minY, bounds.maxY));
        const dist = Math.hypot(jx - baseX, jy - baseY);
        if (dist >= 1.5 && dist <= 6) {
          await page.mouse.move(jx, jy, { steps: 1 });
          setCursorPosition(page, jx, jy);
          finalX = jx;
          finalY = jy;
          microJitterApplied = true;
          break;
        }
      }

      if (!dryRun && postMs > 0) {
        await sleep(postMs);
      }
    } else if (!dryRun && hoverMs > 0) {
      await sleep(hoverMs);
    }

    return { finalX, finalY, microJitterApplied };
  };

  // 1) 좌표 객체({ x, y }) 직접 전달 경로
  if (
    selectorOrCoords &&
    typeof selectorOrCoords === "object" &&
    Number.isFinite(selectorOrCoords.x) &&
    Number.isFinite(selectorOrCoords.y)
  ) {
    const x = Math.round(selectorOrCoords.x);
    const y = Math.round(selectorOrCoords.y);
    const vp = await measureViewport(page);
    const motion = await humanMoveMouse(page, x, y, {
      viewport: vp,
      label,
      dryRun,
      ...sharedMoveOpts,
    });
    const { finalX, finalY, microJitterApplied } = await performHoverDwell(x, y, {
      minX: Math.min(1, x),
      maxX: Math.max((vp.width || 1280) - 1, x),
      minY: Math.min(1, y),
      maxY: Math.max((vp.height || 800) - 1, y),
    });
    return {
      method: "mouse.move",
      isTrusted: true,
      x: finalX,
      y: finalY,
      hoverMs,
      scrolledSteps: 0,
      wheelTicks: 0,
      microJitterApplied,
      motion,
    };
  }

  if (typeof selectorOrCoords !== "string" || !selectorOrCoords.trim()) {
    throw new TypeError("humanHover requires a non-empty selector string or { x, y } object");
  }

  const selector = selectorOrCoords.trim();

  if (waitForVisible && typeof page.waitForSelector === "function") {
    await page.waitForSelector(selector, {
      state: "visible",
      ...(timeout != null ? { timeout } : {}),
    });
  }

  let scrolledSteps = 0;
  let wheelTicks = 0;
  let geo = null;

  if (isPlainCssSelector(selector) && typeof page.evaluate === "function") {
    ({ geo, scrolledSteps, wheelTicks } = await scrollElementIntoComfortableBand(page, selector, {
      maxScrollSteps,
      minScrollPauseMs,
      maxScrollPauseMs,
      dryRun,
      sharedMoveOpts,
      sharedScrollOpts,
    }));
  }

  const canUseMouseCoords =
    strategy !== "selector" &&
    geo &&
    geo.found &&
    geo.visible &&
    geo.rect &&
    (strategy === "mouse" || geo.hitMatches);

  if (canUseMouseCoords) {
    const picked = pickSafeElementPoint(geo);
    if (picked) {
      const { targetX, targetY, safeLeft, safeRight, safeTop, safeBottom } = picked;
      const motion = await humanMoveMouse(page, targetX, targetY, {
        viewport: geo.viewport,
        label,
        dryRun,
        ...sharedMoveOpts,
      });
      const { finalX, finalY, microJitterApplied } = await performHoverDwell(targetX, targetY, {
        minX: safeLeft,
        maxX: safeRight,
        minY: safeTop,
        maxY: safeBottom,
      });

      return {
        method: "mouse.move",
        isTrusted: true,
        x: finalX,
        y: finalY,
        hoverMs,
        scrolledSteps,
        wheelTicks,
        microJitterApplied,
        selector,
        motion,
      };
    }
  }

  if (strategy === "mouse") {
    throw new Error(
      `humanHover(strategy="mouse") could not resolve visible viewport coordinates for "${selector}"`,
    );
  }

  if (typeof page.hover !== "function") {
    throw new TypeError("humanHover fallback requires page.hover() on the page instance");
  }

  const hoverOpts = { label };
  if (timeout != null) hoverOpts.timeout = timeout;
  await page.hover(selector, hoverOpts);

  if (!dryRun && hoverMs > 0) {
    await sleep(hoverMs);
  }

  return {
    method: "page.hover",
    isTrusted: true,
    x: null,
    y: null,
    hoverMs,
    scrolledSteps,
    wheelTicks,
    microJitterApplied: false,
    selector,
    motion: null,
  };
}

/**
 * 범용 보안/CAPTCHA/2FA/로그인 재인증 확인 감지기 & 즉시 task.handOff() 헬퍼.
 *
 * - 오탐 방지: <article> / [role="article"] / <script> / <style> / <code> / <pre> 내 본문 제외,
 *   16진 해시 및 UUID ID 내 '2fa' 제외, 모든 DOM 룰에 가시성 검사 적용
 * - extraRules 플러그인: [{ category, label, urlPatterns?, selectors?, textPatterns? }]로 규칙 확장 가능
 * - 감지 시 자동 진행을 중단하고 즉시 await task.handOff() 호출
 */
export async function checkSecurityChallengeAndHandOff(
  page,
  task,
  { autoHandOff = true, extraRules = [] } = {},
) {
  if (!page) {
    throw new TypeError("checkSecurityChallengeAndHandOff requires an ego-browser page instance");
  }
  if (!Array.isArray(extraRules)) {
    throw new TypeError("checkSecurityChallengeAndHandOff extraRules must be an array");
  }

  let currentUrl = "";
  try {
    currentUrl = String((await page.url()) || "");
  } catch {
    currentUrl = "";
  }

  const lowerUrl = currentUrl.toLowerCase();
  const signals = [];
  let category = null;

  const mark = (cat, signal) => {
    signals.push(signal);
    if (!category) category = cat;
  };

  const matchPattern = (text, lowerText, pattern) => {
    if (pattern instanceof RegExp) {
      return pattern.test(text) || pattern.test(lowerText);
    }
    if (typeof pattern === "string" && pattern.length > 0) {
      return lowerText.includes(pattern.toLowerCase());
    }
    return false;
  };

  // 1) 전 웹 공통 URL 패턴 검사
  if (
    lowerUrl.includes("google.com/recaptcha") ||
    lowerUrl.includes("hcaptcha.com") ||
    /(?:^|\/)captcha(?:\.[a-z0-9]+)?(?:[/?#]|$)/.test(lowerUrl)
  ) {
    mark("captcha", `url:${currentUrl}`);
  } else if (
    /(?:^|\/)(?:2fa|mfa|otp|totp|two-factor|twofactor|verify-device|device-confirm|second-factor)(?:\.[a-z0-9]+)?(?:[/?#]|$)/.test(
      lowerUrl,
    )
  ) {
    mark("two_factor_auth", `url:${currentUrl}`);
  } else if (
    /(?:^|\/)(?:login|signin|sign-in|log-in|reauth|re-auth)(?:\.[a-z0-9]+)?(?:[/?#]|$)/.test(
      lowerUrl,
    ) ||
    /(?:^|\/)(?:auth|account|accounts|sso|session)\/(?:login|signin|sign-in|reauth|expired)(?:[/?#.]|$)/.test(
      lowerUrl,
    ) ||
    /(?:^|\/)sso(?:\.[a-z0-9]+)?(?:[/?#]|$)/.test(lowerUrl) ||
    /^https?:\/\/(?:login|signin)\.[^/]+\/(?:$|[?#])/.test(lowerUrl)
  ) {
    mark("login_reauth", `url:${currentUrl}`);
  } else if (
    lowerUrl.includes("challenges.cloudflare.com") ||
    lowerUrl.includes("__cf_chl_") ||
    /(?:^|\/)(?:bot[-_]?check|human[-_]?verify|abnormal[-_]?access)(?:\.[a-z0-9]+)?(?:[/?#]|$)/.test(
      lowerUrl,
    )
  ) {
    mark("bot_verification", `url:${currentUrl}`);
  }

  // extraRules URL 패턴 검사
  for (const rule of extraRules) {
    if (!rule || typeof rule !== "object") continue;
    const ruleCat = typeof rule.category === "string" && rule.category ? rule.category : "custom_challenge";
    const ruleLabel = typeof rule.label === "string" && rule.label ? rule.label : "custom_rule";
    if (Array.isArray(rule.urlPatterns)) {
      for (const pat of rule.urlPatterns) {
        if (matchPattern(currentUrl, lowerUrl, pat)) {
          mark(ruleCat, `extra_url:${ruleLabel}`);
          break;
        }
      }
    }
  }

  // extraRules DOM 셀렉터 직렬화 준비
  const extraDomRules = extraRules
    .filter((r) => r && typeof r === "object" && Array.isArray(r.selectors) && r.selectors.length > 0)
    .map((r) => ({
      category: typeof r.category === "string" && r.category ? r.category : "custom_challenge",
      label: `extra_dom:${typeof r.label === "string" && r.label ? r.label : "custom_rule"}`,
      selectors: r.selectors.filter((s) => typeof s === "string" && s.trim().length > 0),
    }))
    .filter((r) => r.selectors.length > 0);

  // 2) 읽기 전용 DOM(iframe 포함, 가시성 검사) 및 UI 텍스트 검사
  let domInspection = null;
  if (typeof page.evaluate === "function") {
    try {
      domInspection = await page.evaluate((customDomRules) => {
        const isVisible = (el) => {
          if (!el) return false;
          let cur = el;
          let depth = 0;
          while (cur && depth < 32) {
            if (cur.hidden === true) return false;
            if (typeof cur.getAttribute === "function") {
              const ariaHidden = cur.getAttribute("aria-hidden");
              if (typeof ariaHidden === "string" && ariaHidden.toLowerCase() === "true") {
                return false;
              }
            }
            const docWin = (cur.ownerDocument && cur.ownerDocument.defaultView) || window;
            const style =
              docWin && typeof docWin.getComputedStyle === "function"
                ? docWin.getComputedStyle(cur)
                : null;
            if (
              style &&
              (style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse" ||
                style.opacity === "0")
            ) {
              return false;
            }
            cur = cur.parentElement && cur.parentElement.nodeType === 1 ? cur.parentElement : null;
            depth += 1;
          }
          const rect = el.getBoundingClientRect();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        };

        const SKIP_TEXT_TAGS = {
          ARTICLE: true,
          SCRIPT: true,
          STYLE: true,
          NOSCRIPT: true,
          TEMPLATE: true,
          PRE: true,
          CODE: true,
          SVG: true,
        };

        const isExcludedOrHiddenForText = (el) => {
          if (!el) return true;
          const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
          if (SKIP_TEXT_TAGS[tag]) return true;
          if (el.hidden === true) return true;
          if (typeof el.getAttribute === "function") {
            const role = el.getAttribute("role");
            if (typeof role === "string" && role.toLowerCase() === "article") return true;
            const ariaHidden = el.getAttribute("aria-hidden");
            if (typeof ariaHidden === "string" && ariaHidden.toLowerCase() === "true") return true;
          }
          const docWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
          const style =
            docWin && typeof docWin.getComputedStyle === "function"
              ? docWin.getComputedStyle(el)
              : null;
          if (
            style &&
            (style.display === "none" ||
              style.visibility === "hidden" ||
              style.visibility === "collapse" ||
              style.opacity === "0")
          ) {
            return true;
          }
          if (
            style &&
            style.overflow === "hidden" &&
            typeof el.getBoundingClientRect === "function" &&
            tag !== "BODY" &&
            tag !== "HTML"
          ) {
            const rect = el.getBoundingClientRect();
            if (rect && (rect.width <= 0 || rect.height <= 0)) {
              return true;
            }
          }
          return false;
        };

        const extractVisibleUiText = (doc) => {
          const root = doc && doc.body;
          if (!root) return "";

          const MAX_LEN = 5000;
          const hasRealChildNodes = root.childNodes && typeof root.childNodes.length === "number";
          const hasMockChildren = Array.isArray(root.children);

          if (hasRealChildNodes || hasMockChildren) {
            const chunks = [];
            let totalLen = 0;

            const walk = (node, parentEl) => {
              if (!node || totalLen >= MAX_LEN) return;
              // 실제 DOM Text Node
              if (node.nodeType === 3) {
                const raw = (node.nodeValue || "").replace(/\s+/g, " ").trim();
                if (!raw) return;
                if (
                  parentEl &&
                  typeof parentEl.getBoundingClientRect === "function" &&
                  String(parentEl.tagName || "").toUpperCase() !== "BODY"
                ) {
                  const pWin = (parentEl.ownerDocument && parentEl.ownerDocument.defaultView) || window;
                  const pStyle =
                    pWin && typeof pWin.getComputedStyle === "function"
                      ? pWin.getComputedStyle(parentEl)
                      : null;
                  if (!pStyle || pStyle.display !== "contents") {
                    const pRect = parentEl.getBoundingClientRect();
                    if (pRect && pRect.width <= 0 && pRect.height <= 0) {
                      return;
                    }
                  }
                }
                chunks.push(raw);
                totalLen += raw.length + 1;
                return;
              }
              if (node.nodeType === 1 || node === root) {
                if (node !== root && isExcludedOrHiddenForText(node)) return;
                // 구조화된 모의 DOM(childNodes 없이 children + _ownText 보유) 지원
                if (!hasRealChildNodes && typeof node._ownText === "string" && node._ownText.trim()) {
                  const own = node._ownText.replace(/\s+/g, " ").trim();
                  chunks.push(own);
                  totalLen += own.length + 1;
                }
                const kids = hasRealChildNodes ? node.childNodes : node.children;
                if (kids && kids.length > 0) {
                  for (let i = 0; i < kids.length; i += 1) {
                    walk(kids[i], node);
                    if (totalLen >= MAX_LEN) break;
                  }
                }
              }
            };

            walk(root, null);
            return chunks.join("\n").slice(0, MAX_LEN);
          }

          // 경량 가상 DOM 폴백 (childNodes/children 미구현 단순 body)
          if (typeof root.cloneNode === "function") {
            const clone = root.cloneNode(true);
            if (clone && typeof clone.querySelectorAll === "function") {
              const stripNodes = clone.querySelectorAll(
                'article, [role="article"], script, style, noscript, template, pre, code',
              );
              stripNodes.forEach((el) => {
                if (el && typeof el.remove === "function") el.remove();
              });
            }
            return ((clone && (clone.innerText || clone.textContent)) || "").slice(0, MAX_LEN);
          }
          return (root.innerText || "").slice(0, MAX_LEN);
        };

        const builtInSelectorRules = [
          {
            category: "captcha",
            label: "dom:captcha_widget",
            selectors: [
              'iframe[src*="recaptcha" i]',
              'iframe[src*="hcaptcha" i]',
              'iframe[src*="turnstile" i]',
              'iframe[src*="captcha" i]',
              ".g-recaptcha",
              ".h-captcha",
              ".cf-turnstile",
              '[class*="cf-turnstile" i]',
              'img[id*="captcha" i]',
              'img[src*="captcha" i]',
              'img[class*="captcha" i]',
              'input[name*="captcha" i]',
              'input[id*="captcha" i]',
              'input[placeholder*="captcha" i]',
              'input[placeholder*="보안문자"]',
              'input[placeholder*="자동 입력 방지"]',
              'form[id*="captcha" i]',
              'form[action*="captcha" i]',
              "#captcha_wrap",
              ".captcha_wrap",
              ".captcha-container",
              "#captcha-box",
            ],
          },
          {
            category: "two_factor_auth",
            label: "dom:two_factor_input",
            selectors: [
              'input[autocomplete="one-time-code"]',
              'input[name="otp" i]',
              'input[id="otp" i]',
              'input[name*="otp" i]',
              'input[id*="otp" i]',
              'input[name*="totp" i]',
              'input[id*="totp" i]',
              'input[name*="2fa" i]',
              'input[id*="2fa" i]',
              'input[name*="two_factor" i]',
              'input[name*="twofactor" i]',
              'input[name*="verification_code" i]',
              'input[name*="verify_code" i]',
              'input[id*="authNo" i]',
              'input[placeholder*="인증번호"]',
              'input[placeholder*="verification code" i]',
              ".two-factor",
              ".two_factor",
              '[data-testid*="2fa" i]',
              '[data-testid*="two-factor" i]',
            ],
          },
          {
            category: "bot_verification",
            label: "dom:bot_challenge",
            selectors: [
              'iframe[src*="challenges.cloudflare.com" i]',
              "#challenge-form",
              "#challenge-running",
              "#cf-challenge-running",
              ".cf-browser-verification",
              '[id*="bot-check" i]',
              '[id*="bot_check" i]',
            ],
          },
        ];

        const selectorRules = builtInSelectorRules.concat(customDomRules || []);

        const docs = [document];
        const iframes = document.querySelectorAll("iframe");
        for (const frame of iframes) {
          try {
            if (frame.contentDocument) docs.push(frame.contentDocument);
          } catch {
            // cross-origin iframe src는 상위 selectorRules에서 감지됨
          }
        }

        const domMatches = [];
        const uiTexts = [];
        let hasArticleContainer = false;

        for (const doc of docs) {
          for (const rule of selectorRules) {
            for (const sel of rule.selectors) {
              try {
                const nodes = doc.querySelectorAll(sel);
                for (const node of nodes) {
                  // 16진 해시 / UUID ID 내 '2fa' 문자열 오탐 제외
                  if (
                    sel.toLowerCase().includes("2fa") &&
                    typeof node.id === "string" &&
                    (/[0-9a-f]2fa|2fa[0-9a-f]/i.test(node.id) ||
                      /[0-9a-f]{8}-[0-9a-f]{4}/i.test(node.id))
                  ) {
                    continue;
                  }
                  if (isVisible(node)) {
                    domMatches.push({ category: rule.category, signal: `${rule.label}:${sel}` });
                    break;
                  }
                }
              } catch {
                // ignore unsupported selector in legacy DOM
              }
            }
          }

          // 범용 로그인 폼 감지: 가시 password 입력창 + 가시 ID/이메일/계정 입력창 동시 렌더링
          try {
            const pwInputs = doc.querySelectorAll('input[type="password"]');
            let hasVisiblePw = false;
            for (const pw of pwInputs) {
              if (isVisible(pw)) {
                hasVisiblePw = true;
                break;
              }
            }
            if (hasVisiblePw) {
              const idCandidates = doc.querySelectorAll(
                'input[type="email"], input[type="text"], input[type="tel"], input[autocomplete="username"], input[name="id" i], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[id="id" i], input[id*="user" i], input[id*="email" i]',
              );
              for (const idEl of idCandidates) {
                if (isVisible(idEl)) {
                  domMatches.push({
                    category: "login_reauth",
                    signal: "dom:login_id_and_password_inputs",
                  });
                  break;
                }
              }
            }
          } catch {
            // ignore
          }

          // 일반 기사/문서 본문(<article>, [role="article"]) 및 비가시(display:none/visibility:hidden/opacity:0/aria-hidden) 요소 텍스트 제외
          if (doc.body) {
            const articleNode = doc.querySelector('article, [role="article"]');
            if (articleNode) {
              hasArticleContainer = true;
            }
            uiTexts.push(extractVisibleUiText(doc));
          }
        }

        return {
          title: hasArticleContainer ? "" : document.title || "",
          hasArticleContainer,
          domMatches,
          uiText: uiTexts.join("\n"),
        };
      }, extraDomRules);
    } catch {
      domInspection = null;
    }
  }

  if (domInspection) {
    for (const m of domInspection.domMatches || []) {
      mark(m.category, m.signal);
    }

    const combinedText = `${domInspection.title || ""}\n${domInspection.uiText || ""}`;
    const lowerCombined = combinedText.toLowerCase();

    const textRules = [
      {
        category: "captcha",
        patterns: [
          /자동\s*입력\s*방지(\s*문자)?/,
          /보안\s*문자\s*를?\s*입력/,
          /이미지의\s*(숫자|문자|글자)를\s*입력/,
          /자동\s*등록\s*방지/,
          /verify\s+captcha/i,
          /complete\s+(the\s+)?captcha/i,
          /solve\s+(the\s+)?captcha/i,
          /enter\s+the\s+characters/i,
          /type\s+the\s+characters/i,
        ],
      },
      {
        category: "two_factor_auth",
        patterns: [
          /2단계\s*인증(을|이|\s*(?:알림|번호|코드|진행|입력|필요|확인|요청|완료))/,
          /2단계\s*인증[\s\S]{0,60}(?:입력|확인|코드|번호)/,
          /일회용\s*(로그인\s*)?(번호|코드|비밀번호)/,
          /인증\s*번호.{0,20}(입력|확인|전송|발송)/,
          /새로운\s*(환경|기기)에서\s*로그인/,
          /기기\s*인증(을|이|\s*(?:필요|진행|확인))/,
          /verification\s+code/i,
          /authenticator\s+(app|code)/i,
          /two-factor\s+(authentication|verification|code)/i,
          /enter\s+(your\s+|the\s+)?(2fa|otp|one-time)\s+code/i,
        ],
      },
      {
        category: "login_reauth",
        patterns: [
          /다시\s*로그인/,
          /로그인\s*후\s*이용/,
          /비밀번호를\s*다시\s*입력/,
          /재인증이\s*필요/,
          /세션이\s*만료/,
          /sign\s*in\s+to\s+continue/i,
          /log\s*in\s+to\s+continue/i,
          /session\s+(has\s+)?expired/i,
          /please\s+(sign|log)\s*in\s+again/i,
        ],
      },
      {
        category: "bot_verification",
        patterns: [
          /비정상적인\s*(접근|트래픽)/,
          /자동화된\s*접근/,
          /로봇이\s*아닙니다/,
          /접근이\s*일시적으로\s*제한/,
          /verify\s+you\s+are\s+(a\s+)?human/i,
          /prove\s+you\s+are\s+not\s+a\s+robot/i,
          /unusual\s+traffic/i,
          /are\s+you\s+a\s+robot/i,
          /checking\s+your\s+browser/i,
        ],
      },
    ];

    for (const rule of textRules) {
      for (const regex of rule.patterns) {
        if (regex.test(lowerCombined) || regex.test(combinedText)) {
          mark(rule.category, `text:${regex.source}`);
          break;
        }
      }
    }

    // extraRules UI 텍스트 패턴 검사
    for (const rule of extraRules) {
      if (!rule || typeof rule !== "object" || !Array.isArray(rule.textPatterns)) continue;
      const ruleCat =
        typeof rule.category === "string" && rule.category ? rule.category : "custom_challenge";
      const ruleLabel = typeof rule.label === "string" && rule.label ? rule.label : "custom_rule";
      for (const pat of rule.textPatterns) {
        if (matchPattern(combinedText, lowerCombined, pat)) {
          mark(ruleCat, `extra_text:${ruleLabel}`);
          break;
        }
      }
    }
  }

  if (signals.length > 0) {
    const categoryLabelMap = {
      captcha: "보안문자(CAPTCHA) 감지",
      two_factor_auth: "2단계 인증(2FA/OTP) 감지",
      login_reauth: "로그인/재인증 요청 감지",
      bot_verification: "비정상 접근 보안 확인 감지",
    };

    const reason = `${categoryLabelMap[category] || "보안 인증/차단 감지"} (${signals.slice(0, 3).join(", ")})`;
    let handedOff = false;
    if (autoHandOff && task && typeof task.handOff === "function") {
      await task.handOff();
      handedOff = true;
    }

    return {
      blocked: true,
      reason,
      category,
      url: currentUrl,
      signals,
      handedOff,
    };
  }

  return {
    blocked: false,
    reason: null,
    category: null,
    url: currentUrl,
    signals: [],
    handedOff: false,
  };
}

function isHangulSyllable(ch) {
  if (typeof ch !== "string" || ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  return code >= 0xac00 && code <= 0xd7a3;
}

function pickTypoChar(ch) {
  if (typeof ch !== "string" || ch.length !== 1) return null;

  const lower = ch.toLowerCase();
  const neighbors = QWERTY_NEIGHBORS[lower];
  if (neighbors && neighbors.length > 0) {
    const picked = neighbors[crypto.randomInt(0, neighbors.length)];
    const candidate = ch !== lower ? picked.toUpperCase() : picked;
    if (candidate !== ch && candidate.length === 1) return candidate;
  }

  if (isHangulSyllable(ch)) {
    const offset = ch.charCodeAt(0) - 0xac00;
    const cho = Math.floor(offset / 588);
    const jung = Math.floor((offset % 588) / 28);
    const jong = offset % 28;

    let nJung = jung;
    let nJong = jong;
    if (randomInt(0, 1) === 0) {
      const vCandidates = HANGUL_VOWEL_NEIGHBORS[jung] || [(jung + 1) % 21];
      nJung = randomChoice(vCandidates);
    } else if (jong === 0) {
      nJong = randomChoice(HANGUL_COMMON_BATCHIM);
    } else {
      const batchimOpts = [0, ...HANGUL_COMMON_BATCHIM.filter((b) => b !== jong)];
      nJong = randomChoice(batchimOpts);
    }

    const wrongCode = 0xac00 + cho * 588 + nJung * 28 + nJong;
    const candidate = String.fromCharCode(wrongCode);
    if (candidate !== ch && isHangulSyllable(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * 키보드 텍스트 입력 헬퍼.
 * - ASCII 기본 키는 page.keyboard.type(ch, { delay }), 한글/유니코드는 page.keyboard.insertText(ch)를 사용합니다.
 */
export async function humanType(
  page,
  selector,
  text,
  {
    minDelayMs = 42,
    maxDelayMs = 98,
    spaceMinMs = 120,
    spaceMaxMs = 260,
    punctuationMinMs = 180,
    punctuationMaxMs = 420,
    hesitationProb,
    hesitationMinMs = 140,
    hesitationMaxMs = 300,
    typoCorrectionProb,
    maxTypoCorrections = 2,
    sessionProfile = null,
    preSubmitMinMs = 1500,
    preSubmitMaxMs = 3500,
    waitBeforeSubmit = true,
    clearExisting = false,
    focus = true,
    label = "focus input field",
    newlineKey = "Enter",
    dryRun = false,
    clickOptions = {},
  } = {},
) {
  if (!page || !page.keyboard) {
    throw new TypeError("humanType requires an ego-browser page instance with keyboard API");
  }
  if (typeof text !== "string") {
    throw new TypeError("humanType requires text to be a string");
  }
  if (minDelayMs < 0 || minDelayMs > maxDelayMs) {
    throw new RangeError(`humanType invalid delay range: (${minDelayMs}, ${maxDelayMs})`);
  }
  if (spaceMinMs < 0 || spaceMinMs > spaceMaxMs) {
    throw new RangeError(`humanType invalid space pause range: (${spaceMinMs}, ${spaceMaxMs})`);
  }
  if (punctuationMinMs < 0 || punctuationMinMs > punctuationMaxMs) {
    throw new RangeError(
      `humanType invalid punctuation pause range: (${punctuationMinMs}, ${punctuationMaxMs})`,
    );
  }
  if (hesitationMinMs < 0 || hesitationMinMs > hesitationMaxMs) {
    throw new RangeError(
      `humanType invalid hesitation range: (${hesitationMinMs}, ${hesitationMaxMs})`,
    );
  }
  if (preSubmitMinMs < 0 || preSubmitMinMs > preSubmitMaxMs) {
    throw new RangeError(
      `humanType invalid preSubmit range: (${preSubmitMinMs}, ${preSubmitMaxMs})`,
    );
  }

  const presetCfg = getPresetConfigFromProfile(sessionProfile);
  const effectiveTypoProb =
    typeof typoCorrectionProb === "number" && Number.isFinite(typoCorrectionProb)
      ? typoCorrectionProb
      : typeof sessionProfile?.typoCorrectionProb === "number" &&
          Number.isFinite(sessionProfile.typoCorrectionProb)
        ? sessionProfile.typoCorrectionProb
        : 0.025;
  if (effectiveTypoProb < 0 || effectiveTypoProb > 1) {
    throw new RangeError(`humanType invalid typoCorrectionProb: ${effectiveTypoProb}`);
  }

  const effectiveHesitationProb =
    typeof hesitationProb === "number" && Number.isFinite(hesitationProb)
      ? hesitationProb
      : typeof presetCfg?.hesitationProb === "number"
        ? presetCfg.hesitationProb
        : 0.08;

  const typingSpeedScale =
    Number.isFinite(sessionProfile?.typingSpeedScale) && sessionProfile.typingSpeedScale > 0
      ? sessionProfile.typingSpeedScale
      : 1.0;
  const pauseScale =
    Number.isFinite(sessionProfile?.pauseScale) && sessionProfile.pauseScale > 0
      ? sessionProfile.pauseScale
      : 1.0;

  const scaleDelay = (ms, scale) => {
    if (sessionProfile == null || ms <= 0) return ms;
    return Math.max(12, Math.round(ms * scale));
  };

  const startedAt = Date.now();

  if (focus && selector != null) {
    const resolvedClickOpts = dryRun
      ? {
          minSettleMs: 0,
          maxSettleMs: 0,
          minScrollPauseMs: 0,
          maxScrollPauseMs: 0,
          dryRun: true,
          ...(sessionProfile ? { sessionProfile } : {}),
          ...clickOptions,
        }
      : { dryRun, ...(sessionProfile ? { sessionProfile } : {}), ...clickOptions };
    await humanClick(page, selector, { label, ...resolvedClickOpts });
    if (maxDelayMs > 0) {
      await randomWait(
        scaleDelay(minDelayMs, typingSpeedScale),
        Math.max(scaleDelay(minDelayMs, typingSpeedScale), scaleDelay(maxDelayMs, typingSpeedScale)),
        { dryRun },
      );
    }
  }

  if (clearExisting) {
    await page.keyboard.press("ControlOrMeta+a");
    if (maxDelayMs > 0) await randomWait(minDelayMs, maxDelayMs, { dryRun });
    await page.keyboard.press("Backspace");
    if (maxDelayMs > 0) await randomWait(minDelayMs, maxDelayMs, { dryRun });
  }

  let asciiCount = 0;
  let unicodeCount = 0;
  let newlineCount = 0;
  let spacePauseCount = 0;
  let punctuationPauseCount = 0;
  let hesitationCount = 0;
  let typoCorrectionCount = 0;
  let lastTypoIdx = -3;
  let burstRemaining = 0;
  const charIntervals = [];

  const chars = [...text].filter((ch) => ch !== "\r");
  const canAttemptTypo =
    effectiveTypoProb > 0 &&
    maxTypoCorrections > 0 &&
    chars.length >= 4 &&
    typeof page.keyboard.press === "function";

  for (let idx = 0; idx < chars.length; idx += 1) {
    const ch = chars[idx];
    const hasNext = idx < chars.length - 1;

    let category = "word";
    if (ch === "\n") {
      category = "newline";
    } else if (PUNCTUATION_PAUSE_RE.test(ch)) {
      category = "punctuation";
    } else if (ch === " " || ch === "\t" || /\s/.test(ch)) {
      category = "space";
    }

    let rawBaseDelayMs;
    if (category === "word" && maxDelayMs > 0) {
      if (burstRemaining <= 0 && randomFloat(0, 1) < 0.24) {
        burstRemaining = randomInt(2, 4);
      }
      if (burstRemaining > 0) {
        burstRemaining -= 1;
        const burstLo = Math.max(12, Math.round(minDelayMs * 0.72));
        const burstHi = Math.max(
          burstLo,
          Math.round(minDelayMs + (maxDelayMs - minDelayMs) * 0.42),
        );
        rawBaseDelayMs = randomInt(burstLo, burstHi);
      } else if (randomFloat(0, 1) < 0.24) {
        const tailLo = maxDelayMs;
        const tailHi = Math.max(tailLo, Math.round(maxDelayMs * 1.42));
        rawBaseDelayMs = randomInt(tailLo, tailHi);
      } else {
        rawBaseDelayMs = randomInt(minDelayMs, maxDelayMs);
      }
    } else {
      burstRemaining = 0;
      rawBaseDelayMs = randomInt(minDelayMs, maxDelayMs);
    }

    const baseDelayMs = scaleDelay(rawBaseDelayMs, typingSpeedScale);

    let typoCorrected = false;
    if (
      canAttemptTypo &&
      category === "word" &&
      idx >= 1 &&
      idx < chars.length - 1 &&
      typoCorrectionCount < maxTypoCorrections &&
      idx - lastTypoIdx >= 2 &&
      randomFloat(0, 1) < effectiveTypoProb
    ) {
      const wrongCh = pickTypoChar(ch);
      if (wrongCh && wrongCh !== ch) {
        const wrongDelayMs = Math.max(20, Math.min(baseDelayMs, 75));
        if (isAsciiBasicKey(wrongCh)) {
          await page.keyboard.type(wrongCh, { delay: wrongDelayMs });
        } else {
          await page.keyboard.insertText(wrongCh);
          if (!dryRun && wrongDelayMs > 0) {
            await sleep(wrongDelayMs);
          }
        }
        const noticeMin = scaleDelay(110, typingSpeedScale);
        const noticeMax = Math.max(noticeMin, scaleDelay(280, typingSpeedScale));
        await randomWait(noticeMin, noticeMax, { dryRun });

        await page.keyboard.press("Backspace", { delay: randomInt(32, 72) });

        const retypeMin = scaleDelay(65, typingSpeedScale);
        const retypeMax = Math.max(retypeMin, scaleDelay(150, typingSpeedScale));
        await randomWait(retypeMin, retypeMax, { dryRun });

        typoCorrectionCount += 1;
        lastTypoIdx = idx;
        burstRemaining = 0;
        typoCorrected = true;
      }
    }

    if (ch === "\n") {
      await page.keyboard.press(newlineKey, { delay: baseDelayMs });
      newlineCount += 1;
    } else if (isAsciiBasicKey(ch)) {
      await page.keyboard.type(ch, { delay: baseDelayMs });
      asciiCount += 1;
    } else {
      await page.keyboard.insertText(ch);
      if (!dryRun && baseDelayMs > 0) {
        await sleep(baseDelayMs);
      }
      unicodeCount += 1;
    }

    let extraPauseMs = 0;
    if (hasNext) {
      if (category === "punctuation" || category === "newline") {
        if (punctuationMaxMs > 0) {
          const pLo = scaleDelay(punctuationMinMs, pauseScale);
          const pHi = Math.max(pLo, scaleDelay(punctuationMaxMs, pauseScale));
          extraPauseMs = await randomWait(pLo, pHi, { dryRun });
          punctuationPauseCount += 1;
        }
      } else if (category === "space") {
        if (spaceMaxMs > 0) {
          const sLo = scaleDelay(spaceMinMs, pauseScale);
          const sHi = Math.max(sLo, scaleDelay(spaceMaxMs, pauseScale));
          extraPauseMs = await randomWait(sLo, sHi, { dryRun });
          spacePauseCount += 1;
        }
      } else if (
        effectiveHesitationProb > 0 &&
        hesitationMaxMs > 0 &&
        randomFloat(0, 1) < effectiveHesitationProb
      ) {
        const hLo = scaleDelay(hesitationMinMs, pauseScale);
        const hHi = Math.max(hLo, scaleDelay(hesitationMaxMs, pauseScale));
        extraPauseMs = await randomWait(hLo, hHi, { dryRun });
        hesitationCount += 1;
      }
    }

    charIntervals.push({
      ch,
      category,
      baseDelayMs,
      extraPauseMs,
      totalDelayMs: baseDelayMs + extraPauseMs,
      typoCorrected,
    });
  }

  let preSubmitWaitMs = 0;
  if (waitBeforeSubmit && preSubmitMaxMs > 0) {
    const preLo = scaleDelay(preSubmitMinMs, pauseScale);
    const preHi = Math.max(preLo, scaleDelay(preSubmitMaxMs, pauseScale));
    preSubmitWaitMs = await randomWait(preLo, preHi, { dryRun });
  }

  return {
    charsTyped: asciiCount + unicodeCount + newlineCount,
    asciiCount,
    unicodeCount,
    newlineCount,
    spacePauseCount,
    punctuationPauseCount,
    hesitationCount,
    typoCorrectionCount,
    charIntervals,
    preSubmitWaitMs,
    elapsedMs: Date.now() - startedAt,
  };
}

async function inspectSelectElement(page, cssSelector, desiredValue) {
  if (
    typeof cssSelector !== "string" ||
    !isPlainCssSelector(cssSelector) ||
    typeof page.evaluate !== "function"
  ) {
    return null;
  }
  try {
    return await page.evaluate(
      ({ sel, desired }) => {
        const findSelect = (doc) => {
          try {
            return doc.querySelector(sel);
          } catch {
            return null;
          }
        };

        let el = findSelect(document);
        if (!el) {
          const frames = document.querySelectorAll("iframe");
          for (const frame of frames) {
            try {
              if (!frame.contentDocument) continue;
              el = findSelect(frame.contentDocument);
              if (el) break;
            } catch {
              // cross-origin iframe
            }
          }
        }

        if (
          !el ||
          String(el.tagName || "").toUpperCase() !== "SELECT" ||
          !el.options ||
          typeof el.options.length !== "number" ||
          el.options.length === 0
        ) {
          return { isSelect: false };
        }

        const enabledOptions = [];
        for (let i = 0; i < el.options.length; i += 1) {
          const opt = el.options[i];
          if (!opt || opt.disabled) continue;
          const text = String(opt.label || opt.textContent || "").trim();
          enabledOptions.push({
            index: i,
            value: String(opt.value ?? ""),
            text,
          });
        }

        let target = null;
        if (desired && typeof desired === "object" && !Array.isArray(desired)) {
          if (Number.isInteger(desired.index)) {
            target = enabledOptions.find((o) => o.index === desired.index) || null;
          } else if (typeof desired.value === "string") {
            target = enabledOptions.find((o) => o.value === desired.value) || null;
          } else if (typeof desired.label === "string") {
            const wantLabel = desired.label.trim();
            target = enabledOptions.find((o) => o.text === wantLabel) || null;
          }
        } else if (!Array.isArray(desired)) {
          const wantStr = String(desired);
          target =
            enabledOptions.find((o) => o.value === wantStr) ||
            enabledOptions.find((o) => o.text === wantStr.trim()) ||
            null;
        }

        return {
          isSelect: true,
          multiple: Boolean(el.multiple),
          currentIndex: typeof el.selectedIndex === "number" ? el.selectedIndex : -1,
          currentValue: String(el.value ?? ""),
          targetIndex: target ? target.index : -1,
          targetValue: target ? target.value : null,
          targetText: target ? target.text : "",
          enabledOptions,
        };
      },
      { sel: cssSelector, desired: desiredValue },
    );
  } catch {
    return null;
  }
}

async function readSelectCurrentState(page, cssSelector) {
  if (typeof page.evaluate !== "function") return null;
  try {
    return await page.evaluate((sel) => {
      const findSelect = (doc) => {
        try {
          return doc.querySelector(sel);
        } catch {
          return null;
        }
      };
      let el = findSelect(document);
      if (!el) {
        const frames = document.querySelectorAll("iframe");
        for (const frame of frames) {
          try {
            if (!frame.contentDocument) continue;
            el = findSelect(frame.contentDocument);
            if (el) break;
          } catch {
            // cross-origin iframe
          }
        }
      }
      if (!el) return null;
      return {
        selectedIndex: typeof el.selectedIndex === "number" ? el.selectedIndex : -1,
        value: String(el.value ?? ""),
      };
    }, cssSelector);
  } catch {
    return null;
  }
}

function computeTypeaheadPrefix(targetIndex, targetText, enabledOptions) {
  const trimmed = String(targetText || "").trim();
  const chars = [...trimmed];
  if (chars.length === 0) return "";
  const maxLen = Math.min(chars.length, 16);
  for (let len = 1; len <= maxLen; len += 1) {
    const prefix = chars.slice(0, len).join("");
    const lowerPrefix = prefix.toLowerCase();
    const matches = enabledOptions.filter((o) =>
      String(o.text || "")
        .trim()
        .toLowerCase()
        .startsWith(lowerPrefix),
    );
    if (matches.length === 1 && matches[0].index === targetIndex) {
      return prefix;
    }
  }
  return chars.slice(0, maxLen).join("");
}

async function dispatchSelectTypeaheadChar(page, ch, { dryRun = false } = {}) {
  if (isAsciiBasicKey(ch)) {
    if (!page.keyboard || typeof page.keyboard.type !== "function") return false;
    await page.keyboard.type(ch.toLowerCase(), { delay: randomInt(22, 52) });
    return true;
  }
  if (typeof page.cdp === "function") {
    await page.cdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      text: ch,
      unmodifiedText: ch,
      key: ch,
    });
    if (!dryRun) {
      await randomWait(16, 42, { dryRun });
    }
    await page.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: ch,
    });
    return true;
  }
  return false;
}

/**
 * 웹 폼의 여러 필드를 그룹 순서(orderGroup)에 따라 입력하는 폼 작성 헬퍼.
 * (dryRun=true 시 page는 null 허용)
 */
export async function humanFillForm(
  page,
  fields,
  {
    randomizeOrder = true,
    minFieldPauseMs = 320,
    maxFieldPauseMs = 980,
    longPauseProb,
    longPauseMinMs = 1400,
    longPauseMaxMs = 3200,
    sessionProfile = null,
    typingOptions = {},
    clickOptions = {},
    dryRun = false,
  } = {},
) {
  if (!Array.isArray(fields)) {
    throw new TypeError("humanFillForm requires fields to be an array");
  }
  if (
    !Number.isFinite(minFieldPauseMs) ||
    !Number.isFinite(maxFieldPauseMs) ||
    minFieldPauseMs < 0 ||
    minFieldPauseMs > maxFieldPauseMs
  ) {
    throw new RangeError(
      `humanFillForm invalid field pause range: (${minFieldPauseMs}, ${maxFieldPauseMs})`,
    );
  }
  if (
    !Number.isFinite(longPauseMinMs) ||
    !Number.isFinite(longPauseMaxMs) ||
    longPauseMinMs < 0 ||
    longPauseMinMs > longPauseMaxMs
  ) {
    throw new RangeError(
      `humanFillForm invalid longPause range: (${longPauseMinMs}, ${longPauseMaxMs})`,
    );
  }

  const hasLivePage =
    Boolean(page) &&
    typeof page === "object" &&
    (Boolean(page.mouse) || Boolean(page.keyboard) || typeof page.click === "function");

  if (!dryRun && !hasLivePage) {
    throw new TypeError("humanFillForm requires an ego-browser page instance");
  }

  const normalizedFields = fields.map((field, originalIndex) => {
    if (!field || typeof field !== "object") {
      throw new TypeError(`humanFillForm field[${originalIndex}] must be an object`);
    }
    const selector = field.selector;
    const isCoordObj =
      selector &&
      typeof selector === "object" &&
      Number.isFinite(selector.x) &&
      Number.isFinite(selector.y);
    if (!isCoordObj && (typeof selector !== "string" || !selector.trim())) {
      throw new TypeError(
        `humanFillForm field[${originalIndex}] requires a non-empty selector string or { x, y }`,
      );
    }
    const type = field.type ?? "text";
    if (!FORM_FIELD_TYPES.includes(type)) {
      throw new RangeError(
        `humanFillForm field[${originalIndex}] invalid type "${type}" (expected one of ${FORM_FIELD_TYPES.join(", ")})`,
      );
    }
    const orderGroup = Number.isFinite(field.orderGroup) ? field.orderGroup : 0;
    return {
      ...field,
      selector: isCoordObj ? selector : selector.trim(),
      selectorKey: isCoordObj ? `${selector.x},${selector.y}` : selector.trim(),
      type,
      orderGroup,
      originalIndex,
    };
  });

  // orderGroup 오름차순 정렬 및 그룹별 처리
  const groupsMap = new Map();
  for (const item of normalizedFields) {
    if (!groupsMap.has(item.orderGroup)) {
      groupsMap.set(item.orderGroup, []);
    }
    groupsMap.get(item.orderGroup).push(item);
  }
  const sortedGroupKeys = [...groupsMap.keys()].sort((a, b) => a - b);
  const orderedFields = [];
  for (const groupKey of sortedGroupKeys) {
    const items = groupsMap.get(groupKey);
    const arranged = randomizeOrder && items.length >= 2 ? shuffleArray(items) : items.slice();
    orderedFields.push(...arranged);
  }

  const effectiveLongPauseProb =
    typeof longPauseProb === "number" && Number.isFinite(longPauseProb)
      ? longPauseProb
      : typeof sessionProfile?.longPauseProb === "number" &&
          Number.isFinite(sessionProfile.longPauseProb)
        ? sessionProfile.longPauseProb
        : 0.12;
  const pauseScale =
    Number.isFinite(sessionProfile?.pauseScale) && sessionProfile.pauseScale > 0
      ? sessionProfile.pauseScale
      : 1.0;

  const startedAt = Date.now();
  const executionOrder = orderedFields.map((f) => f.selectorKey);
  const results = [];
  let longPauseCount = 0;

  for (let i = 0; i < orderedFields.length; i += 1) {
    const field = orderedFields[i];
    const isLast = i === orderedFields.length - 1;
    let method = "dry_plan";
    let detail = null;

    if (hasLivePage) {
      if (field.type === "text") {
        detail = await humanType(page, field.selector, String(field.value ?? ""), {
          clearExisting: Boolean(field.clearExisting),
          waitBeforeSubmit: false,
          label: field.label || "focus form input field",
          sessionProfile,
          dryRun,
          clickOptions,
          ...typingOptions,
        });
        method = "humanType";
      } else if (field.type === "select") {
        const focusDetail = await humanClick(page, field.selector, {
          label: field.label || "focus select dropdown",
          sessionProfile,
          dryRun,
          ...clickOptions,
        });
        if (field.value !== undefined && field.value !== null) {
          const selectVal =
            typeof field.value === "number" ? String(field.value) : field.value;
          const selInfo = await inspectSelectElement(page, field.selector, selectVal);

          if (
            selInfo &&
            selInfo.isSelect &&
            !selInfo.multiple &&
            selInfo.targetIndex >= 0 &&
            page.keyboard &&
            typeof page.keyboard.press === "function"
          ) {
            // 1) macOS 네이티브 <select> 팝업을 닫고 포커스는 유지 (100% isTrusted=true)
            await randomWait(40, 95, { dryRun });
            await page.keyboard.press("Escape", { delay: randomInt(25, 55) });
            await randomWait(45, 95, { dryRun });

            let cur = await readSelectCurrentState(page, field.selector);
            let matched = Boolean(cur && cur.selectedIndex === selInfo.targetIndex);

            if (matched) {
              method = "keyboard_select_already_selected";
              detail = { focus: focusDetail, selected: cur.value, isTrusted: true };
            } else {
              // 2) 네이티브 타이프어헤드 선택 (ASCII -> keyboard.type, 한글/유니코드 -> page.cdp Input.dispatchKeyEvent)
              const prefix = computeTypeaheadPrefix(
                selInfo.targetIndex,
                selInfo.targetText,
                selInfo.enabledOptions,
              );
              const prefixChars = [...prefix];
              const canTypePrefix =
                prefixChars.length > 0 &&
                prefixChars.every((ch) => isAsciiBasicKey(ch) || typeof page.cdp === "function");

              if (canTypePrefix) {
                for (let ci = 0; ci < prefixChars.length; ci += 1) {
                  await dispatchSelectTypeaheadChar(page, prefixChars[ci], { dryRun });
                  if (ci < prefixChars.length - 1) {
                    await randomWait(28, 62, { dryRun });
                  }
                }
                await randomWait(45, 95, { dryRun });
                cur = await readSelectCurrentState(page, field.selector);
                if (cur && cur.selectedIndex === selInfo.targetIndex) {
                  matched = true;
                  method = "keyboard_typeahead";
                  detail = { focus: focusDetail, selected: cur.value, prefix, isTrusted: true };
                }
              }

              // 3) 동일 첫 글자 옵션 순환 (접두사 중복 옵션 대응)
              if (!matched && prefixChars.length > 0) {
                const firstCh = prefixChars[0];
                const firstLower = firstCh.toLowerCase();
                const sameInitialCount = selInfo.enabledOptions.filter(
                  (o) => ([...String(o.text || "").trim()][0] || "").toLowerCase() === firstLower,
                ).length;
                if (
                  sameInitialCount >= 2 &&
                  (isAsciiBasicKey(firstCh) || typeof page.cdp === "function")
                ) {
                  await randomWait(1050, 1150, { dryRun });
                  for (let attempt = 0; attempt < sameInitialCount; attempt += 1) {
                    await dispatchSelectTypeaheadChar(page, firstCh, { dryRun });
                    await randomWait(60, 110, { dryRun });
                    cur = await readSelectCurrentState(page, field.selector);
                    if (cur && cur.selectedIndex === selInfo.targetIndex) {
                      matched = true;
                      method = "keyboard_typeahead_cycle";
                      detail = { focus: focusDetail, selected: cur.value, isTrusted: true };
                      break;
                    }
                  }
                }
              }

              // 4) ArrowDown/ArrowUp 보조 선택 (비-macOS 및 인라인 리스트박스 대응)
              if (!matched && cur && Number.isInteger(cur.selectedIndex)) {
                const initialDiff = selInfo.targetIndex - cur.selectedIndex;
                if (initialDiff !== 0) {
                  const firstKey = initialDiff > 0 ? "ArrowDown" : "ArrowUp";
                  await page.keyboard.press(firstKey, { delay: randomInt(25, 55) });
                  await randomWait(40, 80, { dryRun });
                  const afterFirst = await readSelectCurrentState(page, field.selector);
                  if (afterFirst && afterFirst.selectedIndex === cur.selectedIndex) {
                    // macOS 등에서 Arrow 키로 팝업만 열린 경우 즉시 닫기
                    await page.keyboard.press("Escape", { delay: randomInt(25, 55) });
                    await randomWait(35, 75, { dryRun });
                  } else if (afterFirst) {
                    cur = afterFirst;
                    let remainingSteps = Math.min(
                      Math.abs(selInfo.targetIndex - cur.selectedIndex) + 2,
                      30,
                    );
                    while (
                      cur &&
                      cur.selectedIndex !== selInfo.targetIndex &&
                      remainingSteps > 0
                    ) {
                      const stepKey =
                        selInfo.targetIndex > cur.selectedIndex ? "ArrowDown" : "ArrowUp";
                      await page.keyboard.press(stepKey, { delay: randomInt(25, 55) });
                      await randomWait(35, 75, { dryRun });
                      cur = await readSelectCurrentState(page, field.selector);
                      remainingSteps -= 1;
                    }
                    if (cur && cur.selectedIndex === selInfo.targetIndex) {
                      matched = true;
                      method = "keyboard_arrow_select";
                      detail = { focus: focusDetail, selected: cur.value, isTrusted: true };
                    }
                  }
                }
              }

              // 5) 최후 폴백 (모든 네이티브 키보드 경로 실패 시에만)
              if (!matched) {
                if (typeof page.selectOption === "function") {
                  await page.selectOption(field.selector, selectVal);
                  method = "click_and_selectOption_fallback";
                  detail = { focus: focusDetail, selected: selectVal };
                } else {
                  method = "click_only_unmatched_select";
                  detail = { focus: focusDetail, selected: cur ? cur.value : null };
                }
              }
            }
          } else {
            // 모의 페이지(live <option> 없음) 또는 non-plain CSS 셀렉터 / multi-select 폴백
            await randomWait(55, 130, { dryRun });
            if (typeof page.selectOption === "function") {
              await page.selectOption(field.selector, selectVal);
              method = "click_and_selectOption";
              detail = { focus: focusDetail, selected: selectVal };
            } else {
              method = "click_only_no_selectOption";
              detail = { focus: focusDetail, selected: null };
            }
          }
        } else {
          method = "click_only";
          detail = { focus: focusDetail, selected: null };
        }
      } else if (field.type === "checkbox") {
        let shouldClick = true;
        if (
          typeof field.value === "boolean" &&
          typeof field.selector === "string" &&
          isPlainCssSelector(field.selector) &&
          typeof page.evaluate === "function"
        ) {
          try {
            const currentChecked = await page.evaluate((sel) => {
              const el = document.querySelector(sel);
              return el && typeof el.checked === "boolean" ? el.checked : null;
            }, field.selector);
            if (typeof currentChecked === "boolean" && currentChecked === field.value) {
              shouldClick = false;
            }
          } catch {
            // fallback to humanClick
          }
        }
        if (shouldClick) {
          detail = await humanClick(page, field.selector, {
            label: field.label || "toggle form checkbox",
            sessionProfile,
            dryRun,
            ...clickOptions,
          });
          method = "humanClick";
        } else {
          method = "already_matching_state";
          detail = { skipped: true, value: field.value };
        }
      } else {
        // radio | click
        detail = await humanClick(page, field.selector, {
          label: field.label || (field.type === "radio" ? "select radio option" : "click form control"),
          sessionProfile,
          dryRun,
          ...clickOptions,
        });
        method = "humanClick";
      }
    }

    let pauseMs = 0;
    let isLongPause = false;
    if (!isLast) {
      if (effectiveLongPauseProb > 0 && randomFloat(0, 1) < effectiveLongPauseProb) {
        const lo = Math.round(longPauseMinMs * (sessionProfile ? pauseScale : 1));
        const hi = Math.max(lo, Math.round(longPauseMaxMs * (sessionProfile ? pauseScale : 1)));
        pauseMs = await randomWait(lo, hi, { dryRun });
        isLongPause = true;
        longPauseCount += 1;
      } else if (maxFieldPauseMs > 0) {
        const lo = Math.round(minFieldPauseMs * (sessionProfile ? pauseScale : 1));
        const hi = Math.max(lo, Math.round(maxFieldPauseMs * (sessionProfile ? pauseScale : 1)));
        pauseMs = await randomWait(lo, hi, { dryRun });
      }
    }

    results.push({
      index: i,
      originalIndex: field.originalIndex,
      selector: field.selectorKey,
      type: field.type,
      orderGroup: field.orderGroup,
      method,
      pauseMs,
      isLongPause,
      detail,
    });
  }

  return {
    filledCount: orderedFields.length,
    executionOrder,
    results,
    longPauseCount,
    elapsedMs: Date.now() - startedAt,
    dryRun: Boolean(dryRun),
  };
}

/**
 * 웹페이지 스크롤 및 체류 헬퍼.
 */
export async function humanReadPage(
  page,
  {
    minSec = 8,
    maxSec = 16,
    minScrolls = 3,
    maxScrolls = 6,
    minDeltaY = 240,
    maxDeltaY = 560,
    reverseProb,
    minReverseDeltaY = 110,
    maxReverseDeltaY = 260,
    maxReverseScrolls = 2,
    readingPattern = "auto",
    cursorDriftProb,
    skimCursorDriftProb,
    sessionProfile = null,
    dryRun = false,
  } = {},
) {
  if (!page || !page.mouse) {
    throw new TypeError("humanReadPage requires an ego-browser page instance with mouse API");
  }
  if (minSec < 0 || minSec > maxSec) {
    throw new RangeError(`humanReadPage invalid dwell range: (${minSec}, ${maxSec})`);
  }
  if (minScrolls < 1 || minScrolls > maxScrolls) {
    throw new RangeError(
      `humanReadPage invalid scroll count range: (${minScrolls}, ${maxScrolls})`,
    );
  }
  if (readingPattern !== "auto" && !READING_PATTERNS.includes(readingPattern)) {
    throw new RangeError(
      `humanReadPage invalid readingPattern: "${readingPattern}" (expected "auto" or ${READING_PATTERNS.join(", ")})`,
    );
  }

  const presetCfg = getPresetConfigFromProfile(sessionProfile);
  const resolvedPattern =
    readingPattern === "auto" ? randomChoice(READING_PATTERNS) : readingPattern;
  const dwellScale =
    Number.isFinite(sessionProfile?.dwellScale) && sessionProfile.dwellScale > 0
      ? sessionProfile.dwellScale
      : 1.0;
  const scrollDepthScale =
    Number.isFinite(sessionProfile?.scrollDepthScale) && sessionProfile.scrollDepthScale > 0
      ? sessionProfile.scrollDepthScale
      : 1.0;

  const effectiveCursorDriftProb =
    typeof cursorDriftProb === "number" && Number.isFinite(cursorDriftProb)
      ? cursorDriftProb
      : typeof presetCfg?.cursorDriftProb === "number"
        ? presetCfg.cursorDriftProb
        : 0.62;
  const effectiveSkimCursorDriftProb =
    typeof skimCursorDriftProb === "number" && Number.isFinite(skimCursorDriftProb)
      ? skimCursorDriftProb
      : typeof presetCfg?.skimCursorDriftProb === "number"
        ? presetCfg.skimCursorDriftProb
        : 0.15;

  const baseReverseProb =
    typeof reverseProb === "number" && Number.isFinite(reverseProb)
      ? reverseProb
      : typeof sessionProfile?.reverseScrollProb === "number" &&
          Number.isFinite(sessionProfile.reverseScrollProb)
        ? sessionProfile.reverseScrollProb
        : 0.25;

  let effectiveReverseProb = baseReverseProb;
  if (baseReverseProb > 0 && baseReverseProb < 1) {
    if (resolvedPattern === "skimmer") {
      effectiveReverseProb = clamp(baseReverseProb * 0.72, 0.05, 0.95);
    } else if (resolvedPattern === "careful_reader") {
      effectiveReverseProb = clamp(baseReverseProb * 1.25, 0.05, 0.95);
    } else if (resolvedPattern === "back_and_forth") {
      effectiveReverseProb = clamp(Math.max(baseReverseProb * 1.5, 0.42), 0.05, 0.95);
    }
  }

  let patternDepthScale = 1.0;
  if (resolvedPattern === "skimmer") patternDepthScale = 1.12;
  else if (resolvedPattern === "careful_reader") patternDepthScale = 0.88;

  const effMinDeltaY = Math.max(80, Math.round(minDeltaY * scrollDepthScale * patternDepthScale));
  const effMaxDeltaY = Math.max(
    effMinDeltaY,
    Math.round(maxDeltaY * scrollDepthScale * patternDepthScale),
  );

  const startedAt = Date.now();
  const minMs = Math.round(minSec * 1000 * (sessionProfile ? dwellScale : 1));
  const maxMs = Math.max(minMs, Math.round(maxSec * 1000 * (sessionProfile ? dwellScale : 1)));
  const targetMs = randomInt(minMs, maxMs);
  const scrollCount = randomInt(minScrolls, maxScrolls);
  const { intervals, modes: intervalModes } = buildReadingIntervals(
    targetMs,
    scrollCount + 1,
    resolvedPattern,
  );

  const viewport = await measureViewport(page);
  let estimatedScrollY = viewport.scrollY || 0;

  let cursorX = Math.round(viewport.width * (randomInt(30, 70) / 100));
  let cursorY = Math.round(viewport.height * (randomInt(26, 62) / 100));

  await humanMoveMouse(page, cursorX, cursorY, {
    viewport,
    sessionProfile,
    label: "move pointer to page",
    dryRun,
    forceOvershoot: false,
  });

  if (!dryRun && intervals[0] > 0) {
    await sleep(intervals[0]);
  }

  const scrolls = [];
  const reverseScrolls = [];
  const bursts = [];
  let reverseScrollCount = 0;
  let cursorDriftCount = 0;
  let deepDriftCount = 0;
  let skippedDeepDriftCount = 0;
  let skimDriftCount = 0;
  let lastWasReverse = false;

  for (let i = 0; i < scrollCount; i += 1) {
    let currentScrollY = estimatedScrollY;
    if (typeof page.evaluate === "function") {
      try {
        const measuredY = await page.evaluate(() => window.scrollY || 0);
        if (Number.isFinite(measuredY)) currentScrollY = measuredY;
      } catch {
        // fallback to estimatedScrollY
      }
    }

    let isReverse = false;
    if (
      i >= 1 &&
      !lastWasReverse &&
      reverseScrollCount < maxReverseScrolls &&
      currentScrollY >= 120 &&
      effectiveReverseProb > 0
    ) {
      if (effectiveReverseProb >= 1 || randomFloat(0, 1) < effectiveReverseProb) {
        isReverse = true;
      }
    }

    let deltaY;
    if (isReverse) {
      const rawBack = randomInt(minReverseDeltaY, maxReverseDeltaY);
      const boundedBack = Math.min(
        rawBack,
        Math.max(minReverseDeltaY, Math.floor(currentScrollY * 0.9)),
      );
      deltaY = -Math.max(1, boundedBack);
      reverseScrollCount += 1;
      reverseScrolls.push(deltaY);
      lastWasReverse = true;
    } else {
      deltaY = randomInt(effMinDeltaY, effMaxDeltaY);
      lastWasReverse = false;
    }

    const burstRes = await humanWheelScroll(page, deltaY, {
      sessionProfile,
      label: isReverse ? "scroll up page" : "scroll down page",
      dryRun,
    });
    scrolls.push(deltaY);
    bursts.push({
      deltaY,
      ticks: burstRes.ticks,
      tickDeltas: burstRes.tickDeltas,
      scrollStyle: burstRes.scrollStyle,
      direction: isReverse ? "up" : "down",
    });

    estimatedScrollY = Math.max(0, currentScrollY + deltaY);

    const dwellMs = intervals[i + 1];
    const mode = intervalModes[i + 1];

    const shouldDrift =
      mode === "deep"
        ? effectiveCursorDriftProb > 0 && randomFloat(0, 1) < effectiveCursorDriftProb
        : effectiveSkimCursorDriftProb > 0 &&
          (dryRun || dwellMs >= 450) &&
          targetMs >= 1000 &&
          randomFloat(0, 1) < effectiveSkimCursorDriftProb;

    if (shouldDrift) {
      const preDriftMs = Math.round(dwellMs * randomFloat(0.28, 0.54));
      if (!dryRun && preDriftMs > 0) {
        await sleep(preDriftMs);
      }

      const spanX = mode === "deep" ? 75 : 45;
      const spanY = mode === "deep" ? 45 : 30;
      cursorX = clamp(
        cursorX + randomInt(-spanX, spanX),
        Math.round(viewport.width * 0.2),
        Math.round(viewport.width * 0.8),
      );
      cursorY = clamp(
        cursorY + randomInt(-spanY, spanY),
        Math.round(viewport.height * 0.2),
        Math.round(viewport.height * 0.76),
      );
      const driftStart = Date.now();
      await humanMoveMouse(page, cursorX, cursorY, {
        viewport,
        sessionProfile,
        label: "move pointer on page",
        dryRun,
        forceOvershoot: false,
      });
      cursorDriftCount += 1;
      if (mode === "deep") deepDriftCount += 1;
      else skimDriftCount += 1;
      const driftElapsed = dryRun ? 0 : Date.now() - driftStart;
      const postDriftMs = Math.max(0, dwellMs - preDriftMs - driftElapsed);
      if (!dryRun && postDriftMs > 0) {
        await sleep(postDriftMs);
      }
    } else {
      if (mode === "deep") skippedDeepDriftCount += 1;
      if (!dryRun && dwellMs > 0) {
        await sleep(dwellMs);
      }
    }
  }

  const minInterval = Math.min(...intervals);
  const maxInterval = Math.max(...intervals);
  const intervalRatio = minInterval > 0 ? Number((maxInterval / minInterval).toFixed(2)) : 1;

  return {
    readingPattern: resolvedPattern,
    targetMs,
    elapsedMs: Date.now() - startedAt,
    scrollCount,
    scrolls,
    reverseScrollCount,
    reverseScrolls,
    cursorDriftCount,
    deepDriftCount,
    skippedDeepDriftCount,
    skimDriftCount,
    bursts,
    intervals,
    intervalModes,
    intervalRatio,
    dryRun: Boolean(dryRun),
  };
}

/**
 * 범용 리치 에디터 블록 입력 헬퍼.
 */
export async function humanComposeBlocks(
  page,
  blocks,
  {
    minBlockPauseMs = 650,
    maxBlockPauseMs = 2100,
    longPauseProb,
    longPauseMinMs = 2500,
    longPauseMaxMs = 5200,
    shortTextThreshold = 60,
    minImagePauseMs = 1200,
    maxImagePauseMs = 2800,
    microActionProb,
    sessionProfile = null,
    typingOptions = {},
    onImageBlock = null,
    onHeadingBlock = null,
    onQuoteBlock = null,
    onDividerBlock = null,
    dryRun = false,
  } = {},
) {
  if (!page || !page.keyboard) {
    throw new TypeError(
      "humanComposeBlocks requires an ego-browser page instance with keyboard API",
    );
  }
  if (!Array.isArray(blocks)) {
    throw new TypeError("humanComposeBlocks requires blocks to be an array");
  }

  const presetCfg = getPresetConfigFromProfile(sessionProfile);
  const effectiveLongPauseProb =
    typeof longPauseProb === "number" && Number.isFinite(longPauseProb)
      ? longPauseProb
      : typeof sessionProfile?.longPauseProb === "number" &&
          Number.isFinite(sessionProfile.longPauseProb)
        ? sessionProfile.longPauseProb
        : 0.14;
  const effectiveMicroActionProb =
    typeof microActionProb === "number" && Number.isFinite(microActionProb)
      ? microActionProb
      : typeof presetCfg?.microActionProb === "number"
        ? presetCfg.microActionProb
        : 0.38;
  const pauseScale =
    Number.isFinite(sessionProfile?.pauseScale) && sessionProfile.pauseScale > 0
      ? sessionProfile.pauseScale
      : 1.0;
  const scrollScale =
    Number.isFinite(sessionProfile?.scrollDepthScale) && sessionProfile.scrollDepthScale > 0
      ? sessionProfile.scrollDepthScale
      : 1.0;

  const sharedTypingOpts = {
    ...(sessionProfile ? { sessionProfile } : {}),
    ...typingOptions,
  };

  const startedAt = Date.now();
  const viewport = await measureViewport(page);

  let typedBlocks = 0;
  let pastedBlocks = 0;
  let imageBlocks = 0;
  let pauseBlocks = 0;
  let longPauseCount = 0;
  let microActions = 0;
  const microActionTypes = [];
  const blockResults = [];

  const waitBetweenBlocks = async (block) => {
    const hasCustomRange = block.minPauseMs !== undefined || block.maxPauseMs !== undefined;
    if (
      !hasCustomRange &&
      effectiveLongPauseProb > 0 &&
      randomFloat(0, 1) < effectiveLongPauseProb
    ) {
      const lo = Math.round(longPauseMinMs * (sessionProfile ? pauseScale : 1));
      const hi = Math.max(lo, Math.round(longPauseMaxMs * (sessionProfile ? pauseScale : 1)));
      const waited = await randomWait(lo, hi, { dryRun });
      longPauseCount += 1;
      return { pauseMs: waited, isLongPause: true };
    }
    const rawLo = block.minPauseMs ?? minBlockPauseMs;
    const rawHi = block.maxPauseMs ?? maxBlockPauseMs;
    const lo = Math.round(rawLo * (sessionProfile ? pauseScale : 1));
    const hi = Math.max(lo, Math.round(rawHi * (sessionProfile ? pauseScale : 1)));
    const waited = await randomWait(lo, hi, { dryRun });
    return { pauseMs: waited, isLongPause: false };
  };

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index] || {};
    const type = block.type || "text";
    const isLast = index === blocks.length - 1;
    let method = "noop";
    let pauseMs = 0;
    let isLongPause = false;

    if (type === "pause") {
      const lo = block.minPauseMs ?? minBlockPauseMs;
      const hi = block.maxPauseMs ?? maxBlockPauseMs;
      pauseMs = await randomWait(lo, hi, { dryRun });
      pauseBlocks += 1;
      method = "wait";
      blockResults.push({ index, type, method, pauseMs, isLongPause: false });
      continue;
    }

    if (type === "image") {
      if (typeof onImageBlock === "function") {
        await onImageBlock(block, index);
        method = "callback";
      } else {
        method = "skipped_no_callback";
      }
      const lo = Math.round(
        (block.minPauseMs ?? minImagePauseMs) * (sessionProfile ? pauseScale : 1),
      );
      const hi = Math.max(
        lo,
        Math.round((block.maxPauseMs ?? maxImagePauseMs) * (sessionProfile ? pauseScale : 1)),
      );
      pauseMs = await randomWait(lo, hi, { dryRun });
      imageBlocks += 1;
      blockResults.push({
        index,
        type,
        method,
        filePath: block.filePath || null,
        pauseMs,
        isLongPause: false,
      });
    } else if (type === "divider") {
      if (typeof onDividerBlock === "function") {
        await onDividerBlock(block, index);
        method = "callback";
      } else if (typeof page.keyboard.paste === "function") {
        await page.keyboard.paste({ text: "---", html: "<hr>" });
        if (block.pressEnter !== false) {
          await page.keyboard.press("Enter", { delay: randomInt(42, 92) });
        }
        pastedBlocks += 1;
        method = "paste";
      } else {
        await humanType(page, null, "---\n", {
          focus: false,
          waitBeforeSubmit: false,
          dryRun,
          ...sharedTypingOpts,
        });
        typedBlocks += 1;
        method = "type";
      }
      if (!isLast) {
        ({ pauseMs, isLongPause } = await waitBetweenBlocks(block));
      }
      blockResults.push({ index, type, method, pauseMs, isLongPause });
    } else {
      let handledByCallback = false;
      if (type === "heading" && typeof onHeadingBlock === "function") {
        await onHeadingBlock(block, index);
        handledByCallback = true;
        method = "callback";
      } else if (type === "quote" && typeof onQuoteBlock === "function") {
        await onQuoteBlock(block, index);
        handledByCallback = true;
        method = "callback";
      }

      if (!handledByCallback) {
        const hasHtml = typeof block.html === "string" && block.html.trim().length > 0;
        const text = typeof block.text === "string" ? block.text : "";
        const shouldType =
          block.mode === "type" ||
          (block.mode !== "paste" &&
            !hasHtml &&
            type !== "html" &&
            text.length > 0 &&
            text.length <= shortTextThreshold);

        if (shouldType) {
          await humanType(page, null, text, {
            focus: false,
            waitBeforeSubmit: false,
            dryRun,
            ...sharedTypingOpts,
          });
          if (block.pressEnter !== false) {
            await page.keyboard.press("Enter", { delay: randomInt(42, 92) });
          }
          typedBlocks += 1;
          method = "type";
        } else if (hasHtml || text.length > 0) {
          let pasteHtml = hasHtml ? block.html : plainTextToHtml(text);
          if (!hasHtml && type === "heading") {
            pasteHtml = `<h3>${escapeHtml(text)}</h3>`;
          } else if (!hasHtml && type === "quote") {
            pasteHtml = `<blockquote>${escapeHtml(text)}</blockquote>`;
          }
          const pasteText = text || stripHtmlTags(pasteHtml);

          if (typeof page.keyboard.paste === "function") {
            await page.keyboard.paste({ text: pasteText, html: pasteHtml });
            await randomWait(70, 160, { dryRun });
            if (block.pressEnter !== false) {
              await page.keyboard.press("Enter", { delay: randomInt(42, 92) });
            }
            pastedBlocks += 1;
            method = "paste";
          } else {
            await humanType(page, null, pasteText, {
              focus: false,
              waitBeforeSubmit: false,
              dryRun,
              ...sharedTypingOpts,
            });
            if (block.pressEnter !== false) {
              await page.keyboard.press("Enter", { delay: randomInt(42, 92) });
            }
            typedBlocks += 1;
            method = "type_fallback";
          }
        }
      }

      if (!isLast) {
        ({ pauseMs, isLongPause } = await waitBetweenBlocks(block));
      }
      blockResults.push({ index, type, method, pauseMs, isLongPause });
    }

    if (!isLast && effectiveMicroActionProb > 0 && randomFloat(0, 1) < effectiveMicroActionProb) {
      const candidates = ["idle_pause"];
      if (page.mouse && typeof page.mouse.move === "function") {
        candidates.push("cursor_drift");
      }
      if (page.mouse && typeof page.mouse.wheel === "function") {
        candidates.push("scroll_down", "scroll_up");
      }
      const actionType = randomChoice(candidates);

      if (actionType === "scroll_down") {
        const dy = Math.max(40, Math.round(randomInt(70, 180) * scrollScale));
        await humanWheelScroll(page, dy, {
          minTicks: 3,
          maxTicks: 4,
          sessionProfile,
          label: "scroll editor down",
          dryRun,
        });
      } else if (actionType === "scroll_up") {
        const dy = -Math.max(40, Math.round(randomInt(60, 150) * scrollScale));
        await humanWheelScroll(page, dy, {
          minTicks: 3,
          maxTicks: 4,
          sessionProfile,
          label: "scroll editor up",
          dryRun,
        });
      } else if (actionType === "cursor_drift") {
        const cur = getCursorPosition(page) || {
          x: Math.round(viewport.width * 0.5),
          y: Math.round(viewport.height * 0.48),
        };
        const nextX = clamp(
          cur.x + randomInt(-90, 90),
          Math.round(viewport.width * 0.18),
          Math.round(viewport.width * 0.82),
        );
        const nextY = clamp(
          cur.y + randomInt(-55, 55),
          Math.round(viewport.height * 0.2),
          Math.round(viewport.height * 0.78),
        );
        await humanMoveMouse(page, nextX, nextY, {
          viewport,
          sessionProfile,
          label: "move pointer in editor",
          dryRun,
          forceOvershoot: false,
        });
      } else {
        const idleLo = Math.round(450 * (sessionProfile ? pauseScale : 1));
        const idleHi = Math.max(idleLo, Math.round(1150 * (sessionProfile ? pauseScale : 1)));
        await randomWait(idleLo, idleHi, { dryRun });
      }
      microActions += 1;
      microActionTypes.push(actionType);
    }
  }

  return {
    totalBlocks: blocks.length,
    typedBlocks,
    pastedBlocks,
    imageBlocks,
    pauseBlocks,
    longPauseCount,
    microActions,
    microActionTypes,
    blockResults,
    elapsedMs: Date.now() - startedAt,
    dryRun: Boolean(dryRun),
  };
}

/**
 * 제출/저장 버튼 클릭 전 화면 확인 헬퍼.
 */
export async function humanReviewBeforeSubmit(
  page,
  {
    previewStyle = "auto",
    minUpDeltaY = 260,
    maxUpDeltaY = 560,
    minInspectMs = 700,
    maxInspectMs = 1600,
    returnDown = true,
    sessionProfile = null,
    dryRun = false,
  } = {},
) {
  const hasMouseWheel = Boolean(page && page.mouse && typeof page.mouse.wheel === "function");
  if (!dryRun && !hasMouseWheel) {
    throw new TypeError("humanReviewBeforeSubmit requires an ego-browser page with mouse API");
  }
  if (minUpDeltaY < 1 || minUpDeltaY > maxUpDeltaY) {
    throw new RangeError(
      `humanReviewBeforeSubmit invalid up delta range: (${minUpDeltaY}, ${maxUpDeltaY})`,
    );
  }
  if (minInspectMs < 0 || minInspectMs > maxInspectMs) {
    throw new RangeError(
      `humanReviewBeforeSubmit invalid inspect range: (${minInspectMs}, ${maxInspectMs})`,
    );
  }
  if (previewStyle !== "auto" && !PREVIEW_STYLES.includes(previewStyle)) {
    throw new RangeError(
      `humanReviewBeforeSubmit invalid previewStyle: "${previewStyle}" (expected "auto" or ${PREVIEW_STYLES.join(", ")})`,
    );
  }

  let resolvedPreviewStyle = previewStyle;
  if (previewStyle === "auto") {
    if (
      sessionProfile?.previewStyleHint &&
      PREVIEW_STYLES.includes(sessionProfile.previewStyleHint)
    ) {
      resolvedPreviewStyle = sessionProfile.previewStyleHint;
    } else {
      resolvedPreviewStyle = randomChoice(PREVIEW_STYLES);
    }
  }

  const scrollScale =
    Number.isFinite(sessionProfile?.scrollDepthScale) && sessionProfile.scrollDepthScale > 0
      ? sessionProfile.scrollDepthScale
      : 1.0;
  const dwellScale =
    Number.isFinite(sessionProfile?.dwellScale) && sessionProfile.dwellScale > 0
      ? sessionProfile.dwellScale
      : 1.0;

  const startedAt = Date.now();
  const viewport = hasMouseWheel
    ? await measureViewport(page)
    : { width: 1280, height: 800, scrollY: 0, maxScrollY: 0 };

  const glanceCursor = async (labelText) => {
    if (!page || !page.mouse || typeof page.mouse.move !== "function") return;
    const cur = getCursorPosition(page) || {
      x: Math.round(viewport.width * 0.5),
      y: Math.round(viewport.height * 0.45),
    };
    await humanMoveMouse(
      page,
      clamp(
        cur.x + randomInt(-65, 65),
        Math.round(viewport.width * 0.2),
        Math.round(viewport.width * 0.8),
      ),
      clamp(
        cur.y + randomInt(-35, 35),
        Math.round(viewport.height * 0.2),
        Math.round(viewport.height * 0.75),
      ),
      {
        viewport,
        sessionProfile,
        label: labelText,
        dryRun,
        forceOvershoot: false,
      },
    );
  };

  if (page && page.mouse && typeof page.mouse.move === "function") {
    const cx = Math.round(viewport.width * (randomInt(34, 66) / 100));
    const cy = Math.round(viewport.height * (randomInt(32, 62) / 100));
    await humanMoveMouse(page, cx, cy, {
      viewport,
      sessionProfile,
      label: "position pointer for review",
      dryRun,
      forceOvershoot: false,
    });
  }

  const wheelOrPlan = async (deltaY, labelText) => {
    if (hasMouseWheel) {
      return humanWheelScroll(page, deltaY, {
        sessionProfile,
        label: labelText,
        dryRun,
      });
    }
    return {
      totalDeltaY: Math.round(deltaY),
      appliedDeltaY: Math.round(deltaY),
      scrollStyle: randomChoice(SCROLL_STYLES),
      ticks: 3,
      tickDeltas: [Math.round(deltaY)],
      tickDelays: [],
      durationMs: 0,
    };
  };

  const upBursts = [];
  const downBursts = [];
  let scrolledUpDeltaY = 0;
  let scrolledDownDeltaY = 0;
  let inspectMs = 0;

  if (resolvedPreviewStyle === "quick_pause_only") {
    const quickLo = Math.round(1500 * (sessionProfile ? dwellScale : 1));
    const quickHi = Math.max(quickLo, Math.round(3500 * (sessionProfile ? dwellScale : 1)));
    inspectMs = await randomWait(quickLo, quickHi, { dryRun });
    await glanceCursor("review page before submit");
  } else if (resolvedPreviewStyle === "small_nudge") {
    const nudgeLo = Math.max(100, Math.round(140 * (sessionProfile ? scrollScale : 1)));
    const nudgeHi = Math.max(nudgeLo, Math.round(260 * (sessionProfile ? scrollScale : 1)));
    const nudgeTarget = randomInt(nudgeLo, nudgeHi);
    const upRes = await wheelOrPlan(-nudgeTarget, "scroll up to review");
    upBursts.push(upRes);
    scrolledUpDeltaY += upRes.appliedDeltaY;

    const iLo = Math.round(minInspectMs * (sessionProfile ? dwellScale : 1));
    const iHi = Math.max(iLo, Math.round(maxInspectMs * (sessionProfile ? dwellScale : 1)));
    inspectMs = await randomWait(iLo, iHi, { dryRun });
    await glanceCursor("review page before submit");
  } else if (resolvedPreviewStyle === "deep_top_check") {
    const deepLo = Math.round(maxUpDeltaY * 1.15 * (sessionProfile ? scrollScale : 1));
    const deepHi = Math.max(
      deepLo,
      Math.round(maxUpDeltaY * 1.85 * (sessionProfile ? scrollScale : 1)),
    );
    const totalUpTarget = randomInt(deepLo, deepHi);
    const upParts = randomInt(2, 3);

    for (let i = 0; i < upParts; i += 1) {
      const remaining = totalUpTarget - Math.abs(scrolledUpDeltaY);
      const partMag =
        i === upParts - 1
          ? remaining
          : Math.round((remaining / (upParts - i)) * randomFloat(0.82, 1.18));
      const res = await wheelOrPlan(-Math.max(80, partMag), "scroll to top for review");
      upBursts.push(res);
      scrolledUpDeltaY += res.appliedDeltaY;
      if (i < upParts - 1) {
        await randomWait(160, 360, { dryRun });
      }
    }

    const iLo = Math.round(minInspectMs * 1.2 * (sessionProfile ? dwellScale : 1));
    const iHi = Math.max(iLo, Math.round(maxInspectMs * 1.45 * (sessionProfile ? dwellScale : 1)));
    inspectMs = await randomWait(iLo, iHi, { dryRun });
    await glanceCursor("review top of page");

    if (returnDown) {
      const downTarget = Math.max(
        1,
        Math.round(Math.abs(scrolledUpDeltaY) * randomFloat(0.85, 1.05)),
      );
      const downParts = downTarget >= 520 ? 2 : 1;
      for (let j = 0; j < downParts; j += 1) {
        const rem = downTarget - scrolledDownDeltaY;
        const mag =
          j === downParts - 1 ? rem : Math.round(downTarget * randomFloat(0.42, 0.58));
        const res = await wheelOrPlan(Math.max(1, mag), "scroll down before submit");
        downBursts.push(res);
        scrolledDownDeltaY += res.appliedDeltaY;
        if (j < downParts - 1) {
          await randomWait(150, 320, { dryRun });
        }
      }
      await randomWait(180, 420, { dryRun });
    }
  } else {
    const upLo = Math.round(minUpDeltaY * (sessionProfile ? scrollScale : 1));
    const upHi = Math.max(upLo, Math.round(maxUpDeltaY * (sessionProfile ? scrollScale : 1)));
    const totalUpTarget = randomInt(upLo, upHi);
    const upParts = totalUpTarget >= 380 ? 2 : 1;

    for (let i = 0; i < upParts; i += 1) {
      const partMag =
        i === upParts - 1
          ? totalUpTarget - Math.abs(scrolledUpDeltaY)
          : Math.round(totalUpTarget * randomFloat(0.42, 0.58));
      const res = await wheelOrPlan(-Math.max(1, partMag), "scroll up to review");
      upBursts.push(res);
      scrolledUpDeltaY += res.appliedDeltaY;
      if (i < upParts - 1) {
        await randomWait(160, 340, { dryRun });
      }
    }

    const iLo = Math.round(minInspectMs * (sessionProfile ? dwellScale : 1));
    const iHi = Math.max(iLo, Math.round(maxInspectMs * (sessionProfile ? dwellScale : 1)));
    inspectMs = await randomWait(iLo, iHi, { dryRun });
    await glanceCursor("review page before submit");

    if (returnDown) {
      const downTarget = Math.max(
        1,
        Math.round(Math.abs(scrolledUpDeltaY) * randomFloat(0.88, 1.08)),
      );
      const res = await wheelOrPlan(downTarget, "scroll down before submit");
      downBursts.push(res);
      scrolledDownDeltaY += res.appliedDeltaY;
      await randomWait(180, 420, { dryRun });
    }
  }

  return {
    previewStyle: resolvedPreviewStyle,
    scrolledUpDeltaY,
    scrolledDownDeltaY,
    inspectMs,
    upBursts,
    downBursts,
    elapsedMs: Date.now() - startedAt,
    dryRun: Boolean(dryRun),
  };
}

/**
 * 액션/페이지 전환 사이 대기 헬퍼.
 * maxSec < 5에서 longTailProb 미지정 시 0으로 처리합니다.
 */
export async function humanCooldown(minSec = 10, maxSec = 30, options = {}) {
  let loSec = minSec;
  let hiSec = maxSec;
  let opts = options && typeof options === "object" ? options : {};

  if (typeof minSec === "object" && minSec !== null) {
    opts = minSec;
    loSec = opts.minSec ?? 10;
    hiSec = opts.maxSec ?? 30;
  }

  const dryRun = Boolean(opts.dryRun);
  const longTailMinSec = opts.longTailMinSec ?? 45;
  const longTailMaxSec = opts.longTailMaxSec ?? 90;

  if (!Number.isFinite(loSec) || !Number.isFinite(hiSec) || loSec < 0 || loSec > hiSec) {
    throw new RangeError(`humanCooldown invalid range: (${loSec}, ${hiSec})`);
  }
  if (
    !Number.isFinite(longTailMinSec) ||
    !Number.isFinite(longTailMaxSec) ||
    longTailMinSec < 0 ||
    longTailMinSec > longTailMaxSec
  ) {
    throw new RangeError(
      `humanCooldown invalid longTail range: (${longTailMinSec}, ${longTailMaxSec})`,
    );
  }

  let effectiveLongTailProb;
  if (typeof opts.longTailProb === "number" && Number.isFinite(opts.longTailProb)) {
    effectiveLongTailProb = opts.longTailProb;
  } else if (hiSec < 5) {
    effectiveLongTailProb = 0;
  } else if (
    typeof opts.sessionProfile?.cooldownLongTailProb === "number" &&
    Number.isFinite(opts.sessionProfile.cooldownLongTailProb)
  ) {
    effectiveLongTailProb = opts.sessionProfile.cooldownLongTailProb;
  } else if (
    typeof opts.sessionProfile?.longPauseProb === "number" &&
    Number.isFinite(opts.sessionProfile.longPauseProb)
  ) {
    effectiveLongTailProb = opts.sessionProfile.longPauseProb;
  } else {
    effectiveLongTailProb = 0.18;
  }

  if (effectiveLongTailProb < 0 || effectiveLongTailProb > 1) {
    throw new RangeError(`humanCooldown invalid longTailProb: ${effectiveLongTailProb}`);
  }

  const isLongTail = effectiveLongTailProb > 0 && randomFloat(0, 1) < effectiveLongTailProb;
  const delayMs = isLongTail
    ? randomInt(Math.round(longTailMinSec * 1000), Math.round(longTailMaxSec * 1000))
    : randomInt(Math.round(loSec * 1000), Math.round(hiSec * 1000));

  if (!dryRun && delayMs > 0) {
    await sleep(delayMs);
  }

  return {
    delayMs,
    delaySec: Number((delayMs / 1000).toFixed(3)),
    isLongTail,
    waited: !dryRun,
    dryRun,
  };
}

function normalizeCropRatio(cropRatio) {
  if (cropRatio === false || cropRatio === null) {
    return null;
  }
  if (cropRatio === undefined) {
    return { top: 0.06, bottom: 0.06, left: 0.01, right: 0.01 };
  }
  if (typeof cropRatio === "number") {
    if (!Number.isFinite(cropRatio) || cropRatio < 0 || cropRatio >= 0.45) {
      throw new RangeError(`captureRegionWithJitter invalid cropRatio number: ${cropRatio}`);
    }
    if (cropRatio === 0) return null;
    return { top: cropRatio, bottom: cropRatio, left: 0, right: 0 };
  }
  if (typeof cropRatio === "object") {
    const top = cropRatio.top ?? 0;
    const bottom = cropRatio.bottom ?? 0;
    const left = cropRatio.left ?? 0;
    const right = cropRatio.right ?? 0;
    if (
      [top, bottom, left, right].some((v) => !Number.isFinite(v) || v < 0) ||
      top + bottom >= 0.9 ||
      left + right >= 0.9
    ) {
      throw new RangeError(
        `captureRegionWithJitter invalid cropRatio object: ${JSON.stringify(cropRatio)}`,
      );
    }
    if (top === 0 && bottom === 0 && left === 0 && right === 0) {
      return null;
    }
    return { top, bottom, left, right };
  }
  throw new TypeError("captureRegionWithJitter cropRatio must be a number, object, false, or null");
}

function computeCropBox(origW, origH, ratios, cropJitterPx) {
  const jitter = cropJitterPx > 0 ? cropJitterPx : 0;
  const padX = jitter > 0 ? randomInt(0, Math.min(jitter, Math.floor(origW * 0.02))) : 0;
  const padY = jitter > 0 ? randomInt(0, Math.min(jitter, Math.floor(origH * 0.02))) : 0;
  const padRight = jitter > 0 ? randomInt(0, Math.min(jitter, Math.floor(origW * 0.02))) : 0;
  const padBottom = jitter > 0 ? randomInt(0, Math.min(jitter, Math.floor(origH * 0.02))) : 0;

  const offsetX = clamp(Math.round(origW * ratios.left) + padX, 0, Math.max(0, origW - 2));
  const offsetY = clamp(Math.round(origH * ratios.top) + padY, 0, Math.max(0, origH - 2));
  const rightMargin = Math.round(origW * ratios.right) + padRight;
  const bottomMargin = Math.round(origH * ratios.bottom) + padBottom;

  const width = Math.max(1, origW - offsetX - rightMargin);
  const height = Math.max(1, origH - offsetY - bottomMargin);

  return { offsetX, offsetY, width, height };
}

async function cropImageWithSips(imagePath, ratios, cropJitterPx) {
  const sipsBin = "/usr/bin/sips";
  const { stdout } = await execFileAsync(sipsBin, [
    "-g",
    "pixelWidth",
    "-g",
    "pixelHeight",
    imagePath,
  ]);
  const wMatch = stdout.match(/pixelWidth:\s*(\d+)/);
  const hMatch = stdout.match(/pixelHeight:\s*(\d+)/);
  if (!wMatch || !hMatch) {
    throw new Error(`sips failed to read image dimensions: ${stdout}`);
  }
  const origW = Number(wMatch[1]);
  const origH = Number(hMatch[1]);
  const box = computeCropBox(origW, origH, ratios, cropJitterPx);

  await execFileAsync(sipsBin, [
    "--cropOffset",
    String(box.offsetY),
    String(box.offsetX),
    "--cropToHeightWidth",
    String(box.height),
    String(box.width),
    imagePath,
    "--out",
    imagePath,
  ]);

  return {
    cropTool: "sips",
    originalSize: { width: origW, height: origH },
    finalSize: { width: box.width, height: box.height },
    cropBox: box,
  };
}

async function cropImageWithPillow(imagePath, ratios, cropJitterPx) {
  const pythonScript = `
import json, sys
from PIL import Image

img_path, top, bottom, left, right, jx, jy, jw, jh = sys.argv[1:]
im = Image.open(img_path)
orig_w, orig_h = im.size
max_jx = max(0, int(orig_w * 0.02))
max_jy = max(0, int(orig_h * 0.02))
ox = max(0, min(orig_w - 2, round(orig_w * float(left)) + min(int(jx), max_jx)))
oy = max(0, min(orig_h - 2, round(orig_h * float(top)) + min(int(jy), max_jy)))
rx = max(ox + 1, min(orig_w, orig_w - round(orig_w * float(right)) - min(int(jw), max_jx)))
by = max(oy + 1, min(orig_h, orig_h - round(orig_h * float(bottom)) - min(int(jh), max_jy)))
cropped = im.crop((ox, oy, rx, by))
cropped.save(img_path)
print(json.dumps({
    "originalSize": {"width": orig_w, "height": orig_h},
    "finalSize": {"width": cropped.width, "height": cropped.height},
    "cropBox": {"offsetX": ox, "offsetY": oy, "width": cropped.width, "height": cropped.height}
}))
`;
  const jx = cropJitterPx > 0 ? randomInt(0, cropJitterPx) : 0;
  const jy = cropJitterPx > 0 ? randomInt(0, cropJitterPx) : 0;
  const jw = cropJitterPx > 0 ? randomInt(0, cropJitterPx) : 0;
  const jh = cropJitterPx > 0 ? randomInt(0, cropJitterPx) : 0;

  const { stdout } = await execFileAsync("/usr/bin/python3", [
    "-c",
    pythonScript,
    imagePath,
    String(ratios.top),
    String(ratios.bottom),
    String(ratios.left),
    String(ratios.right),
    String(jx),
    String(jy),
    String(jw),
    String(jh),
  ]);
  const parsed = JSON.parse(stdout.trim());
  return { cropTool: "pillow", ...parsed };
}

/**
 * 웹페이지 캡처, 여백 크롭 및 SHA-256 계산 헬퍼.
 */
export async function captureRegionWithJitter(
  page,
  outputPath,
  {
    cropRatio,
    scrollJitterPx = [15, 45],
    cropJitterPx = 4,
    settleMs = 250,
    fullPage = false,
    clip,
    sessionProfile = null,
  } = {},
) {
  if (!page || typeof page.screenshot !== "function") {
    throw new TypeError("captureRegionWithJitter requires an ego-browser page with screenshot()");
  }
  if (typeof outputPath !== "string" || !path.isAbsolute(outputPath)) {
    throw new Error(
      `captureRegionWithJitter requires an absolute outputPath, got: ${String(outputPath)}`,
    );
  }

  const normalizedCrop = normalizeCropRatio(cropRatio);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  let scrollJitterApplied = 0;
  if (scrollJitterPx !== false && scrollJitterPx !== 0) {
    let minAbs = 15;
    let maxAbs = 45;
    if (Array.isArray(scrollJitterPx) && scrollJitterPx.length === 2) {
      [minAbs, maxAbs] = scrollJitterPx;
    } else if (typeof scrollJitterPx === "number" && Number.isFinite(scrollJitterPx)) {
      maxAbs = Math.abs(scrollJitterPx);
      minAbs = Math.min(15, maxAbs);
    } else {
      throw new RangeError(
        `captureRegionWithJitter invalid scrollJitterPx: ${String(scrollJitterPx)}`,
      );
    }

    const magnitude = randomInt(minAbs, maxAbs);
    let scrollState = { scrollY: 0, maxScrollY: 1000, width: 1280, height: 800 };
    if (typeof page.evaluate === "function") {
      try {
        const measured = await page.evaluate(() => ({
          scrollY: window.scrollY || 0,
          maxScrollY: Math.max(
            0,
            (document.documentElement.scrollHeight || 0) - (window.innerHeight || 800),
          ),
          width: window.innerWidth || 1280,
          height: window.innerHeight || 800,
        }));
        if (measured) scrollState = measured;
      } catch {
        // fallback to default state
      }
    }

    let sign = randomInt(0, 1) === 0 ? -1 : 1;
    if (scrollState.scrollY < magnitude) {
      sign = 1;
    } else if (scrollState.maxScrollY - scrollState.scrollY < magnitude) {
      sign = -1;
    }
    scrollJitterApplied = sign * magnitude;

    if (page.mouse && typeof page.mouse.wheel === "function") {
      if (typeof page.mouse.move === "function") {
        const cx = Math.round((scrollState.width || 1280) * (randomInt(86, 94) / 100));
        const cy = Math.round((scrollState.height || 800) * (randomInt(42, 58) / 100));
        await humanMoveMouse(page, cx, cy, {
          viewport: { width: scrollState.width || 1280, height: scrollState.height || 800 },
          sessionProfile,
          label: "position cursor for capture",
          forceOvershoot: false,
          dryRun: settleMs <= 20,
        });
      }
      await page.mouse.wheel(0, scrollJitterApplied, {
        label: "adjust scroll before capture",
      });
      if (settleMs > 0) {
        await sleep(settleMs);
      }
    }
  }

  const shotOptions = { path: outputPath, fullPage };
  if (clip) shotOptions.clip = clip;

  try {
    await page.screenshot(shotOptions);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes("EGO_PAGE_UNRESPONSIVE")) {
      await page.screenshot(shotOptions);
    } else {
      throw err;
    }
  }

  let cropped = false;
  let cropTool = null;
  let originalSize = null;
  let finalSize = null;
  let cropBox = null;

  if (normalizedCrop) {
    try {
      const res = await cropImageWithSips(outputPath, normalizedCrop, cropJitterPx);
      cropped = true;
      cropTool = res.cropTool;
      originalSize = res.originalSize;
      finalSize = res.finalSize;
      cropBox = res.cropBox;
    } catch {
      const res = await cropImageWithPillow(outputPath, normalizedCrop, cropJitterPx);
      cropped = true;
      cropTool = res.cropTool;
      originalSize = res.originalSize;
      finalSize = res.finalSize;
      cropBox = res.cropBox;
    }
  }

  const fileBytes = await fs.readFile(outputPath);
  const sha256 = crypto.createHash("sha256").update(fileBytes).digest("hex");

  return {
    outputPath,
    scrollJitterApplied,
    cropped,
    cropTool,
    originalSize,
    finalSize,
    cropBox,
    sha256,
  };
}

/**
 * 스케줄 시작 시 지정 분 범위 내 대기 시간을 반환/대기합니다.
 */
export async function randomScheduleJitter({
  minMin = 1,
  maxMin = 8,
  dryRun = false,
} = {}) {
  if (!Number.isFinite(minMin) || !Number.isFinite(maxMin) || minMin < 0 || minMin > maxMin) {
    throw new RangeError(`randomScheduleJitter invalid minute range: (${minMin}, ${maxMin})`);
  }

  const startedAt = new Date().toISOString();
  const minMs = Math.round(minMin * 60_000);
  const maxMs = Math.round(maxMin * 60_000);
  const delayMs = randomInt(minMs, maxMs);

  if (!dryRun && delayMs > 0) {
    await sleep(delayMs);
  }

  const resumedAt = new Date().toISOString();
  return {
    delayMs,
    delaySec: Number((delayMs / 1000).toFixed(3)),
    delayMin: Number((delayMs / 60_000).toFixed(3)),
    waited: !dryRun,
    dryRun: Boolean(dryRun),
    startedAt,
    resumedAt,
  };
}

/**
 * page와 sessionProfile이 바인딩된 세션 래퍼 생성기.
 *
 * @param {object} page - ego-browser Page 인스턴스
 * @param {object} [options]
 * @param {object | null} [options.task=null] - ego-browser TaskSpace 인스턴스
 * @param {"strict" | "balanced" | "fast"} [options.preset="balanced"]
 * @param {"random" | "brisk" | "steady" | "relaxed" | "distracted"} [options.tempo="random"]
 * @param {object} [options.profileOverrides={}]
 * @param {Array<object>} [options.securityExtraRules=[]]
 */
export function createHumanSession(
  page,
  {
    task = null,
    preset = "balanced",
    tempo = "random",
    profileOverrides = {},
    securityExtraRules = [],
  } = {},
) {
  if (!page || typeof page !== "object") {
    throw new TypeError("createHumanSession requires an ego-browser page instance");
  }
  if (!Array.isArray(securityExtraRules)) {
    throw new TypeError("createHumanSession securityExtraRules must be an array");
  }

  const sessionProfile = createSessionRhythmProfile({
    preset,
    tempo,
    ...(profileOverrides && typeof profileOverrides === "object" ? profileOverrides : {}),
  });

  return {
    profile: sessionProfile,
    preset: sessionProfile.preset,
    move(targetX, targetY, opts = {}) {
      return humanMoveMouse(page, targetX, targetY, { sessionProfile, ...opts });
    },
    click(selectorOrCoords, opts = {}) {
      return humanClick(page, selectorOrCoords, { sessionProfile, ...opts });
    },
    hover(selectorOrCoords, opts = {}) {
      return humanHover(page, selectorOrCoords, { sessionProfile, ...opts });
    },
    wheel(totalDeltaY, opts = {}) {
      return humanWheelScroll(page, totalDeltaY, { sessionProfile, ...opts });
    },
    readPage(opts = {}) {
      return humanReadPage(page, { sessionProfile, ...opts });
    },
    type(selector, text, opts = {}) {
      return humanType(page, selector, text, { sessionProfile, ...opts });
    },
    fillForm(fields, opts = {}) {
      return humanFillForm(page, fields, { sessionProfile, ...opts });
    },
    composeBlocks(blocks, opts = {}) {
      return humanComposeBlocks(page, blocks, { sessionProfile, ...opts });
    },
    reviewBeforeSubmit(opts = {}) {
      return humanReviewBeforeSubmit(page, { sessionProfile, ...opts });
    },
    cooldown(minSec = 10, maxSec = 30, opts = {}) {
      if (typeof minSec === "object" && minSec !== null) {
        return humanCooldown({ sessionProfile, ...minSec });
      }
      return humanCooldown(minSec, maxSec, { sessionProfile, ...opts });
    },
    captureRegion(outputPath, opts = {}) {
      return captureRegionWithJitter(page, outputPath, { sessionProfile, ...opts });
    },
    checkSecurity(taskOrOpts = {}, maybeOpts) {
      let effectiveTask = task;
      let opts = {};
      if (
        taskOrOpts &&
        typeof taskOrOpts === "object" &&
        typeof taskOrOpts.handOff === "function"
      ) {
        effectiveTask = taskOrOpts;
        opts = maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {};
      } else if (taskOrOpts && typeof taskOrOpts === "object") {
        opts = taskOrOpts;
        if ("task" in opts) effectiveTask = opts.task;
      }
      const combinedExtraRules = [
        ...securityExtraRules,
        ...(Array.isArray(opts.extraRules) ? opts.extraRules : []),
      ];
      const { task: _ignoredTask, ...restOpts } = opts;
      return checkSecurityChallengeAndHandOff(page, effectiveTask, {
        ...restOpts,
        extraRules: combinedExtraRules,
      });
    },
    getCursor() {
      return getCursorPosition(page);
    },
    resetCursor(coords = null) {
      return resetCursorPosition(page, coords);
    },
  };
}

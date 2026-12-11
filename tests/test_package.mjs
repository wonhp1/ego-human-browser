#!/usr/bin/env node
/**
 * ego-human-browser — Package, Contract & Static Hygiene Integration Test
 *
 * Verifies:
 *   1. Skill layout, required files & SKILL.md YAML frontmatter
 *   2. ego_human_browser.mjs full export contract & BEHAVIOR_PRESETS
 *   3. createHumanSession end-to-end binding across all methods on a mock ego-browser page
 *   4. Session profile, form orderGroup, review, and cooldown verification
 *   5. Universal checkSecurityChallengeAndHandOff (security checks + extraRules + 0 false positives)
 *   6. Repository-wide static hygiene & 100% domain neutrality audit
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SKILL_DIR = path.join(REPO_ROOT, ".agents", "skills", "ego-human-browser");
const ENGINE_PATH = path.join(SKILL_DIR, "scripts", "ego_human_browser.mjs");

// ---------------------------------------------------------------------------
// Minimal Virtual DOM & Mock ego-browser Page/Task Harness
// ---------------------------------------------------------------------------

function splitSelectorList(selector) {
  const parts = [];
  let cur = "";
  let depthBracket = 0;
  let depthParen = 0;
  let quote = null;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      cur += ch;
      if (ch === quote && selector[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      depthBracket += 1;
      cur += ch;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
      cur += ch;
    } else if (ch === "(") {
      depthParen += 1;
      cur += ch;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
      cur += ch;
    } else if (ch === "," && depthBracket === 0 && depthParen === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitCombinators(compound) {
  const tokens = [];
  let cur = "";
  let depthBracket = 0;
  let depthParen = 0;
  let quote = null;
  for (let i = 0; i < compound.length; i += 1) {
    const ch = compound[i];
    if (quote) {
      cur += ch;
      if (ch === quote && compound[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      depthBracket += 1;
      cur += ch;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
      cur += ch;
    } else if (ch === "(") {
      depthParen += 1;
      cur += ch;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
      cur += ch;
    } else if ((ch === " " || ch === ">") && depthBracket === 0 && depthParen === 0) {
      if (cur.trim()) tokens.push(cur.trim());
      if (ch === ">") tokens.push(">");
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) tokens.push(cur.trim());
  return tokens;
}

function matchSimpleSelector(el, rawSel) {
  if (!el || !rawSel) return false;
  const sel = rawSel.trim();
  if (!sel || sel === "*") return true;

  // Strip pseudo-classes like :visible or :not(...) minimally
  let working = sel;
  const notRegex = /:not\(([^()]+)\)/g;
  const notList = [];
  working = working.replace(notRegex, (_, inner) => {
    notList.push(inner.trim());
    return "";
  });
  // Remove other simple pseudos like :visible, :enabled, :focus
  working = working.replace(/:[a-zA-Z-]+(\([^)]*\))?/g, "");

  for (const neg of notList) {
    if (matchSimpleSelector(el, neg)) return false;
  }

  // Extract attribute selectors
  const attrRegex = /\[\s*([a-zA-Z0-9_-]+)\s*(?:([*^$|~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*([iIsS])?)?\s*\]/g;
  const attrs = [];
  working = working.replace(attrRegex, (_, name, op, v1, v2, v3, flag) => {
    attrs.push({ name: name.toLowerCase(), op: op || null, val: v1 ?? v2 ?? v3 ?? "", ci: (flag || "").toLowerCase() === "i" });
    return "";
  });

  // Extract #id and .class tokens and optional leading tag
  const tagMatch = working.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    working = working.slice(tagMatch[0].length);
  }

  const idMatches = [...working.matchAll(/#([a-zA-Z0-9_-]+)/g)];
  for (const m of idMatches) {
    if ((el.id || "") !== m[1]) return false;
  }

  const clsMatches = [...working.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  const elClasses = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
  for (const m of clsMatches) {
    if (!elClasses.has(m[1])) return false;
  }

  for (const a of attrs) {
    const rawVal = el.getAttribute(a.name);
    if (rawVal === null || rawVal === undefined) return false;
    if (!a.op) continue;
    const actual = a.ci ? String(rawVal).toLowerCase() : String(rawVal);
    const expected = a.ci ? String(a.val).toLowerCase() : String(a.val);
    if (a.op === "=" && actual !== expected) return false;
    if (a.op === "*=" && !actual.includes(expected)) return false;
    if (a.op === "^=" && !actual.startsWith(expected)) return false;
    if (a.op === "$=" && !actual.endsWith(expected)) return false;
    if (a.op === "~=" && !actual.split(/\s+/).includes(expected)) return false;
    if (a.op === "|=" && actual !== expected && !actual.startsWith(`${expected}-`)) return false;
  }

  return true;
}

function matchCompoundSelector(el, compound) {
  const tokens = splitCombinators(compound);
  if (tokens.length === 0) return false;
  let idx = tokens.length - 1;
  if (!matchSimpleSelector(el, tokens[idx])) return false;
  idx -= 1;
  let current = el;
  while (idx >= 0) {
    let directChild = false;
    if (tokens[idx] === ">") {
      directChild = true;
      idx -= 1;
    }
    const targetToken = tokens[idx];
    if (directChild) {
      if (!current.parentElement || !matchSimpleSelector(current.parentElement, targetToken)) {
        return false;
      }
      current = current.parentElement;
    } else {
      let ancestor = current.parentElement;
      let matched = false;
      while (ancestor) {
        if (matchSimpleSelector(ancestor, targetToken)) {
          current = ancestor;
          matched = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (!matched) return false;
    }
    idx -= 1;
  }
  return true;
}

function makeMockElement(spec, parent = null) {
  const attrs = new Map();
  if (spec.id) attrs.set("id", spec.id);
  if (spec.className) attrs.set("class", spec.className);
  if (spec.attrs) {
    for (const [k, v] of Object.entries(spec.attrs)) {
      if (v !== null && v !== undefined) attrs.set(k.toLowerCase(), String(v));
    }
  }
  const rect = spec.rect || { left: 120, top: 180, width: 220, height: 48 };
  const hidden = Boolean(spec.hidden);

  const el = {
    nodeType: 1,
    tagName: String(spec.tag || "div").toUpperCase(),
    id: spec.id || "",
    className: spec.className || "",
    type: attrs.get("type") || "",
    name: attrs.get("name") || "",
    src: attrs.get("src") || "",
    href: attrs.get("href") || "",
    placeholder: attrs.get("placeholder") || "",
    title: attrs.get("title") || "",
    value: spec.value ?? "",
    checked: Boolean(spec.checked),
    disabled: Boolean(spec.disabled),
    hidden,
    parentElement: parent,
    parentNode: parent,
    children: [],
    style: {
      display: hidden ? "none" : (spec.style?.display || "block"),
      visibility: hidden ? "hidden" : (spec.style?.visibility || "visible"),
      opacity: hidden ? "0" : (spec.style?.opacity || "1"),
    },
    _ownText: spec.text || "",
    get textContent() {
      const childText = this.children.map((c) => c.textContent).filter(Boolean).join(" ");
      return [this._ownText, childText].filter(Boolean).join(" ").trim();
    },
    get innerText() {
      if (this.hidden || this.style.display === "none" || this.style.visibility === "hidden") return "";
      const childText = this.children.map((c) => c.innerText).filter(Boolean).join(" ");
      return [this._ownText, childText].filter(Boolean).join(" ").trim();
    },
    get offsetWidth() {
      return this.hidden || this.style.display === "none" ? 0 : rect.width;
    },
    get offsetHeight() {
      return this.hidden || this.style.display === "none" ? 0 : rect.height;
    },
    getAttribute(name) {
      const key = String(name).toLowerCase();
      if (attrs.has(key)) return attrs.get(key);
      return null;
    },
    hasAttribute(name) {
      return attrs.has(String(name).toLowerCase());
    },
    getBoundingClientRect() {
      if (this.hidden || this.style.display === "none") {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
      }
      return {
        x: rect.left,
        y: rect.top,
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height,
      };
    },
    getClientRects() {
      if (this.hidden || this.style.display === "none" || rect.width <= 0 || rect.height <= 0) return [];
      return [this.getBoundingClientRect()];
    },
    matches(selector) {
      return splitSelectorList(selector).some((part) => matchCompoundSelector(this, part));
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const parts = splitSelectorList(selector);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some((p) => matchCompoundSelector(child, p))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    },
    cloneNode(deep = false) {
      const clonedSpec = {
        tag: this.tagName.toLowerCase(),
        id: this.id,
        className: this.className,
        attrs: Object.fromEntries(attrs.entries()),
        rect: { ...rect },
        hidden: this.hidden,
        style: { ...this.style },
        text: this._ownText,
        value: this.value,
        checked: this.checked,
      };
      const copy = makeMockElement(clonedSpec, null);
      if (deep) {
        copy.children = this.children.map((c) => {
          const cc = c.cloneNode(true);
          cc.parentElement = copy;
          cc.parentNode = copy;
          return cc;
        });
      }
      return copy;
    },
  };

  if (Array.isArray(spec.children)) {
    el.children = spec.children.map((c) => makeMockElement(c, el));
  }
  return el;
}

function createMockPage({
  url = "https://example.com/app",
  title = "Demo App",
  viewport = { width: 1280, height: 800 },
  scrollHeight = 2400,
  elements = [],
} = {}) {
  const rootBody = makeMockElement({
    tag: "body",
    rect: { left: 0, top: 0, width: viewport.width, height: scrollHeight },
    children: elements,
  });

  const events = {
    mouseMoves: [],
    mouseClicks: [],
    mouseWheels: [],
    clicks: [],
    hovers: [],
    focuses: [],
    selects: [],
    typed: [],
    pressed: [],
    pasted: [],
    labelViolations: [],
  };

  let scrollY = 0;

  const mockDocument = {
    title,
    body: rootBody,
    documentElement: {
      scrollHeight,
      clientHeight: viewport.height,
      clientWidth: viewport.width,
      scrollTop: 0,
      get innerText() {
        return rootBody.innerText;
      },
      get textContent() {
        return rootBody.textContent;
      },
    },
    querySelector: (sel) => rootBody.querySelector(sel),
    querySelectorAll: (sel) => rootBody.querySelectorAll(sel),
    getElementById: (id) => rootBody.querySelector(`#${id}`),
    elementFromPoint: (x, y) => {
      let hit = rootBody;
      const walk = (node) => {
        for (const child of node.children) {
          if (child.hidden || child.style.display === "none") continue;
          const r = child.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            hit = child;
          }
          walk(child);
        }
      };
      walk(rootBody);
      return hit;
    },
  };

  const mockWindow = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    get scrollY() {
      return scrollY;
    },
    get pageYOffset() {
      return scrollY;
    },
    location: { href: url },
    getComputedStyle: (el) => ({
      display: el?.style?.display || "block",
      visibility: el?.style?.visibility || "visible",
      opacity: el?.style?.opacity || "1",
    }),
    scrollTo: (_x, y) => {
      scrollY = Math.max(0, Math.min(scrollHeight - viewport.height, Number(y) || 0));
    },
  };

  const assertNoLabel = (method, opts) => {
    if (opts && typeof opts === "object" && "label" in opts) {
      events.labelViolations.push({ method, opts });
    }
  };

  const page = {
    _events: events,
    url: () => url,
    info: async () => ({ url, title }),
    mouse: {
      move: async (x, y, opts) => {
        events.mouseMoves.push({ x, y, opts });
      },
      click: async (x, y, opts) => {
        events.mouseClicks.push({ x, y, opts });
      },
      wheel: async (dx, dy, opts) => {
        scrollY = Math.max(0, Math.min(scrollHeight - viewport.height, scrollY + (Number(dy) || 0)));
        mockDocument.documentElement.scrollTop = scrollY;
        events.mouseWheels.push({ dx, dy, opts });
      },
    },
    keyboard: {
      type: async (text, opts) => {
        assertNoLabel("keyboard.type", opts);
        events.typed.push(String(text));
      },
      insertText: async (text, opts) => {
        assertNoLabel("keyboard.insertText", opts);
        events.typed.push(String(text));
      },
      press: async (key, opts) => {
        assertNoLabel("keyboard.press", opts);
        events.pressed.push(String(key));
      },
      paste: async (payload, opts) => {
        assertNoLabel("keyboard.paste", opts);
        events.pasted.push(payload);
      },
    },
    click: async (selector, opts) => {
      events.clicks.push({ selector, opts });
    },
    hover: async (selector, opts) => {
      events.hovers.push({ selector, opts });
    },
    focus: async (selector, opts) => {
      assertNoLabel("focus", opts);
      events.focuses.push(selector);
    },
    selectOption: async (selector, value) => {
      events.selects.push({ selector, value });
    },
    waitForSelector: async (_selector, opts) => {
      assertNoLabel("waitForSelector", opts);
      return true;
    },
    evaluate: async (fn, arg) => {
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      const prevLocation = globalThis.location;
      const prevGetComputedStyle = globalThis.getComputedStyle;
      globalThis.window = mockWindow;
      globalThis.document = mockDocument;
      globalThis.location = mockWindow.location;
      globalThis.getComputedStyle = mockWindow.getComputedStyle;
      try {
        return await fn(arg);
      } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
        if (prevLocation === undefined) delete globalThis.location;
        else globalThis.location = prevLocation;
        if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
        else globalThis.getComputedStyle = prevGetComputedStyle;
      }
    },
  };

  return page;
}

function createMockTask() {
  let handOffCalls = 0;
  return {
    spaceId: 1,
    get handOffCalls() {
      return handOffCalls;
    },
    handOff: async () => {
      handOffCalls += 1;
      return { handedOff: true };
    },
  };
}

function stdDev(values) {
  if (!values.length) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

async function collectRepoFiles(dir, out = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectRepoFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------

const checks = [];
function registerCheck(name, fn) {
  checks.push({ name, fn });
}

// 1. Skill layout, required files & SKILL.md frontmatter
registerCheck("1. Skill layout, required files & SKILL.md frontmatter", async () => {
  const requiredFiles = [
    ".gitignore",
    "README.md",
    ".agents/skills/ego-human-browser/SKILL.md",
    ".agents/skills/ego-human-browser/references/presets_and_api.md",
    ".agents/skills/ego-human-browser/scripts/ego_human_browser.mjs",
    ".agents/skills/ego-human-browser/scripts/test_engine.mjs",
    "tests/test_package.mjs",
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(REPO_ROOT, rel);
    const stat = await fs.stat(abs);
    assert.ok(stat.isFile() && stat.size > 0, `Missing or empty required file: ${rel}`);
  }

  const skillMd = await fs.readFile(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  const fmMatch = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, "SKILL.md must start with YAML frontmatter");
  const fm = fmMatch[1];
  assert.match(fm, /^name:\s*ego-human-browser\s*$/m, "SKILL.md frontmatter must declare name: ego-human-browser");
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  assert.ok(descMatch && descMatch[1].trim().length >= 40, "SKILL.md frontmatter description must be descriptive");

  const readmeMd = await fs.readFile(path.join(REPO_ROOT, "README.md"), "utf8");
  for (const [label, doc] of [
    ["SKILL.md", skillMd],
    ["README.md", readmeMd],
  ]) {
    assert.ok(doc.includes("pathToFileURL"), `${label} must document pathToFileURL absolute dynamic import`);
    assert.ok(doc.includes("createHumanSession"), `${label} must document createHumanSession`);
    assert.ok(doc.includes("handOff"), `${label} must document security handOff`);
    assert.ok(doc.includes("strict") && doc.includes("balanced") && doc.includes("fast"), `${label} must document all 3 presets`);
  }
});

// 2. Export contract & BEHAVIOR_PRESETS differentiation
registerCheck("2. ego_human_browser.mjs full export contract & BEHAVIOR_PRESETS", async () => {
  const mod = await import(pathToFileURL(ENGINE_PATH).href);

  const requiredFunctions = [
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

  for (const fnName of requiredFunctions) {
    assert.equal(typeof mod[fnName], "function", `Missing or non-function export: ${fnName}`);
  }

  assert.equal(typeof mod.BEHAVIOR_PRESETS, "object", "BEHAVIOR_PRESETS must be exported");
  assert.ok(Object.isFrozen(mod.BEHAVIOR_PRESETS), "BEHAVIOR_PRESETS must be frozen");

  const { strict, balanced, fast } = mod.BEHAVIOR_PRESETS;
  assert.ok(strict && balanced && fast, "BEHAVIOR_PRESETS must define strict, balanced, fast");

  assert.ok(strict.overshootProb > balanced.overshootProb && balanced.overshootProb > fast.overshootProb, "overshootProb must order strict > balanced > fast");
  assert.equal(fast.overshootProb, 0, "fast.overshootProb must be 0");

  assert.ok(strict.reverseScrollProb > balanced.reverseScrollProb && balanced.reverseScrollProb > fast.reverseScrollProb, "reverseScrollProb must order strict > balanced > fast");
  assert.equal(fast.reverseScrollProb, 0, "fast.reverseScrollProb must be 0");

  assert.ok(strict.typoCorrectionProb > balanced.typoCorrectionProb && balanced.typoCorrectionProb > fast.typoCorrectionProb, "typoCorrectionProb must order strict > balanced > fast");
  assert.equal(fast.typoCorrectionProb, 0, "fast.typoCorrectionProb must be 0");

  assert.ok(strict.longPauseProb > balanced.longPauseProb && balanced.longPauseProb > fast.longPauseProb, "longPauseProb must order strict > balanced > fast");
  assert.equal(fast.longPauseProb, 0, "fast.longPauseProb must be 0");

  assert.ok(strict.cooldownLongTailProb > balanced.cooldownLongTailProb && balanced.cooldownLongTailProb > fast.cooldownLongTailProb, "cooldownLongTailProb must order strict > balanced > fast");
  assert.equal(fast.cooldownLongTailProb, 0, "fast.cooldownLongTailProb must be 0");

  assert.ok(
    Array.isArray(strict.curveStrength) &&
      Array.isArray(balanced.curveStrength) &&
      Array.isArray(fast.curveStrength),
    "curveStrength must be [min, max] tuples across all presets",
  );
  assert.ok(
    strict.curveStrength[1] > balanced.curveStrength[1] && balanced.curveStrength[1] > fast.curveStrength[1],
    "curveStrength upper bound must order strict > balanced > fast",
  );
});

// 3. createHumanSession full method binding integration
registerCheck("3. createHumanSession full method binding on mock page", async () => {
  const { createHumanSession } = await import(pathToFileURL(ENGINE_PATH).href);

  const page = createMockPage({
    url: "https://example.org/workspace/editor",
    title: "Workspace Editor",
    elements: [
      { tag: "button", id: "menu-trigger", text: "Menu", rect: { left: 100, top: 120, width: 140, height: 40 } },
      { tag: "input", id: "name-input", attrs: { type: "text", name: "fullName" }, rect: { left: 100, top: 200, width: 260, height: 38 } },
      { tag: "input", id: "email-input", attrs: { type: "email", name: "email" }, rect: { left: 100, top: 260, width: 260, height: 38 } },
      { tag: "select", id: "role-select", attrs: { name: "role" }, rect: { left: 100, top: 320, width: 200, height: 38 } },
      { tag: "input", id: "agree-box", attrs: { type: "checkbox", name: "agree" }, rect: { left: 100, top: 380, width: 24, height: 24 } },
      { tag: "div", id: "editor-body", attrs: { contenteditable: "true" }, rect: { left: 100, top: 440, width: 520, height: 180 } },
      { tag: "button", id: "submit-btn", text: "Submit", rect: { left: 100, top: 650, width: 180, height: 44 } },
    ],
  });
  const task = createMockTask();

  const human = createHumanSession(page, {
    task,
    preset: "fast",
    tempo: "brisk",
  });

  const expectedProps = [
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
  for (const prop of expectedProps) {
    assert.ok(prop in human, `createHumanSession missing property: ${prop}`);
  }
  assert.equal(human.preset, "fast");
  assert.equal(human.profile.preset, "fast");

  human.resetCursor({ x: 80, y: 80 });
  const startPos = human.getCursor();
  assert.equal(startPos.x, 80);
  assert.equal(startPos.y, 80);

  const moveRes = await human.move(280, 180, { dryRun: true });
  assert.ok(moveRes && typeof moveRes.distance === "number" && moveRes.distance > 100);

  const hoverRes = await human.hover("#menu-trigger", { minHoverMs: 10, maxHoverMs: 25, microJitter: true, dryRun: true });
  assert.equal(hoverRes.isTrusted, true);
  assert.equal(hoverRes.method, "mouse.move", "human.hover should resolve visible element via mouse.move");
  assert.equal(hoverRes.microJitterApplied, true, "human.hover should apply microJitter within element bounds");
  assert.ok(page._events.mouseMoves.length > 0, "human.hover should move mouse via page.mouse.move");

  const clickRes = await human.click("#submit-btn", { minSettleMs: 5, maxSettleMs: 15, dryRun: true });
  assert.equal(clickRes.isTrusted, true);
  assert.equal(clickRes.method, "mouse.click", "human.click should resolve visible element via mouse.click");
  assert.ok(page._events.mouseClicks.length >= 1, "human.click should dispatch real mouse.click");

  const wheelRes = await human.wheel(320, { dryRun: true });
  assert.ok(wheelRes && wheelRes.ticks >= 3);

  const readRes = await human.readPage({ minScrolls: 1, maxScrolls: 2, dryRun: true });
  assert.ok(readRes && typeof readRes.readingPattern === "string");

  const typeRes = await human.type("#name-input", "Alex Kim", { dryRun: true });
  assert.ok(typeRes);

  const formRes = await human.fillForm(
    [
      { selector: "#name-input", value: "Alex Kim", type: "text", orderGroup: 0 },
      { selector: "#email-input", value: "alex@example.org", type: "text", orderGroup: 0 },
      { selector: "#role-select", value: "editor", type: "select", orderGroup: 1 },
      { selector: "#agree-box", type: "checkbox", orderGroup: 2 },
    ],
    { minFieldPauseMs: 5, maxFieldPauseMs: 15, dryRun: true },
  );
  assert.equal(formRes.filledCount, 4);
  assert.equal(formRes.executionOrder.length, 4);

  const composeRes = await human.composeBlocks(
    [
      { type: "text", mode: "type", text: "Hello world." },
      { type: "pause", minPauseMs: 5, maxPauseMs: 10 },
    ],
    { dryRun: true },
  );
  assert.equal(composeRes.totalBlocks, 2);
  assert.equal(composeRes.typedBlocks, 1);
  assert.equal(composeRes.pauseBlocks, 1);

  const reviewRes = await human.reviewBeforeSubmit({ dryRun: true });
  assert.ok(reviewRes && typeof reviewRes.previewStyle === "string");

  const cooldownRes = await human.cooldown(10, 20, { dryRun: true });
  assert.equal(cooldownRes.dryRun, true);
  assert.equal(cooldownRes.waited, false);
  assert.ok(cooldownRes.delaySec >= 10);

  const secRes = await human.checkSecurity();
  assert.equal(secRes.blocked, false);
  assert.equal(task.handOffCalls, 0);

  assert.deepEqual(
    page._events.labelViolations,
    [],
    `label option must only be passed to pointer actions, got violations: ${JSON.stringify(page._events.labelViolations)}`,
  );
});

// 4. Session profile, form orderGroup, review, and cooldown verification
registerCheck("4. Session profile, form orderGroup, review, and cooldown verification", async () => {
  const {
    createSessionRhythmProfile,
    humanFillForm,
    humanReviewBeforeSubmit,
    humanCooldown,
  } = await import(pathToFileURL(ENGINE_PATH).href);

  // 4a. Session profile checks
  const tempos = new Set();
  const mouseScales = [];
  for (let i = 0; i < 64; i += 1) {
    const prof = createSessionRhythmProfile({ preset: "balanced", tempo: "random" });
    tempos.add(prof.tempo);
    mouseScales.push(prof.mouseSpeedScale);
  }
  assert.equal(tempos.size, 4, `Expected all 4 tempos across 64 profiles, got: ${[...tempos].join(", ")}`);
  assert.ok(stdDev(mouseScales) > 0.05, `Expected mouseSpeedScale std > 0.05, got ${stdDev(mouseScales).toFixed(4)}`);

  // 4b. humanFillForm orderGroup checks
  const dummyPage = createMockPage();
  const fields = [
    { selector: "#f-a", value: "A", orderGroup: 0 },
    { selector: "#f-b", value: "B", orderGroup: 0 },
    { selector: "#f-c", value: "C", orderGroup: 0 },
    { selector: "#f-d", value: "D", orderGroup: 0 },
    { selector: "#f-e", value: "E", orderGroup: 1 },
    { selector: "#f-f", value: "F", orderGroup: 1 },
    { selector: "#f-g", value: "G", orderGroup: 2 },
  ];
  const group0Perms = new Set();
  const groupBySelector = new Map(fields.map((f) => [f.selector, f.orderGroup]));

  for (let i = 0; i < 40; i += 1) {
    const res = await humanFillForm(dummyPage, fields, { randomizeOrder: true, dryRun: true });
    assert.equal(res.executionOrder.length, fields.length);
    const groups = res.executionOrder.map((sel) => groupBySelector.get(sel));
    for (let j = 1; j < groups.length; j += 1) {
      assert.ok(groups[j] >= groups[j - 1], `orderGroup violated: ${JSON.stringify(res.executionOrder)}`);
    }
    group0Perms.add(res.executionOrder.slice(0, 4).join("|"));
  }
  assert.ok(group0Perms.size >= 4, `Expected >= 4 intra-group permutations, got ${group0Perms.size}`);

  // 4c. humanReviewBeforeSubmit style checks
  const previewStyles = new Set();
  for (let i = 0; i < 64; i += 1) {
    const res = await humanReviewBeforeSubmit(dummyPage, { dryRun: true });
    previewStyles.add(res.previewStyle);
  }
  assert.equal(previewStyles.size, 4, `Expected all 4 previewStyle variants across 64 runs, got: ${[...previewStyles].join(", ")}`);

  // 4d. humanCooldown delay range & short-wait guard
  const strictProfile = createSessionRhythmProfile({ preset: "strict", tempo: "steady" });
  let longTailHits = 0;
  for (let i = 0; i < 64; i += 1) {
    const res = await humanCooldown(10, 30, { dryRun: true, sessionProfile: strictProfile });
    if (res.isLongTail) {
      longTailHits += 1;
      assert.ok(res.delaySec >= 45, `Long-tail delay should be >= 45s, got ${res.delaySec}`);
    } else {
      assert.ok(res.delaySec >= 10 && res.delaySec <= 30, `Normal cooldown out of [10,30]: ${res.delaySec}`);
    }
  }
  assert.ok(longTailHits >= 1, "Expected at least 1 long-tail cooldown hit across 64 strict samples");

  for (let i = 0; i < 20; i += 1) {
    const shortRes = await humanCooldown(1, 3, { dryRun: true, sessionProfile: strictProfile });
    assert.equal(shortRes.isLongTail, false, "Short cooldown (maxSec < 5) must auto-disable long-tail");
  }
});

// 5. Universal checkSecurityChallengeAndHandOff (4 categories + extraRules + 0 false positives)
registerCheck("5. checkSecurityChallengeAndHandOff (Turnstile/reCAPTCHA/2FA/Login + extraRules + 0 false positives)", async () => {
  const { checkSecurityChallengeAndHandOff } = await import(pathToFileURL(ENGINE_PATH).href);

  // 5a. Cloudflare Turnstile
  {
    const page = createMockPage({
      url: "https://portal.example.com/checkout",
      elements: [
        {
          tag: "iframe",
          attrs: { src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/widget", title: "Widget containing a Cloudflare security challenge" },
          rect: { left: 100, top: 100, width: 300, height: 65 },
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true, "Turnstile widget must trigger blocked=true");
    assert.equal(task.handOffCalls, 1, "Turnstile must immediately call task.handOff()");
  }

  // 5b. reCAPTCHA
  {
    const page = createMockPage({
      url: "https://app.example.com/signup",
      elements: [
        {
          tag: "div",
          className: "g-recaptcha",
          attrs: { "data-sitekey": "demo-key" },
          children: [
            {
              tag: "iframe",
              attrs: { src: "https://www.google.com/recaptcha/api2/anchor?k=demo", title: "reCAPTCHA" },
              rect: { left: 120, top: 150, width: 304, height: 78 },
            },
          ],
          rect: { left: 120, top: 150, width: 304, height: 78 },
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true, "reCAPTCHA widget must trigger blocked=true");
    assert.equal(task.handOffCalls, 1, "reCAPTCHA must immediately call task.handOff()");
  }

  // 5c. 2FA / OTP challenge
  {
    const page = createMockPage({
      url: "https://account.example.com/verify-device",
      elements: [
        {
          tag: "form",
          children: [
            { tag: "h1", text: "Two-Factor Authentication — Enter your 6-digit verification code" },
            {
              tag: "input",
              id: "otp-code",
              attrs: { type: "text", name: "otp", autocomplete: "one-time-code", placeholder: "Verification code" },
              rect: { left: 100, top: 200, width: 220, height: 42 },
            },
          ],
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true, "2FA/OTP form must trigger blocked=true");
    assert.equal(task.handOffCalls, 1, "2FA/OTP must immediately call task.handOff()");
  }

  // 5d. Login / Re-auth challenge
  {
    const page = createMockPage({
      url: "https://app.example.com/login?next=%2Fdashboard",
      elements: [
        {
          tag: "form",
          children: [
            { tag: "h2", text: "Sign in to continue" },
            { tag: "input", attrs: { type: "email", name: "email" }, rect: { left: 100, top: 180, width: 240, height: 40 } },
            { tag: "input", attrs: { type: "password", name: "password" }, rect: { left: 100, top: 240, width: 240, height: 40 } },
            { tag: "button", text: "Sign in", rect: { left: 100, top: 300, width: 120, height: 40 } },
          ],
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, true, "Login reauth form must trigger blocked=true");
    assert.equal(task.handOffCalls, 1, "Login reauth must immediately call task.handOff()");
  }

  // 5e. Custom extraRules plugin
  {
    const page = createMockPage({
      url: "https://tickets.example.com/waiting-room/event-42",
      elements: [
        {
          tag: "div",
          id: "queue-verification-modal",
          text: "접속 대기열 확인이 필요합니다",
          rect: { left: 200, top: 200, width: 420, height: 240 },
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task, {
      extraRules: [
        {
          category: "bot_verification",
          label: "custom-queue-gate",
          urlPatterns: ["/waiting-room"],
          selectors: ["#queue-verification-modal"],
          textPatterns: ["접속 대기열 확인"],
        },
      ],
    });
    assert.equal(res.blocked, true, "extraRules custom gate must trigger blocked=true");
    assert.equal(task.handOffCalls, 1, "extraRules custom gate must immediately call task.handOff()");
  }

  // 5f. Normal benign article mentioning CAPTCHA / 2FA & hex ID with "2fa" -> 0 false positives!
  {
    const page = createMockPage({
      url: "https://news.example.com/articles/post-9b2fa71c",
      title: "How Modern Websites Explain Security",
      elements: [
        {
          tag: "main",
          children: [
            {
              tag: "article",
              id: "article-8f2fa91c",
              children: [
                { tag: "h1", text: "Understanding CAPTCHA, reCAPTCHA, and Two-Factor Authentication" },
                {
                  tag: "p",
                  text: "Many websites discuss CAPTCHA, 2단계 인증, verification code, and unusual traffic in security tutorials. This article is ordinary editorial content.",
                },
              ],
            },
          ],
        },
      ],
    });
    const task = createMockTask();
    const res = await checkSecurityChallengeAndHandOff(page, task);
    assert.equal(res.blocked, false, `Normal article must NOT trigger false positive: ${JSON.stringify(res)}`);
    assert.equal(task.handOffCalls, 0, "Normal article must call task.handOff() 0 times");
  }
});

// 6. Repository-wide static hygiene & 100% domain neutrality audit
registerCheck("6. Repository-wide static hygiene & domain neutrality audit", async () => {
  const files = await collectRepoFiles(REPO_ROOT);
  assert.ok(files.length >= 6, `Expected >= 6 repository files, found ${files.length}`);

  // Build patterns dynamically so this audit file never self-triggers
  const macHomeRe = new RegExp("/" + "Users/[A-Za-z0-9._-]+");
  const winHomeRe = new RegExp("[A-Z]:\\\\" + "Users\\\\[A-Za-z0-9._-]+", "i");

  const forbiddenDomainTokens = [
    "blog." + "naver.com",
    "PostWrite" + "Form",
    "nid" + "login",
    "any" + "trich",
    "brand" + "connect",
    "coupa." + "ng",
    "서로" + "이웃",
    "브랜드" + "커넥트",
    "스마트" + "에디터",
    "Smart" + "Editor",
    "category" + "No=23",
    "네이버" + " 블로그",
    "naver" + "-blog",
  ];

  const brokenPipeRe = new RegExp("ego-browser\\s+nodejs\\s+<");
  const relativeSkillImportRe = new RegExp("import\\(\\s*['\"]\\./\\.agents/");

  const playwrightUnsupportedRe = new RegExp(
    "\\.(?:locator|getByRole|getByText|getByLabel|getByPlaceholder|getByTestId|context|route)\\s*\\(",
  );
  const dispatchEventAnyRe = new RegExp("\\bdispatch" + "Event\\s*\\(");
  const dispatchEventCallRe = new RegExp("\\.\\s*dispatch" + "Event\\s*\\(");
  const syntheticDomClickRe = new RegExp(
    "(?:document\\.querySelector(?:All)?\\([^)]*\\)|\\b(?:el|elem|element|node|btn|button|target|input)\\b)\\s*\\.click\\s*\\(",
  );

  const violations = [];

  for (const absPath of files) {
    const relPath = path.relative(REPO_ROOT, absPath);
    const content = await fs.readFile(absPath, "utf8");
    const isTestFile = /(?:^|\/)(?:tests\/|test_[^/]+\.mjs$)/.test(relPath.replace(/\\/g, "/"));

    if (macHomeRe.test(content) || winHomeRe.test(content)) {
      violations.push(`[personal-home-path] ${relPath}`);
    }

    for (const token of forbiddenDomainTokens) {
      if (content.toLowerCase().includes(token.toLowerCase())) {
        violations.push(`[domain-remnant:${token}] ${relPath}`);
      }
    }

    if (brokenPipeRe.test(content)) {
      violations.push(`[broken-stdin-pipe] ${relPath}`);
    }

    if (relativeSkillImportRe.test(content)) {
      violations.push(`[broken-relative-import] ${relPath}`);
    }

    if (absPath.endsWith(".mjs")) {
      if (playwrightUnsupportedRe.test(content)) {
        violations.push(`[playwright-unsupported-api] ${relPath}`);
      }
      if (isTestFile ? dispatchEventCallRe.test(content) : dispatchEventAnyRe.test(content)) {
        violations.push(`[synthetic-dispatchEvent] ${relPath}`);
      }
      if (syntheticDomClickRe.test(content)) {
        violations.push(`[synthetic-dom-click] ${relPath}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Static hygiene violations detected:\n${violations.join("\n")}`);
});

// Execute all checks
let passed = 0;
let failed = 0;
for (const check of checks) {
  try {
    await check.fn();
    passed += 1;
    console.log(`PASS  ${check.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${check.name}`);
    console.error(`      ${err?.stack || err}`);
  }
}

console.log(`\nSummary: ${passed}/${checks.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

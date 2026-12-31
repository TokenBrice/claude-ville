#!/usr/bin/env node

// Adapter helper allowlist (derived from adapters/index.js and adapters/):
// dialogue.js, gitEvents.js, hobotnicaPush.js, hooks.js, sessionPresentation.js, shared.js, t3code.js, toolResults.js, turnState.js.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { isBuiltin } from 'node:module';
import { tokenizeJavaScript } from './support/js-tokens.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '../..');
const ADAPTER_DIR = path.join(REPO_ROOT, 'claudeville', 'adapters');
const CSS_DIR = path.join(REPO_ROOT, 'claudeville', 'css');
const SRC_DIR = path.join(REPO_ROOT, 'claudeville', 'src');
const SOURCE_ROOT = 'http://localhost/src/';

// Parse static imports and re-exports with Node's parser without loading or evaluating browser modules.
if (!vm.SourceTextModule) {
  const result = spawnSync(process.execPath, [
    '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', SCRIPT_PATH,
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

// Domain can read config. Application can use infrastructure (e.g. ChronicleStore).
// Application's ModeManager.js also binds DOM buttons and toggles the mode containers directly.
// Infrastructure can use application contracts: WebSocketClient imports VillageState,
// and ChronicleStore imports TabWriteLease.
const BANNED_LAYER_IMPORTS = {
  domain: ['application', 'infrastructure', 'presentation'],
  application: ['presentation'],
  infrastructure: ['presentation'],
  config: ['application', 'domain', 'infrastructure', 'presentation'],
};
const ADAPTER_HELPERS = new Set([
  'dialogue.js',
  'gitEvents.js',
  'hobotnicaPush.js',
  'hooks.js',
  'sessionPresentation.js',
  'shared.js',
  't3code.js',
  'toolResults.js',
  'turnState.js',
]);
const REQUIRED_DIRECTORIES = [
  'claudeville/src/application',
  'claudeville/src/config',
  'claudeville/src/domain',
  'claudeville/src/infrastructure',
  'claudeville/src/presentation',
  'claudeville/src/presentation/character-mode',
  'claudeville/src/presentation/dashboard-mode',
  'claudeville/src/presentation/shared',
];
const FIXED_POSITION_ALLOWLIST = new Map([
  ['character.css', new Set(['.first-run-hint', '.world-grammar'])],
  ['layout.css', new Set(['.toast-container'])],
  ['modal.css', new Set(['.modal-overlay'])],
  ['strip.css', new Set([':root[data-cv-profile="strip"] #stripRail'])],
  // Top-bar popovers escape the bar's overflow clip; the SOUND panel replaced the mixer panel (7.1).
  ['topbar.css', new Set(['.topbar__connection-panel', '.topbar__spend-panel', '.topbar__sound-panel'])],
]);
const PROFILE_CSS_SCOPES = new Map([
  ['mobile.css', ':root[data-cv-profile="mobile"]'],
  ['strip.css', ':root[data-cv-profile="strip"]'],
]);

function splitSelectorList(prelude) {
  const selectors = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = '';
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < prelude.length) {
        current += prelude[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const normalized = current.trim().replace(/\s+/g, ' ');
      if (normalized) selectors.push(normalized);
      current = '';
    } else {
      current += ch;
    }
  }
  const normalized = current.trim().replace(/\s+/g, ' ');
  if (normalized) selectors.push(normalized);
  return selectors;
}

function collectStyleRules(css, out = []) {
  let i = 0;
  const len = css.length;
  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;
    let start = i;
    let quote = '';
    while (i < len) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < len) i += 2;
        else {
          if (ch === quote) quote = '';
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (ch === '{' || ch === ';') {
        break;
      } else {
        i++;
      }
    }
    if (i >= len) break;
    const prelude = css.slice(start, i).trim();
    if (css[i] === ';') {
      i++;
      continue;
    }
    // css[i] === '{' — find the matching closing brace.
    const bodyStart = i + 1;
    let depth = 1;
    i = bodyStart;
    quote = '';
    while (i < len && depth > 0) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < len) i += 2;
        else {
          if (ch === quote) quote = '';
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (ch === '{') {
        depth++;
        i++;
      } else if (ch === '}') {
        depth--;
        if (depth > 0) i++;
      } else {
        i++;
      }
    }
    const body = css.slice(bodyStart, i);
    i++; // advance past '}'
    if (!prelude) continue;
    if (prelude.startsWith('@')) {
      if (/^@(?:media|supports|layer|container|starting-style|scope|document)\b/i.test(prelude)) {
        collectStyleRules(body, out);
      }
      continue;
    }
    // Keep child declarations out of the parent, even for native CSS nesting.
    const masked = body.replace(cssStrings, '');
    let declarations = '';
    let nested = 0;
    for (const ch of masked) {
      if (ch === '{') nested++;
      else if (ch === '}' && --nested === 0) declarations += ';';
      else if (!nested) declarations += ch;
    }
    for (const selector of splitSelectorList(prelude)) out.push({ selector, body: declarations });
    if (masked.includes('{')) collectStyleRules(body, out);
  }
  return out;
}

function isScopedToProfile(selector, prefix) {
  if (selector === prefix) return true;
  if (!selector.startsWith(prefix)) return false;
  const next = selector[prefix.length];
  return next === ' ' || next === ':' || next === '.' || next === '[' || next === '>' || next === '+' || next === '~';
}

const forbiddenPrimitives = new Set(['arc', 'ellipse', 'createRadialGradient', 'createLinearGradient']);
// Exact, single-use references. New uses in these files still fail.
const exceptions = {
  // Moon phase data names the illuminated arc, not a Canvas method.
  'AtmosphereState.js': ['const { arc, ageDays, fade } = arcState || moonArc(date, minute, solar, site);'],
  // Terrain sectors store a numeric distance along the arc.
  'TerrainTileset.js': [
    'sectorOut.arc = Math.min(frac, 1 - frac) * (TAU / n) * re;',
    ').arc < 0.5) return MORTAR;',
    's.arc < 0.5) return MORTAR;',
    's.arc < 0.5 && du * dv <= 0) return SOFT_MORTAR;',
  ],
  // Debug geometry, never drawn as world art.
  'DebugOverlay.js': [
    'ctx.arc(point.x, point.y - 4, 6, 0, Math.PI * 2);',
    'ctx.arc(x, y, radius, 0, Math.PI * 2);',
    'ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);',
    'ctx.ellipse(contact.x, contact.y, contact.width / 2, contact.depth / 2, 0, 0, Math.PI * 2);',
  ],
  // Semantic extent instrumentation forwards a caller's path to its context.
  'OverlayDirtyTracker.js': ['ctx.arc(x, y, r, ...a);', 'ctx.ellipse(x, y, rx, ry, ...a);'],
  // Record builder delegates to its own geometry method, not Canvas.
  'GroundCueRecords.js': ['this.ellipse(x, y, radius, radius, 0, start, end, counterclockwise);'],
};

function mediumViolations(source, file, tokens) {
  const violations = [];
  const allowed = new Set(exceptions[file]);
  const mate = [];
  const parent = [];
  const stack = [];
  const closes = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < tokens.length; i++) {
    parent[i] = stack.at(-1);
    const { type, value } = tokens[i];
    if (type === 'punct' && (value === '{' || value === '[' || value === '(')) {
      stack.push(i);
    } else if (type === 'punct' && closes[value] === tokens[stack.at(-1)]?.value && stack.length) {
      mate[i] = stack.at(-1);
      mate[stack.pop()] = i;
    }
  }
  const isAssignEq = index => tokens[index]?.type === 'punct' && tokens[index].value === '=' && tokens[index + 1]?.value !== '=';
  function isDestructuringBrace(brace) {
    let cur = brace;
    while (cur !== undefined && tokens[cur]?.type === 'punct' && (tokens[cur].value === '{' || tokens[cur].value === '[')) {
      const close = mate[cur];
      if (close === undefined) return false;
      const after = tokens[close + 1];
      if (isAssignEq(close + 1)) return true;
      if (after?.type === 'ident' && (after.value === 'of' || after.value === 'in')) return true;
      const enc = parent[cur];
      if (enc === undefined) return false;
      const encVal = tokens[enc].value;
      const prev = tokens[cur - 1];
      if (encVal === '{') {
        if (prev?.value !== ':') return false;
        cur = enc;
        continue;
      }
      if (encVal === '[') {
        if (!['[', ',', '...'].includes(prev?.value)) return false;
        cur = enc;
        continue;
      }
      if (encVal === '(') {
        const parenClose = mate[enc];
        if (parenClose === undefined || !['(', ',', '...'].includes(prev?.value)) return false;
        const afterParen = tokens[parenClose + 1];
        if (afterParen?.value === '=>') return true;
        if (afterParen?.value === '{') {
          const before = tokens[enc - 1];
          if (before?.type === 'ident' && ['if', 'while', 'for', 'with', 'switch'].includes(before.value)) return false;
          return true;
        }
        return false;
      }
      return false;
    }
    return false;
  }

  for (const [i, token] of tokens.entries()) {
    if (!forbiddenPrimitives.has(token.value)) continue;
    // Check the member reference itself, even when it is saved or invoked indirectly.
    const receiver = tokens[i - 2];
    const computed = token.type === 'string' && tokens[i - 1]?.value === '[' && tokens[i + 1]?.value === ']'
      && (['ident', 'prop'].includes(receiver?.type) || [')', ']', '?.'].includes(receiver?.value));
    const computedDestructured = token.type === 'string' && tokens[i - 1]?.value === '[' && tokens[i + 1]?.value === ']'
      && ['{', ','].includes(tokens[i - 2]?.value) && tokens[i + 2]?.value === ':'
      && tokens[parent[i - 1]]?.value === '{' && isDestructuringBrace(parent[i - 1]);
    const destructured = computedDestructured || (
      (token.type === 'ident' || token.type === 'string')
      && ['{', ','].includes(tokens[i - 1]?.value)
      && ([':', ',', '}'].includes(tokens[i + 1]?.value) || isAssignEq(i + 1))
      && tokens[parent[i]]?.value === '{'
      && isDestructuringBrace(parent[i])
    );
    if (!computed && !destructured && token.type !== 'prop') continue;
    const start = receiver?.start ?? token.start;
    const exception = [...allowed].find(call => source.startsWith(call, start));
    if (exception && allowed.delete(exception)) continue;
    const line = source.slice(0, token.start).split('\n').length;
    violations.push(`${file}:${line} Medium Contract Rule 1 forbids ${token.value}()`);
  }
  for (const call of allowed) violations.push(`${file} unused Rule 1 exception: ${call}`);
  return violations;
}

const DELEGATE_SHIM_GUARDED_FILES = new Set([
  'presentation/character-mode/IsometricRenderer.js',
  'presentation/character-mode/AgentSprite.js',
  'presentation/character-mode/BuildingSprite.js',
  'presentation/character-mode/HarborTraffic.js',
  'presentation/character-mode/HarborEventIngest.js',
  'presentation/character-mode/HarborMotion.js',
  'presentation/character-mode/HarborMomentsAndCards.js',
  'presentation/character-mode/HarborMarkPainters.js',
  'presentation/character-mode/WorldLifecycle.js',
]);

const NON_DELEGATE_CALLEE_KEYWORDS = new Set([
  'this', 'super', 'new', 'typeof', 'void', 'delete', 'throw', 'yield', 'await', 'return',
  'if', 'for', 'while', 'do', 'switch', 'try', 'catch', 'with', 'function', 'class', 'case',
]);

const MODIFIER_EXPR_PREV = new Set(['=', ':', '?', ',', '=>']);

function buildTokenMates(tokens) {
  const mate = [];
  const stack = [];
  const closes = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < tokens.length; i++) {
    const { type, value } = tokens[i];
    if (type === 'punct' && (value === '{' || value === '[' || value === '(')) {
      stack.push(i);
    } else if (type === 'punct' && closes[value] === tokens[stack.at(-1)]?.value && stack.length) {
      const open = stack.pop();
      mate[i] = open;
      mate[open] = i;
    }
  }
  return mate;
}

function findClassBodyOpen(tokens, mate, classIdx) {
  let k = classIdx + 1;
  if (tokens[k]?.type === 'punct' && (tokens[k].value === ':' || tokens[k].value === '(')) return -1;
  if (tokens[k]?.type === 'ident' && tokens[k].value !== 'extends') k++;
  if (tokens[k]?.type === 'ident' && tokens[k].value === 'extends') {
    k++;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (tok.type === 'ident' && tok.value === 'class') {
        const innerOpen = findClassBodyOpen(tokens, mate, k);
        if (innerOpen < 0 || mate[innerOpen] === undefined) return -1;
        k = mate[innerOpen] + 1;
        continue;
      }
      if (tok.type === 'punct') {
        if (tok.value === '{') break;
        if (tok.value === '(' || tok.value === '[') {
          if (mate[k] === undefined) return -1;
          k = mate[k] + 1;
          continue;
        }
        if (tok.value === ';' || tok.value === ')' || tok.value === ']' || tok.value === '}') return -1;
      }
      k++;
    }
  }
  return tokens[k]?.type === 'punct' && tokens[k].value === '{' && mate[k] !== undefined ? k : -1;
}

function splitTopLevelSpans(tokens, mate, openIdx, closeIdx) {
  const spans = [];
  let spanStart = openIdx + 1;
  let templateDepth = 0;
  let i = openIdx + 1;
  while (i < closeIdx) {
    const tok = tokens[i];
    if (tok.type === 'template_head') {
      templateDepth++;
      i++;
      continue;
    }
    if (tok.type === 'template_tail') {
      templateDepth = Math.max(0, templateDepth - 1);
      i++;
      continue;
    }
    if (templateDepth === 0 && tok.type === 'punct') {
      if (tok.value === '(' || tok.value === '[' || tok.value === '{') {
        const end = mate[i];
        if (end === undefined || end >= closeIdx) return null;
        i = end + 1;
        continue;
      }
      if (tok.value === ',') {
        if (i > spanStart) spans.push([spanStart, i - 1]);
        spanStart = i + 1;
      }
    }
    i++;
  }
  if (closeIdx > spanStart) spans.push([spanStart, closeIdx - 1]);
  return spans;
}

function parseFormalParams(tokens, mate, pOpen, pClose) {
  const rawSpans = splitTopLevelSpans(tokens, mate, pOpen, pClose);
  if (!rawSpans) return null;
  const params = [];
  for (const [start, end] of rawSpans) {
    let idx = start;
    const rest = tokens[idx]?.type === 'punct' && tokens[idx].value === '...';
    if (rest) idx++;
    let bindEnd = end;
    let templateDepth = 0;
    for (let k = idx; k <= end; k++) {
      const tok = tokens[k];
      if (tok.type === 'template_head') { templateDepth++; continue; }
      if (tok.type === 'template_tail') { templateDepth = Math.max(0, templateDepth - 1); continue; }
      if (templateDepth > 0) continue;
      if (tok.type === 'punct' && (tok.value === '(' || tok.value === '[' || tok.value === '{')) {
        const close = mate[k];
        if (close === undefined || close > end) return null;
        k = close;
        continue;
      }
      if (tok.type === 'punct' && tok.value === '=' && tokens[k + 1]?.value !== '=') {
        bindEnd = k - 1;
        break;
      }
    }
    if (idx === bindEnd && tokens[idx]?.type === 'ident') {
      params.push({ kind: 'ident', rest, name: tokens[idx].value });
    } else if (idx <= bindEnd) {
      params.push({ kind: 'pattern', rest, name: null });
    } else {
      return null;
    }
  }
  return params;
}

function isExactDelegateForward(invokeMethod, formalParams, forwardedSpans, tokens) {
  if (invokeMethod === 'call') {
    if (forwardedSpans.length === 1) {
      const [s, e] = forwardedSpans[0];
      if (e - s === 1 && tokens[s]?.type === 'punct' && tokens[s].value === '...'
          && tokens[e]?.type === 'ident' && tokens[e].value === 'arguments') {
        return true;
      }
    }
    if (forwardedSpans.length !== formalParams.length) return false;
    for (let idx = 0; idx < formalParams.length; idx++) {
      const param = formalParams[idx];
      if (param.kind !== 'ident') return false;
      const [s, e] = forwardedSpans[idx];
      if (param.rest) {
        if (e - s !== 1 || tokens[s]?.type !== 'punct' || tokens[s].value !== '...'
            || tokens[e]?.type !== 'ident' || tokens[e].value !== param.name) {
          return false;
        }
      } else if (e !== s || tokens[s]?.type !== 'ident' || tokens[s].value !== param.name) {
        return false;
      }
    }
    return true;
  }
  if (invokeMethod === 'apply') {
    if (forwardedSpans.length === 0) return formalParams.length === 0;
    if (forwardedSpans.length !== 1) return false;
    const [s, e] = forwardedSpans[0];
    if (e !== s || tokens[s]?.type !== 'ident') return false;
    if (tokens[s].value === 'arguments') return true;
    return formalParams.length === 1
      && formalParams[0].kind === 'ident'
      && formalParams[0].rest
      && tokens[s].value === formalParams[0].name;
  }
  return false;
}

function delegateShimViolations(source, file, tokens) {
  if (!DELEGATE_SHIM_GUARDED_FILES.has(file)) return [];
  const violations = [];
  const mate = buildTokenMates(tokens);
  const classBodies = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'class') {
      const open = findClassBodyOpen(tokens, mate, i);
      if (open >= 0) classBodies.add(open);
    }
  }

  // Detect single-statement exact pass-through forwarding shims on instance class methods:
  //   method(a, ...args) { [return] [await] fn[.call|.apply](this, a, ...args); }
  for (const classOpen of classBodies) {
    const classClose = mate[classOpen];
    for (let pos = classOpen + 1; pos < classClose; pos++) {
      const tok = tokens[pos];
      if (tok.type === 'punct' && (tok.value === '(' || tok.value === '[')) {
        if (mate[pos] !== undefined) pos = mate[pos];
        continue;
      }
      if (tok.type !== 'punct' || tok.value !== '{') continue;
      const braceClose = mate[pos];
      if (braceClose === undefined || braceClose > classClose) break;
      const nextPos = braceClose;

      if (!classBodies.has(pos) && tokens[pos - 1]?.type === 'punct' && tokens[pos - 1].value === ')') {
        const pClose = pos - 1;
        const pOpen = mate[pClose];
        if (pOpen !== undefined && pOpen > classOpen) {
          const nameEnd = pOpen - 1;
          let nameStart = -1;
          if (tokens[nameEnd]?.type === 'punct' && tokens[nameEnd].value === ']') {
            const brOpen = mate[nameEnd];
            if (brOpen !== undefined && brOpen > classOpen) nameStart = brOpen;
          } else if (['ident', 'string', 'number'].includes(tokens[nameEnd]?.type)
              && !(tokens[nameEnd].type === 'ident' && tokens[nameEnd].value === 'function')) {
            nameStart = nameEnd;
            if (tokens[nameStart - 1]?.type === 'punct' && tokens[nameStart - 1].value === '#') {
              nameStart--;
            }
          }
          if (nameStart > classOpen) {
            let isStatic = false;
            let isAccessor = false;
            let mod = nameStart - 1;
            while (mod > classOpen) {
              const t = tokens[mod];
              const isMod = (t.type === 'punct' && t.value === '*')
                || (t.type === 'ident' && (t.value === 'static' || t.value === 'async' || t.value === 'get' || t.value === 'set'));
              if (!isMod) break;
              if (mod - 1 > classOpen && tokens[mod - 1]?.type === 'punct' && MODIFIER_EXPR_PREV.has(tokens[mod - 1].value)) {
                break;
              }
              if (t.type === 'ident' && t.value === 'static') isStatic = true;
              if (t.type === 'ident' && (t.value === 'get' || t.value === 'set')) isAccessor = true;
              mod--;
            }
            const beforeMethod = tokens[mod];
            const isFunctionExpr = beforeMethod?.type === 'ident' && beforeMethod.value === 'function';
            const isFieldExpr = mod > classOpen && beforeMethod?.type === 'punct' && MODIFIER_EXPR_PREV.has(beforeMethod.value);
            if (!isStatic && !isAccessor && !isFunctionExpr && !isFieldExpr) {
              const formalParams = parseFormalParams(tokens, mate, pOpen, pClose);
              if (formalParams) {
                let cur = pos + 1;
                if (tokens[cur]?.type === 'ident' && tokens[cur].value === 'return') cur++;
                if (tokens[cur]?.type === 'ident' && tokens[cur].value === 'await') cur++;
                const exprStart = cur;
                const base = tokens[cur];
                if (base?.type === 'ident' && !NON_DELEGATE_CALLEE_KEYWORDS.has(base.value)) {
                  cur++;
                  let lastMember = null;
                  while (cur < braceClose) {
                    const t = tokens[cur];
                    if (t.type === 'punct' && (t.value === '.' || t.value === '?.') && tokens[cur + 1]?.type === 'prop') {
                      lastMember = tokens[cur + 1].value;
                      cur += 2;
                      continue;
                    }
                    if (t.type === 'punct' && t.value === '?.' && tokens[cur + 1]?.type === 'punct' && tokens[cur + 1].value === '[') {
                      const brOpen = cur + 1;
                      const brClose = mate[brOpen];
                      if (brClose === undefined || brClose >= braceClose) { lastMember = null; break; }
                      lastMember = brClose === brOpen + 2 && tokens[brOpen + 1]?.type === 'string'
                        ? tokens[brOpen + 1].value : null;
                      cur = brClose + 1;
                      continue;
                    }
                    if (t.type === 'punct' && t.value === '[') {
                      const brClose = mate[cur];
                      if (brClose === undefined || brClose >= braceClose) { lastMember = null; break; }
                      lastMember = brClose === cur + 2 && tokens[cur + 1]?.type === 'string'
                        ? tokens[cur + 1].value : null;
                      cur = brClose + 1;
                      continue;
                    }
                    break;
                  }
                  if (lastMember === 'call' || lastMember === 'apply') {
                    if (tokens[cur]?.type === 'punct' && tokens[cur].value === '?.') cur++;
                    if (tokens[cur]?.type === 'punct' && tokens[cur].value === '(' && mate[cur] !== undefined && mate[cur] < braceClose) {
                      const callOpen = cur;
                      const callClose = mate[cur];
                      let afterCall = callClose + 1;
                      if (tokens[afterCall]?.type === 'punct' && tokens[afterCall].value === ';') afterCall++;
                      if (afterCall === braceClose) {
                        const callSpans = splitTopLevelSpans(tokens, mate, callOpen, callClose);
                        if (callSpans && callSpans.length >= 1) {
                          const [firstStart, firstEnd] = callSpans[0];
                          if (firstStart === firstEnd && tokens[firstStart]?.type === 'ident' && tokens[firstStart].value === 'this') {
                            if (isExactDelegateForward(lastMember, formalParams, callSpans.slice(1), tokens)) {
                              const line = source.slice(0, tokens[exprStart].start).split('\n').length;
                              violations.push(`${file}:${line} forbids single-statement .${lastMember}(this) delegate shim (use installDelegateMethods)`);
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      pos = nextPos;
    }
  }
  return violations;
}

function sharedInnerHtmlViolations(source, file, tokens) {
  const violations = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value !== 'innerHTML') continue;
    const receiver = tokens[i - 2];
    const computed = token.type === 'string' && tokens[i - 1]?.value === '[' && tokens[i + 1]?.value === ']'
      && (['ident', 'prop'].includes(receiver?.type) || [')', ']', '?.'].includes(receiver?.value));
    if (!computed && token.type !== 'prop') continue;
    const line = source.slice(0, token.start).split('\n').length;
    violations.push(`${file}:${line} presentation/shared/ forbids innerHTML`);
  }
  return violations;
}

function collectLiteralCalls(tokens) {
  return tokens.flatMap((token, index) => {
    const open = tokens[index + 1];
    const specifier = tokens[index + 2];
    const close = tokens[index + 3];
    return token.type === 'ident' && ['import', 'require'].includes(token.value)
      && open?.type === 'punct' && open.value === '('
      && specifier?.type === 'string'
      && close?.type === 'punct' && [')', ','].includes(close.value)
      ? [specifier.value] : [];
  });
}

function checkLayerImports(baseline, fail) {
  const srcDirectoryUrl = pathToFileURL(SRC_DIR + path.sep);
  const observed = new Set();
  const runtime = path.join(REPO_ROOT, 'claudeville');
  const world = 'presentation/character-mode/';
  const unusedFiles = new Set(Object.keys(exceptions));
  for (const entry of fs.readdirSync(runtime, { recursive: true }).filter(file => /\.[cm]?js$/.test(file)).sort()) {
    const inSrc = entry.startsWith('src' + path.sep);
    const file = inSrc ? entry.slice(4) : entry;
    const sourcePath = file.split(path.sep).join('/');
    const baseUrl = new URL(pathToFileURL(path.join(SRC_DIR, file)).href.slice(srcDirectoryUrl.href.length), SOURCE_ROOT);
    const source = fs.readFileSync(path.join(runtime, entry), 'utf8');
    const module = inSrc || entry.endsWith('.mjs')
      ? new vm.SourceTextModule(source, { identifier: sourcePath }) : null;
    const [layer] = sourcePath.split('/');
    const specifiers = new Set(module?.dependencySpecifiers);
    const isWorld = inSrc && sourcePath.startsWith(world);
    const isShared = inSrc && sourcePath.startsWith('presentation/shared/');
    const isShimGuarded = inSrc && DELEGATE_SHIM_GUARDED_FILES.has(sourcePath);
    const needsTokens = /\b(?:import|require)\s*(?:\(|\/)/.test(source)
      || (isWorld && /\b(?:arc|ellipse|createRadialGradient|createLinearGradient)\b|\\[xu]/.test(source))
      || (isShared && /\binnerHTML\b|\\[xu]/.test(source))
      || (isShimGuarded && /\b(?:call|apply)\b|\\[xu]/.test(source));
    const tokens = needsTokens ? tokenizeJavaScript(source) : [];
    if (isWorld) {
      unusedFiles.delete(sourcePath.slice(world.length));
      for (const issue of mediumViolations(source, sourcePath.slice(world.length), tokens)) fail(world + issue);
    }
    if (isShimGuarded) {
      for (const issue of delegateShimViolations(source, sourcePath, tokens)) fail(issue);
    }
    if (isShared) {
      for (const issue of sharedInnerHtmlViolations(source, sourcePath, tokens)) fail(issue);
    }
    for (const dynamicSpecifier of collectLiteralCalls(tokens)) {
      specifiers.add(dynamicSpecifier);
    }
    for (const specifier of specifiers) {
      if (!/^(?:\.\.?\/|\/)/.test(specifier)) {
        if (!isBuiltin(specifier)) fail(`bare runtime import: claudeville/${entry} -> ${specifier}`);
        continue;
      }
      if (!inSrc) continue;
      const url = new URL(specifier, baseUrl);
      if (!url.href.startsWith(SOURCE_ROOT)) continue;
      const targetPath = decodeURIComponent(url.pathname.slice('/src/'.length));
      const [targetLayer] = targetPath.split('/');
      const edge = `${sourcePath} -> ${targetPath}`;
      if (BANNED_LAYER_IMPORTS[layer]?.includes(targetLayer)
          || (sourcePath.startsWith('presentation/shared/') && targetPath.startsWith('presentation/dashboard-mode/'))) {
        fail(`forbidden layer import: ${edge}`);
      } else if (sourcePath.startsWith('presentation/shared/') && targetPath.startsWith('presentation/character-mode/')) {
        observed.add(edge);
        if (!baseline.has(edge)) fail(`new shared-to-character-mode import: ${edge}`);
      }
    }
  }
  for (const file of unusedFiles) fail(`${world}${file} unused Rule 1 exceptions: missing file`);
  for (const edge of baseline) {
    if (!observed.has(edge)) fail(`stale shared-to-character-mode baseline entry: ${edge}`);
  }
}

function measureMarkdownIndent(line) {
  let col = 0;
  let idx = 0;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
    idx++;
  }
  return { col, trimmed: line.slice(idx) };
}

function listItemMetrics(startCol, marker, spaces, rest) {
  const afterMarker = startCol + marker.length;
  if (!rest) return { contentCol: afterMarker + 1, indentedCode: false, textCol: afterMarker + 1 };
  let wsCols = 0;
  for (const ch of spaces) {
    wsCols += ch === '\t' ? 4 - ((afterMarker + wsCols) % 4) : 1;
  }
  const indentedCode = wsCols >= 5;
  return {
    contentCol: afterMarker + (indentedCode ? 1 : wsCols),
    indentedCode,
    textCol: afterMarker + wsCols,
  };
}

function matchFenceOpener(text) {
  const marker = text.match(/^(`{3,}|~{3,})(.*)$/);
  if (!marker) return null;
  if (marker[1][0] === '`' && marker[2].includes('`')) return null;
  return marker[1];
}

function withoutHiddenMarkdown(markdown) {
  const visible = [];
  const listStack = [];
  let fence = null;
  let inComment = false;
  let inParagraph = false;
  let prevDepth = 0;
  const codeOrComment = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--[\s\S]*?(?:-->|$)/g;
  const currentBaseCol = depth => (listStack.length && listStack.at(-1).depth === depth ? listStack.at(-1).contentCol : 0);
  const popListTo = (depth, col) => {
    while (listStack.length && listStack.at(-1).depth === depth && listStack.at(-1).contentCol > col) {
      listStack.pop();
    }
  };
  for (const line of markdown.split(/\r?\n/)) {
    const quote = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? '';
    const depth = quote.split('>').length - 1;
    if (depth !== prevDepth) {
      while (listStack.length && listStack.at(-1).depth > depth) listStack.pop();
      if (fence && depth < fence.depth) fence = null;
      inParagraph = false;
      prevDepth = depth;
    }
    const content = line.slice(quote.length);
    const { col, trimmed } = measureMarkdownIndent(content);
    if (fence) {
      if (!trimmed) {
        visible.push('');
        inParagraph = false;
        continue;
      }
      if (depth === fence.depth && col < fence.baseCol) {
        // Dedenting past the enclosing list item ends both the list item and its fence;
        // re-process this line outside the closed fence.
        fence = null;
        inParagraph = false;
      } else {
        const close = depth === fence.depth && col - fence.baseCol < 4
          ? trimmed.match(/^(`{3,}|~{3,})[ \t]*$/)
          : null;
        if (close && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length) fence = null;
        visible.push('');
        inParagraph = false;
        continue;
      }
    }
    if (!trimmed) {
      visible.push('');
      inParagraph = false;
      continue;
    }
    if (inComment) {
      const uncommented = `<!--${line}`.replace(codeOrComment, (match, ticks) => {
        if (ticks) return match;
        inComment = !match.endsWith('-->');
        return ' ';
      });
      visible.push(uncommented);
      if (!inComment) inParagraph = false;
      continue;
    }
    const isAtxHeading = /^#{1,6}(?:[ \t]|$)/.test(trimmed);
    const isThematicBreakText = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(trimmed);
    const isFenceText = matchFenceOpener(trimmed) !== null;
    const isListStart = !isThematicBreakText && /^([-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(trimmed);
    const isHtmlCommentStart = trimmed.startsWith('<!--');
    if (!inParagraph) {
      popListTo(depth, col);
    } else if (col < currentBaseCol(depth)) {
      // Only a lazy paragraph continuation stays inside a deeper list item;
      // any block-interrupting construct exits all list items deeper than `col`.
      let poppedBase = 0;
      for (let k = listStack.length - 1; k >= 0; k--) {
        if (listStack[k].depth === depth && listStack[k].contentCol <= col) {
          poppedBase = listStack[k].contentCol;
          break;
        }
      }
      if (col - poppedBase <= 3 && (isAtxHeading || isThematicBreakText || isFenceText || isListStart || isHtmlCommentStart)) {
        popListTo(depth, col);
        inParagraph = false;
      }
    }
    let baseCol = currentBaseCol(depth);
    let relCol = col - baseCol;
    if (!inParagraph && relCol >= 4) {
      visible.push('');
      continue;
    }
    const fenceMarker = relCol <= 3 ? matchFenceOpener(trimmed) : null;
    if (fenceMarker) {
      fence = { marker: fenceMarker, depth, baseCol };
      visible.push('');
      inParagraph = false;
      continue;
    }
    let effectiveText = trimmed;
    let curCol = col;
    let isThematicBreak = relCol <= 3 && isThematicBreakText;
    let openedCodeOnListLine = false;
    while (!isThematicBreak && effectiveText) {
      const curRel = curCol - currentBaseCol(depth);
      if (curRel > 3) break;
      const listMatch = effectiveText.match(/^([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/);
      if (!listMatch) break;
      const metrics = listItemMetrics(curCol, listMatch[1], listMatch[2] || '', listMatch[3] || '');
      listStack.push({ depth, contentCol: metrics.contentCol });
      if (metrics.indentedCode) {
        openedCodeOnListLine = true;
        break;
      }
      effectiveText = listMatch[3] || '';
      curCol = metrics.textCol;
      const innerFence = matchFenceOpener(effectiveText);
      if (innerFence) {
        fence = { marker: innerFence, depth, baseCol: metrics.contentCol };
        openedCodeOnListLine = true;
        break;
      }
      isThematicBreak = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(effectiveText);
    }
    if (openedCodeOnListLine) {
      visible.push('');
      inParagraph = false;
      continue;
    }
    const uncommented = line.replace(codeOrComment, (match, ticks) => {
      if (ticks) return match;
      inComment = !match.endsWith('-->');
      return ' ';
    });
    visible.push(uncommented);
    inParagraph = !inComment
      && !isThematicBreak
      && Boolean(effectiveText.trim())
      && !/^#{1,6}(?:[ \t]|$)/.test(effectiveText)
      && !/^[=-]+[ \t]*$/.test(effectiveText)
      && !/^\[(?:[^\[\]\\\n]|\\.)+\]:[ \t]/.test(effectiveText)
      && Boolean(uncommented.trim());
  }
  return visible.join('\n');
}

// GitHub keeps Unicode letters, numbers, combining marks, hyphens and
// underscores, converts each space to a dash and numbers repeated headings.
function markdownAnchors(markdown) {
  const anchors = new Set();
  const lines = markdown.split('\n');
  for (const [i, line] of lines.entries()) {
    const text = line.replace(/^(?: {0,3}>[ \t]?)+/, '').trim();
    const heading = text.match(/^#{1,6}\s+(.+?)(?:\s+#+)?$/)?.[1]
      ?? (/^(?:=+|-+)\s*$/.test(lines[i + 1]?.trim()) ? text : '');
    if (!heading) continue;
    const slug = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&(?:lt|gt|quot|apos);/g, '')
      .toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replaceAll(' ', '-');
    let id = slug;
    for (let n = 1; anchors.has(id); n++) id = `${slug}-${n}`;
    anchors.add(id);
  }
  for (const [, id] of markdown.matchAll(/<a\b[^>]*?\b(?:name|id)=["']([^"']+)["']/gi)) anchors.add(id);
  return anchors;
}

function checkMarkdownLinks(tracked, read, fail) {
  const anchors = new Map();
  const visible = new Map(tracked.filter(file => file.endsWith('.md')).map(file => [file, withoutHiddenMarkdown(read(file))]));
  const trackedPaths = new Set(tracked);
  // shortcut: one level of inline link nesting, use a Markdown parser if deeper nesting needs checking.
  const link = /(?<!\\)(?=\[(?:[^\[\]\\]|\\.|\[[^\[\]]*\])*\]\(\s*(?:<([^<>\n]*)>|((?:\\.|[^\\\s()]|\([^()\s]*\))+))\s*(?:(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))\s*)?\))/g;
  const reference = /^(?: {0,3}>[ \t]?)*[ \t]*\[(?:[^\[\]\\\n]|\\.)+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<([^<>\n]*)>|((?:\\.|[^\s\\<>])+))/gm;
  for (const [file, text] of visible) {
    const markdown = text.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
    for (const [, angled, bare] of [...markdown.matchAll(link), ...markdown.matchAll(reference)]) {
      const href = angled ?? bare;
      if (!href || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const pathname = href.split(/[?#]/, 1)[0].replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1');
      let destination, fragment;
      try {
        destination = decodeURIComponent(pathname);
        fragment = decodeURIComponent(href.split('#').slice(1).join('#'));
      } catch {
        fail(`invalid Markdown link: ${file} -> ${href}`);
        continue;
      }
      const target = !destination ? file : path.posix.normalize(destination.startsWith('/')
        ? destination.slice(1)
        : path.posix.join(path.posix.dirname(file), destination)).replace(/\/$/, '');
      if (target === 'agents' || target.startsWith('agents/')) {
        fail(`Markdown link into agents/: ${file} -> ${href}`);
      } else if (target !== '.' && !trackedPaths.has(target) && !tracked.some(file => file.startsWith(`${target}/`))) {
        fail(`untracked Markdown link target: ${file} -> ${href}`);
      } else if (fragment && visible.has(target)) {
        if (!anchors.has(target)) anchors.set(target, markdownAnchors(visible.get(target)));
        if (!anchors.get(target).has(fragment)) fail(`missing Markdown fragment: ${file} -> ${href}`);
      }
    }
  }
}

const failures = [];
const read = relativePath => fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
const fail = message => failures.push(message.replace(/[\r\n]+/g, ' '));

for (const directory of REQUIRED_DIRECTORIES) {
  if (!fs.existsSync(path.join(REPO_ROOT, directory))) fail(`missing layer directory: ${directory}`);
}

const baseline = JSON.parse(read('scripts/smoke/architecture-baseline.json'));
checkLayerImports(new Set(baseline.sharedToCharacterMode), fail);

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
checkMarkdownLinks(tracked, read, fail);

const packageJson = JSON.parse(read('package.json'));
for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  const packages = Object.keys(packageJson[key] ?? {});
  if (packages.length) fail(`package.json has runtime ${key}: ${packages.sort().join(', ')}`);
}

const adapterIndex = read('claudeville/adapters/index.js');
const adapterImports = new Map();
const requirePattern = /const\s*\{([^}]+)\}\s*=\s*require\(['"]\.\/([^'"]+)['"]\)/g;
for (const match of adapterIndex.matchAll(requirePattern)) {
  const fileName = match[2].endsWith('.js') ? match[2] : `${match[2]}.js`;
  const constructors = match[1].split(',').map(value => value.trim().split(/\s*:\s*/))
    .filter(([name]) => name.endsWith('Adapter')).map(parts => parts.at(-1));
  adapterImports.set(fileName, constructors);
}
const adapterNames = fs.readdirSync(ADAPTER_DIR);
for (const helper of ADAPTER_HELPERS) {
  if (!adapterNames.includes(helper) || adapterImports.get(helper)?.length) fail(`unused adapter helper: ${helper}`);
}
const adapterFiles = adapterNames
  .filter(fileName => fileName.endsWith('.js'))
  .filter(fileName => fileName !== 'index.js' && !ADAPTER_HELPERS.has(fileName))
  .sort();
for (const fileName of adapterFiles) {
  const constructors = adapterImports.get(fileName) || [];
  const registered = constructors.some(name => new RegExp(`\\bnew\\s+${name}\\s*\\(`).test(adapterIndex));
  if (!registered) fail(`unregistered adapter: claudeville/adapters/${fileName}`);
}

const serverSource = read('claudeville/server.js');
if (!/const\s+PORT\s*=\s*4000\s*;/.test(serverSource)) {
  fail('server bind contract: claudeville/server.js must define PORT as 4000');
}
if (!/const\s+LOOPBACK_HOST\s*=\s*['"]127\.0\.0\.1['"]\s*;/.test(serverSource)) {
  fail('server bind contract: claudeville/server.js must define LOOPBACK_HOST as 127.0.0.1');
}
if (!/\.listen\(\s*PORT\s*,\s*LOOPBACK_HOST\s*,/.test(serverSource)) {
  fail('server bind contract: claudeville/server.js must listen on PORT and LOOPBACK_HOST');
}

const unusedFixed = new Map([...FIXED_POSITION_ALLOWLIST].map(([file, selectors]) => [file, new Set(selectors)]));
const cssStrings = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
for (const fileName of fs.readdirSync(CSS_DIR).filter(name => name.endsWith('.css')).sort()) {
  const css = fs.readFileSync(path.join(CSS_DIR, fileName), 'utf8').replace(
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, match => match.startsWith('/*') ? '' : match,
  );
  const rules = collectStyleRules(css);
  for (const { selector, body } of rules) {
    if (!/(?:^|[;}])\s*position\s*:\s*fixed\b/i.test(body)) continue;
    if (!FIXED_POSITION_ALLOWLIST.get(fileName)?.has(selector)) {
      fail(`position: fixed is not allowlisted: claudeville/css/${fileName} selector ${selector}`);
    }
    unusedFixed.get(fileName)?.delete(selector);
  }
  const requiredScope = PROFILE_CSS_SCOPES.get(fileName);
  if (!requiredScope && /@media\b[^{};]*(?:\(\s*max-(?:device-)?width\s*:|(?<![-\w])(?:device-)?width\s*<|>=?\s*(?:device-)?width(?![-\w]))/i
      .test(css.replace(cssStrings, ''))) {
    fail(`desktop CSS width upper-bound media query: claudeville/css/${fileName}`);
  }
  if (requiredScope) {
    for (const { selector } of rules) {
      if (!isScopedToProfile(selector, requiredScope)) {
        fail(`profile CSS scope violation: claudeville/css/${fileName} selector "${selector}" must be scoped under ${requiredScope}`);
      }
    }
  }
}

for (const [file, selectors] of unusedFixed) {
  for (const selector of selectors) fail(`unused position: fixed allowance: ${file} ${selector}`);
}

if (read('CLAUDE.md').trim() !== '@AGENTS.md') {
  fail('root parity mismatch: CLAUDE.md must contain only @AGENTS.md');
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`architecture check failed: ${failure}`);
  process.exitCode = 1;
} else {
  console.log('architecture check passed');
}

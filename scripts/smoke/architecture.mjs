#!/usr/bin/env node

// Adapter helper allowlist (derived from adapters/index.js and adapters/):
// dialogue.js, gitEvents.js, hobotnicaPush.js, hooks.js, sessionPresentation.js, shared.js, t3code.js, toolResults.js, turnState.js.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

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

function collectStyleRuleSelectors(css, out = []) {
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
        collectStyleRuleSelectors(body, out);
      }
      continue;
    }
    for (const selector of splitSelectorList(prelude)) out.push(selector);
  }
  return out;
}

function isScopedToProfile(selector, prefix) {
  if (selector === prefix) return true;
  if (!selector.startsWith(prefix)) return false;
  const next = selector[prefix.length];
  return next === ' ' || next === ':' || next === '.' || next === '[' || next === '>' || next === '+' || next === '~';
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'do', 'else', 'yield', 'await', 'of', 'export', 'default',
]);
const EXPR_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'of', 'case', 'default',
]);
const EXPR_PRECEDING_PUNCTS = new Set([
  '=', '(', '[', ',', '?', '!', '&', '|', '^', '+', '-', '*', '/', '/=', '%', '<', '>', '~', '${',
]);
const CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function readJsEscape(source, i) {
  if (i + 1 >= source.length) return { text: '', next: source.length };
  const esc = source[i + 1];
  if (esc === '\n') return { text: '', next: i + 2 };
  if (esc === '\r') return { text: '', next: source[i + 2] === '\n' ? i + 3 : i + 2 };
  if (esc === 'x' && /^[0-9a-fA-F]{2}/.test(source.slice(i + 2, i + 4))) {
    return { text: String.fromCharCode(parseInt(source.slice(i + 2, i + 4), 16)), next: i + 4 };
  }
  if (esc === 'u' && source[i + 2] === '{') {
    const close = source.indexOf('}', i + 3);
    const hex = close > i + 3 ? source.slice(i + 3, close) : '';
    if (/^[0-9a-fA-F]+$/.test(hex)) {
      return { text: String.fromCodePoint(parseInt(hex, 16)), next: close + 1 };
    }
  }
  if (esc === 'u' && /^[0-9a-fA-F]{4}/.test(source.slice(i + 2, i + 6))) {
    return { text: String.fromCharCode(parseInt(source.slice(i + 2, i + 6), 16)), next: i + 6 };
  }
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
  return { text: esc in simple ? simple[esc] : esc, next: i + 2 };
}

function collectDynamicImportSpecifiers(source) {
  const specifiers = [];
  const parenStack = [];
  const braceIsBlockStack = [];
  const templateBraceStack = [];
  let braceDepth = 0;
  let ternaryDepth = 0;
  let prev = null;
  let lastCloseWasCondition = false;
  let lastCloseWasBlock = true;
  let pendingExprCallable = false;
  let pendingExprCallableParens = false;
  let stage = 0;
  let pendingSpecifier = '';
  let i = 0;

  const isExpressionPosition = () => {
    if (!prev) return false;
    if (prev.type === 'ident') return EXPR_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ':') {
        return ternaryDepth > 0 || (braceIsBlockStack.length > 0 && !braceIsBlockStack.at(-1));
      }
      return EXPR_PRECEDING_PUNCTS.has(prev.value);
    }
    return false;
  };

  const advanceImportMatcher = token => {
    if (stage === 1) {
      if (token.type === 'punct' && token.value === '(') {
        stage = 2;
        return;
      }
      stage = 0;
    } else if (stage === 2) {
      if (token.type === 'string') {
        pendingSpecifier = token.value;
        stage = 3;
        return;
      }
      stage = 0;
    } else if (stage === 3) {
      if (token.type === 'punct' && (token.value === ')' || token.value === ',')) {
        if (/^(?:\.\.?\/|\/)/.test(pendingSpecifier)) specifiers.push(pendingSpecifier);
        stage = 0;
        return;
      }
      stage = 0;
    }
    if (token.type === 'ident' && token.value === 'import') stage = 1;
  };

  const emit = token => {
    advanceImportMatcher(token);
    prev = token;
  };

  const scanTemplate = isHead => {
    let value = '';
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        const escaped = readJsEscape(source, i);
        value += escaped.text;
        i = escaped.next;
        continue;
      }
      if (ch === '`') {
        i++;
        emit(isHead ? { type: 'string', value } : { type: 'template_tail', value: '' });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceDepth++;
        braceIsBlockStack.push(true);
        templateBraceStack.push(braceDepth);
        emit({ type: 'punct', value: '${' });
        return;
      }
      value += ch;
      i++;
    }
    emit({ type: 'template_tail', value: '' });
  };

  const canStartRegex = () => {
    if (!prev) return true;
    if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ')') return lastCloseWasCondition;
      if (prev.value === '}') return lastCloseWasBlock;
      return prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
    }
    return false;
  };

  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < source.length) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let value = '';
      while (i < source.length && source[i] !== quote && source[i] !== '\n' && source[i] !== '\r') {
        if (source[i] === '\\') {
          const escaped = readJsEscape(source, i);
          value += escaped.text;
          i = escaped.next;
        } else {
          value += source[i++];
        }
      }
      if (source[i] === quote) i++;
      emit({ type: 'string', value });
      continue;
    }
    if (ch === '`') {
      i++;
      scanTemplate(true);
      continue;
    }
    if (ch === '/') {
      if (canStartRegex()) {
        const start = i;
        i++;
        let inClass = false;
        let closed = false;
        while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
          const cur = source[i];
          if (cur === '\\') {
            if (i + 1 < source.length && source[i + 1] !== '\n' && source[i + 1] !== '\r') i += 2;
            else break;
          } else if (cur === '[') {
            inClass = true;
            i++;
          } else if (cur === ']' && inClass) {
            inClass = false;
            i++;
          } else if (cur === '/' && !inClass) {
            i++;
            while (i < source.length && /[A-Za-z]/.test(source[i])) i++;
            closed = true;
            break;
          } else {
            i++;
          }
        }
        if (closed) {
          emit({ type: 'regex', value: '' });
          continue;
        }
        i = start;
      }
      if (source[i + 1] === '=') {
        i += 2;
        emit({ type: 'punct', value: '/=' });
      } else {
        i++;
        emit({ type: 'punct', value: '/' });
      }
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
      i++;
      while (i < source.length && /[0-9A-Za-z_.]/.test(source[i])) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) i += 2;
        else i++;
      }
      emit({ type: 'number', value: '' });
      continue;
    }
    if (/[A-Za-z_$\u0080-\uffff]/.test(ch)) {
      const start = i;
      i++;
      while (i < source.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(source[i])) i++;
      const word = source.slice(start, i);
      const isProp = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      if (!isProp && (word === 'function' || word === 'class')) {
        pendingExprCallable = isExpressionPosition();
        pendingExprCallableParens = word === 'function';
      }
      emit({ type: isProp ? 'prop' : 'ident', value: word });
      continue;
    }
    if (ch === '(') {
      const isCondition = prev?.type === 'ident' && CONDITION_KEYWORDS.has(prev.value);
      const isExprFuncParam = pendingExprCallable && pendingExprCallableParens;
      if (isExprFuncParam) pendingExprCallableParens = false;
      parenStack.push({ isCondition, isExprFuncParam });
      i++;
      emit({ type: 'punct', value: '(' });
      continue;
    }
    if (ch === ')') {
      const entry = parenStack.pop() ?? { isCondition: false, isExprFuncParam: false };
      lastCloseWasCondition = entry.isCondition;
      if (entry.isExprFuncParam) pendingExprCallable = true;
      i++;
      emit({ type: 'punct', value: ')' });
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      let isBlock = !isExpressionPosition();
      if (pendingExprCallable && (prev?.value === ')' || (prev?.type === 'ident' && !EXPR_PRECEDING_KEYWORDS.has(prev.value)))) {
        isBlock = false;
      }
      pendingExprCallable = false;
      pendingExprCallableParens = false;
      braceIsBlockStack.push(isBlock);
      i++;
      emit({ type: 'punct', value: '{' });
      continue;
    }
    if (ch === '}') {
      i++;
      const wasBlock = braceIsBlockStack.pop() ?? true;
      if (templateBraceStack.length && templateBraceStack.at(-1) === braceDepth) {
        templateBraceStack.pop();
        braceDepth--;
        scanTemplate(false);
      } else {
        if (braceDepth > 0) braceDepth--;
        lastCloseWasBlock = wasBlock;
        emit({ type: 'punct', value: '}' });
      }
      continue;
    }
    const pair = source.slice(i, i + 2);
    if (pair === '++' || pair === '--' || pair === '=>' || (pair === '?.' && !/[0-9]/.test(source[i + 2] || ''))) {
      i += 2;
      emit({ type: 'punct', value: pair });
      continue;
    }
    if (ch === '?') {
      ternaryDepth++;
    } else if (ch === ':' && ternaryDepth > 0 && (!braceIsBlockStack.length || braceIsBlockStack.at(-1))) {
      ternaryDepth--;
    }
    if (ch === ';' || ch === ',') {
      pendingExprCallable = false;
      pendingExprCallableParens = false;
    }
    i++;
    emit({ type: 'punct', value: ch });
  }
  return specifiers;
}

function checkLayerImports(baseline, fail) {
  const srcDirectoryUrl = pathToFileURL(SRC_DIR + path.sep);
  const observed = new Set();
  for (const file of fs.readdirSync(SRC_DIR, { recursive: true }).filter(file => /\.m?js$/.test(file)).sort()) {
    const sourcePath = file.split(path.sep).join('/');
    const baseUrl = new URL(pathToFileURL(path.join(SRC_DIR, file)).href.slice(srcDirectoryUrl.href.length), SOURCE_ROOT);
    const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    const module = new vm.SourceTextModule(source, { identifier: sourcePath });
    const [layer] = sourcePath.split('/');
    const specifiers = new Set(module.dependencySpecifiers);
    for (const dynamicSpecifier of collectDynamicImportSpecifiers(source)) {
      specifiers.add(dynamicSpecifier);
    }
    for (const specifier of specifiers) {
      if (!/^(?:\.\.?\/|\/)/.test(specifier)) continue;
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

function checkMarkdownLinks(tracked, read, fail) {
  const trackedPaths = new Set(tracked);
  // shortcut: one level of inline link nesting, use a Markdown parser if deeper nesting needs checking.
  const link = /(?<!\\)(?=\[(?:[^\[\]\\]|\\.|\[[^\[\]]*\])*\]\(\s*(?:<([^<>\n]*)>|((?:\\.|[^\\\s()]|\([^()\s]*\))+))\s*(?:(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))\s*)?\))/g;
  const reference = /^(?: {0,3}>[ \t]?)*[ \t]*\[(?:[^\[\]\\\n]|\\.)+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<([^<>\n]*)>|((?:\\.|[^\s\\<>])+))/gm;
  for (const file of tracked.filter(file => file.endsWith('.md'))) {
    const markdown = withoutHiddenMarkdown(read(file)).replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
    for (const [, angled, bare] of [...markdown.matchAll(link), ...markdown.matchAll(reference)]) {
      const href = angled ?? bare;
      if (!href || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) continue;
      const pathname = href.split(/[?#]/, 1)[0].replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1');
      let destination;
      try {
        destination = decodeURIComponent(pathname);
      } catch {
        fail(`invalid Markdown link: ${file} -> ${href}`);
        continue;
      }
      const target = path.posix.normalize(destination.startsWith('/')
        ? destination.slice(1)
        : path.posix.join(path.posix.dirname(file), destination)).replace(/\/$/, '');
      if (target === 'agents' || target.startsWith('agents/')) {
        fail(`Markdown link into agents/: ${file} -> ${href}`);
      } else if (target !== '.' && !trackedPaths.has(target) && !tracked.some(file => file.startsWith(`${target}/`))) {
        fail(`untracked Markdown link target: ${file} -> ${href}`);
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
if (packageJson.dependencies && Object.keys(packageJson.dependencies).length > 0) {
  fail(`package.json has runtime dependencies: ${Object.keys(packageJson.dependencies).sort().join(', ')}`);
}

const adapterIndex = read('claudeville/adapters/index.js');
const adapterImports = new Map();
const requirePattern = /const\s*\{([^}]+)\}\s*=\s*require\(['"]\.\/([^'"]+)['"]\)/g;
for (const match of adapterIndex.matchAll(requirePattern)) {
  const fileName = match[2].endsWith('.js') ? match[2] : `${match[2]}.js`;
  const constructors = match[1].split(',').map(value => value.trim().split(/\s+as\s+/)[0]);
  adapterImports.set(fileName, constructors.filter(name => name.endsWith('Adapter')));
}
const adapterFiles = fs.readdirSync(ADAPTER_DIR)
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

for (const fileName of fs.readdirSync(CSS_DIR).filter(name => name.endsWith('.css')).sort()) {
  const css = fs.readFileSync(path.join(CSS_DIR, fileName), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const allowedSelectors = FIXED_POSITION_ALLOWLIST.get(fileName) || new Set();
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/position\s*:\s*fixed\b/i.test(block[2])) continue;
    const selectors = block[1].split(',').map(selector => selector.trim().replace(/\s+/g, ' '));
    for (const selector of selectors) {
      if (!allowedSelectors.has(selector)) fail(`position: fixed is not allowlisted: claudeville/css/${fileName} selector ${selector}`);
    }
  }
  const requiredScope = PROFILE_CSS_SCOPES.get(fileName);
  if (!requiredScope && /@media\b[^{};]*(?:\(\s*max-(?:device-)?width\s*:|(?<![-\w])(?:device-)?width\s*<|>=?\s*(?:device-)?width(?![-\w]))/i
      .test(css.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ''))) {
    fail(`desktop CSS width upper-bound media query: claudeville/css/${fileName}`);
  }
  if (requiredScope) {
    for (const selector of collectStyleRuleSelectors(css)) {
      if (!isScopedToProfile(selector, requiredScope)) {
        fail(`profile CSS scope violation: claudeville/css/${fileName} selector "${selector}" must be scoped under ${requiredScope}`);
      }
    }
  }
}

const claudeTail = read('CLAUDE.md').split(/\r?\n/).slice(2).join('\n');
const agentsTail = read('AGENTS.md').split(/\r?\n/).slice(2).join('\n');
if (claudeTail !== agentsTail) fail('root parity mismatch: CLAUDE.md and AGENTS.md differ after line 2');

if (failures.length > 0) {
  for (const failure of failures) console.error(`architecture check failed: ${failure}`);
  process.exitCode = 1;
} else {
  console.log('architecture check passed');
}

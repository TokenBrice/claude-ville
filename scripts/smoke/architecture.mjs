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

function checkLayerImports(baseline, fail) {
  const srcDirectoryUrl = pathToFileURL(SRC_DIR + path.sep);
  const observed = new Set();
  const comment = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/.source;
  const trivia = String.raw`(?:\s|${comment})*`;
  // shortcut: scan quoted literal calls and skip template literals whole, use a JS parser if imports in interpolations need checking.
  const dynamicImportOrText = new RegExp(
    String.raw`${comment}|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|\x60(?:\\[\s\S]|[^\x60\\])*\x60`
    + String.raw`|(?<![\w$.])import${trivia}\(${trivia}(['"])((?:\.\.?\/|\/)[^'"\\\r\n]+)\1${trivia}(?=[),])`,
    'g',
  );
  for (const file of fs.readdirSync(SRC_DIR, { recursive: true }).filter(file => /\.m?js$/.test(file)).sort()) {
    const sourcePath = file.split(path.sep).join('/');
    const baseUrl = new URL(pathToFileURL(path.join(SRC_DIR, file)).href.slice(srcDirectoryUrl.href.length), SOURCE_ROOT);
    const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    const module = new vm.SourceTextModule(source, { identifier: sourcePath });
    const [layer] = sourcePath.split('/');
    const specifiers = new Set(module.dependencySpecifiers);
    for (const [, , dynamicSpecifier] of source.matchAll(dynamicImportOrText)) {
      if (dynamicSpecifier) specifiers.add(dynamicSpecifier);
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

function withoutHiddenMarkdown(markdown) {
  const visible = [];
  let fence = null;
  let inComment = false;
  const codeOrComment = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--[\s\S]*?(?:-->|$)/g;
  for (const line of markdown.split(/\r?\n/)) {
    const quote = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? '';
    const depth = quote.split('>').length - 1;
    if (fence && depth < fence.depth) fence = null;
    const content = line.slice(quote.length);
    const marker = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (depth === fence.depth && marker?.[1].startsWith(fence.marker) && !marker[2].trim()) fence = null;
      visible.push('');
    } else if (!inComment && marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = { marker: marker[1], depth };
      visible.push('');
    } else if (!inComment && /^(?: {4}| {0,3}\t)/.test(content)) {
      visible.push('');
    } else {
      const uncommented = (inComment ? `<!--${line}` : line).replace(codeOrComment, (match, ticks) => {
        if (ticks) return match;
        inComment = !match.endsWith('-->');
        return ' ';
      });
      visible.push(uncommented);
    }
  }
  return visible.join('\n');
}

function checkMarkdownLinks(tracked, read, fail) {
  const trackedPaths = new Set(tracked);
  // shortcut: one level of inline link nesting, use a Markdown parser if deeper nesting needs checking.
  const link = /(?<!\\)(?=\[(?:[^\[\]\\]|\\.|\[[^\[\]]*\])*\]\(\s*(?:<([^<>\n]*)>|((?:\\.|[^\\\s()]|\([^()\s]*\))+))\s*(?:(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))\s*)?\))/g;
  const reference = /^(?: {0,3}>[ \t]?)* {0,3}\[(?:[^\[\]\\\n]|\\.)+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<([^<>\n]*)>|((?:\\.|[^\s\\<>])+))/gm;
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
  if (!requiredScope && /@media\b[^{};]*(?:\(\s*max-(?:device-)?width\s*:|(?<![-\w])width\s*<|>=?\s*width(?=\s*[)>]))/i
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

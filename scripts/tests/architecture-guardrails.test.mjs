import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './support/tmp.mjs';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';

test('literal eventBus names are registered in EVENTS', () => {
  const root = fileURLToPath(new URL('../../claudeville/src/', import.meta.url));
  const names = new Set(Object.values(EVENTS));
  const calls = /\beventBus\s*(?:\?\.|\.)\s*(?:on|off|emit|once)\s*(?:\?\.\s*)?\(\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1\s*[,)]/g;
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [, quote, name] of source.matchAll(calls)) {
      if (quote === '`' && name.includes('${')) continue;
      assert.ok(names.has(name), `${file}: unregistered event "${name}"`);
    }
  }
});

function fixture(t) {
  const root = makeTempDir('claudeville-architecture-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, source) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  };
  const module = (file, source) => write(`claudeville/src/${file}.js`, source);
  for (const file of ['architecture.mjs', 'support/js-tokens.mjs']) {
    write(`scripts/smoke/${file}`, fs.readFileSync(new URL(`../smoke/${file}`, import.meta.url)));
  }
  const baseline = (...edges) => write('scripts/smoke/architecture-baseline.json', JSON.stringify({
    sharedToCharacterMode: edges,
  }));
  baseline();
  write('package.json', '{}');
  write('AGENTS.md', '# AGENTS\n\n');
  write('CLAUDE.md', '@AGENTS.md\n');
  write('claudeville/adapters/index.js', '');
  write('claudeville/css/dashboard.css', '');
  for (const helper of ['dialogue', 'gitEvents', 'hobotnicaPush', 'hooks', 'sessionPresentation', 'shared', 't3code', 'toolResults', 'turnState']) {
    write(`claudeville/adapters/${helper}.js`, '');
  }
  write('claudeville/css/character.css', '.first-run-hint, .world-grammar { position: fixed }');
  write('claudeville/css/layout.css', '.toast-container { position: fixed }');
  write('claudeville/css/modal.css', '.modal-overlay { position: fixed }');
  write('claudeville/css/strip.css', ':root[data-cv-profile="strip"] #stripRail { position: fixed }');
  write('claudeville/css/topbar.css', '.topbar__connection-panel, .topbar__spend-panel, .topbar__sound-panel { position: fixed }');
  for (const name of ['AtmosphereState', 'TerrainTileset', 'DebugOverlay', 'BuildingSprite', 'WorldFrameRenderer', 'OverlayDirtyTracker', 'GroundCueRecords']) {
    const file = `claudeville/src/presentation/character-mode/${name}.js`;
    write(file, fs.readFileSync(new URL('../../' + file, import.meta.url)));
  }
  write('claudeville/server.js', "const PORT = 4000; const LOOPBACK_HOST = '127.0.0.1'; server.listen(PORT, LOOPBACK_HOST, callback);");
  for (const layer of ['application', 'config', 'domain', 'infrastructure', 'presentation', 'presentation/character-mode', 'presentation/dashboard-mode', 'presentation/shared']) {
    module(`${layer}/current`, '');
  }
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const check = (...failures) => {
    const result = spawnSync(process.execPath, ['scripts/smoke/architecture.mjs'], { cwd: root, encoding: 'utf8' });
    assert.ifError(result.error);
    if (!failures.length) {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /architecture check passed/);
      return;
    }
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.stderr.trim().split('\n').sort(),
      failures.map(message => `architecture check failed: ${message}`).sort());
  };
  return { root, write, module, baseline, check, git };
}

test('layer checks cover static imports, re-exports and literal dynamic imports', t => {
  const { module, baseline, check } = fixture(t);
  baseline('presentation/shared/current.js -> presentation/character-mode/current.js');
  module('domain/current', `
    import { value } from '../config/current.js';
    // import '../presentation/current.js';
    // import('../presentation/current.js');
    /* import('../presentation/current.js'); */
    const example = "import('../presentation/current.js')";
    const template = \`import('../presentation/current.js')\`;
    const lazyConfig = () => import('../config/current.js');
  `);
  module('config/current', "export { other } from './other.js';");
  module('application/current', "import '../infrastructure/current.js';");
  module('infrastructure/WebSocketClient', "import '../application/VillageState.js';");
  module('infrastructure/ChronicleStore', "import '../application/TabWriteLease.js';");
  module('presentation/shared/current', "const lazy = () => import('../character-mode/./current.js');");
  check();

  module('domain/current', `
    import {
      value,
    } /* comment */ from '../application/current.js';
    import '../infrastructure/current.js';
    export * from '/src/presentation/reexport.js';
    const lazy = () => import /* comment */ ( /* comment */ "../presentation/current.js" /* comment */ );
    const data = () => import('../presentation/data.json', { with: { type: 'json' } });
  `);
  module('application/current', "export * as ui from '../presentation/current.js';");
  module('infrastructure/current', "import '../presentation/current.js';");
  module('config/current', `
    import '../application/current.js';
    import '../domain/current.js';
    import '../infrastructure/current.js';
    import '../presentation/current.js';
  `);
  module('presentation/shared/current', `
    export * from '../character-mode/current.js';
    export * from '../character-mode/new.js';
    import '../dashboard-mode/current.js';
  `);
  check(
    ...['application', 'infrastructure', 'presentation'].map(layer => `forbidden layer import: domain/current.js -> ${layer}/current.js`),
    'forbidden layer import: domain/current.js -> presentation/data.json',
    'forbidden layer import: domain/current.js -> presentation/reexport.js',
    ...['application', 'domain', 'infrastructure', 'presentation'].map(layer => `forbidden layer import: config/current.js -> ${layer}/current.js`),
    'forbidden layer import: application/current.js -> presentation/current.js',
    'forbidden layer import: infrastructure/current.js -> presentation/current.js',
    'forbidden layer import: presentation/shared/current.js -> presentation/dashboard-mode/current.js',
    'new shared-to-character-mode import: presentation/shared/current.js -> presentation/character-mode/new.js',
  );

  module('domain/current', `
    const apostrophe = /'/;
    const slashClass = /[/'"]\\//g;
    if (apostrophe) /'/;
    if (apostrophe) { Math.abs(1); } /'/;
    const half = { valueOf: () => 4 } / 2;
    const quotient = a / b + import('../presentation/current.js') / c;
    const interp = \`\${import('../presentation/reexport.js')}\`;
    const tmpl = import(\`\\x2e./presentation/data.json\`);
    const unicodeTmpl = import(\`\\u002e./presentation/unicode.js\`);
    const fnDiv = function() { return 4; } / 2;
    import('../presentation/after-fn-div.js');
    const safeProp = obj.import('../presentation/ignored.js');
    const safeOpt = obj?.import('../presentation/ignored2.js');
    const safeText = "import('../presentation/ignored3.js')";
    const safeRegex = /import\\('\\.\\.\\/presentation\\/ignored4\\.js'\\)/;
  `);
  module('config/current', '');
  module('application/current', '');
  module('infrastructure/current', '');
  module('presentation/shared/current', "import '../character-mode/current.js';");
  check(
    'forbidden layer import: domain/current.js -> presentation/current.js',
    'forbidden layer import: domain/current.js -> presentation/reexport.js',
    'forbidden layer import: domain/current.js -> presentation/data.json',
    'forbidden layer import: domain/current.js -> presentation/unicode.js',
    'forbidden layer import: domain/current.js -> presentation/after-fn-div.js',
  );
});

test('the shared dependency baseline rejects an edge after its import is removed', t => {
  const { module, baseline, check } = fixture(t);
  const edge = 'presentation/shared/current.js -> presentation/character-mode/current.js';
  baseline(edge);
  module('presentation/shared/current', "import '../character-mode/current.js';");
  check();

  module('presentation/shared/current', "// import('../character-mode/current.js');");
  check(`stale shared-to-character-mode baseline entry: ${edge}`);
});

test('Markdown links use the Git index and skip code and external destinations', t => {
  const { write, check, git } = fixture(t);
  write('scripts/agents/check-artifacts.mjs', '');
  write('docs/file (one).md', '# One');
  const guide = [
    '# Anchor',
    '[Check](../scripts/agents/check-artifacts.mjs)',
    '[Angled](<file (one).md#one> "One")',
    '[Encoded](file%20%28one%29.md)',
    '[Directory](../scripts/agents/)',
    '[Source](#anchor) · [Site](https://example.com/) · [Docs](http://localhost/) · [Mail](mailto:a@example.com) · [Local](file:///agents/)',
    'Scratch lives in agents/ and /agents/. `[Example](missing.md)`',
    '`<!--` [Check](../scripts/agents/check-artifacts.mjs)',
    '<!-- [Example](/agents/) -->',
    '<!--',
    '~~~',
    '[hidden]: missing.md',
    '[Example](missing.md)',
    '--> [Check](../scripts/agents/check-artifacts.mjs)',
    '',
    '    [Example](/agents/)',
    '    [code]: missing.md',
    '\t[Example](missing.md)',
    '',
    '````markdown',
    '[Example](/agents/)',
    '```',
    '[Example](missing.md)',
    '<!--',
    '````',
    '~~~',
    '[Example](missing.md)',
    '~~~~',
    '> ~~~markdown',
    '> [Example](missing.md)',
    '> ~~~',
    '',
    '- Item',
    '# Heading',
    '',
    '    [Code after heading](/agents/code-after-heading.md)',
    '',
    '- Item',
    '---',
    '',
    '    [Code after hr](/agents/code-after-hr.md)',
    '',
    '-     [Indented on marker line](/agents/list-5sp.md)',
    '',
    '- ```',
    '  [Code in list fence](/agents/code-in-list.md)',
    '  ```',
    '',
    '- ```',
    '  [Code in dedented list fence](/agents/code-in-list2.md)',
    '```',
    '[Still inside reopened top fence](/agents/still-code.md)',
    '```',
    '',
    '[Check][script]',
    '[script]: ../scripts/agents/check-artifacts.mjs',
    '[one]: <file (one).md> "One"',
  ].join('\n');
  write('docs/guide.md', guide);
  git('add', '--', 'docs', 'scripts/agents');
  write('docs/untracked.md', '[Bad link](missing.md)');
  check();

  write('docs/guide.md', `${guide}\n[Relative](../agents/draft.md)\n[Root](/agents/)\n[Local](untracked.md)\n[Missing](missing.md)

[Read the draft][draft]
[draft]: ../agents/notes.md
[broken]: <reference missing.md>

- Outer item
    - [Nested list draft](/agents/nested-list.md)

A paragraph line
    [Indented continuation draft](/agents/indented-para.md)

- \`\`\`
  [Code in list](/agents/hidden-list-fence.md)
  \`\`\`
[After list fence](/agents/after-list-fence.md)
`);
  check(
    'Markdown link into agents/: docs/guide.md -> ../agents/notes.md',
    'Markdown link into agents/: docs/guide.md -> /agents/',
    'Markdown link into agents/: docs/guide.md -> ../agents/draft.md',
    'Markdown link into agents/: docs/guide.md -> /agents/nested-list.md',
    'Markdown link into agents/: docs/guide.md -> /agents/indented-para.md',
    'Markdown link into agents/: docs/guide.md -> /agents/after-list-fence.md',
    'untracked Markdown link target: docs/guide.md -> untracked.md',
    'untracked Markdown link target: docs/guide.md -> missing.md',
    'untracked Markdown link target: docs/guide.md -> reference missing.md',
  );
});

test('desktop CSS rejects width upper bounds and preserves profile and wide-screen rules', t => {
  const { write, check } = fixture(t);
  for (const profile of ['mobile', 'strip']) {
    write(`claudeville/css/${profile}.css`, `@media (width <= 500px) { :root[data-cv-profile="${profile}"] .main {} }`
      + (profile === 'strip' ? ':root[data-cv-profile="strip"] #stripRail { position: fixed }' : ''));
  }
  const dashboard = `
    /* @media (max-width: 800px) {} */
    .label::after { content: "@media (max-width: 800px)"; }
    @media (prefers-reduced-motion: reduce) { .main {} }
    @media (min-width: 2400px) { .main {} }
    @media (width >= 2400px), (2400px < width) { .main {} }
  `;
  write('claudeville/css/dashboard.css', dashboard);
  check();
  for (const feature of [
    'max-width: 1200px', 'max-device-width: 1200px',
    'width <= 1200px', 'width < 1200px', '1200px >= width', '1200px > width',
    '400px < width < 1200px', '1200px > width >= 400px',
    'device-width <= 900px', 'device-width < 900px', '900px >= device-width', '900px > device-width',
    '400px < device-width < 900px', '900px > device-width >= 400px',
  ]) {
    write('claudeville/css/dashboard.css', `${dashboard}\n@media screen and\n  (${feature}) { .main {} }`);
    check('desktop CSS width upper-bound media query: claudeville/css/dashboard.css');
  }
});

test('Rule 1 checks Canvas calls, including expressions, but skips literal text and comments', t => {
  const source = [
    '// ctx.arc(0, 0, 2)',
    '/* ctx.ellipse() */ const label = "ctx.createRadialGradient()";',
    'const pattern = /ctx.arc\\(/; const text = `ctx.arc()`;',
    'ctx.arcTo(1,2,3,4,5);',
    'ctx /* stroke */ .arc (0,0,2);',
    'sky?.ellipse?.(1, 2);',
    'const colour = `gradient: ${paint.createRadialGradient(1)}`;',
    'canvas["arc"]();',
  ].join('\n');
  const { module, check } = fixture(t);
  const world = 'presentation/character-mode/';
  module(world + 'sky/Sky', source);
  const call = 'ctx.arc(x, y, radius, 0, Math.PI * 2);';
  module(world + 'DebugOverlay', call + call
    + 'ctx.arc(point.x, point.y - 4, 6, 0, Math.PI * 2);ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);'
    + 'ctx.ellipse(contact.x, contact.y, contact.width / 2, contact.depth / 2, 0, 0, Math.PI * 2);');
  check(
    ...['5 arc', '6 ellipse', '7 createRadialGradient', '8 arc'].map(entry => {
      const [line, method] = entry.split(' ');
      return `${world}sky/Sky.js:${line} Medium Contract Rule 1 forbids ${method}()`;
    }),
    `${world}DebugOverlay.js:1 Medium Contract Rule 1 forbids arc()`,
  );
});

test('Rule 1 catches indirect primitive references and escaped member names', t => {
  const { module, check } = fixture(t);
  const world = 'presentation/character-mode/';
  const cases = [
    ['ctx.createLinearGradient(0, 0, 1, 1);', 'createLinearGradient'],
    [String.raw`ctx['\u0061rc']();`, 'arc'],
    ['(ctx.arc)();', 'arc'],
    ['ctx.ellipse.call(ctx);', 'ellipse'],
    ['ctx["arc"].apply(ctx, args);', 'arc'],
    ['const paint = ctx.createRadialGradient.bind(ctx);', 'createRadialGradient'],
    ['const f = ctx.arc;', 'arc'],
    ['const { arc } = ctx; arc();', 'arc'],
    ['const { other, ellipse: draw } = canvas; draw();', 'ellipse'],
    ['const { arc, a: { b } } = ctx; arc();', 'arc'],
    ['const { a: { arc } } = ctx; arc();', 'arc'],
    ['function f({ arc }) { return arc; }', 'arc'],
    ['const f = (x, { ellipse: draw }) => draw();', 'ellipse'],
    ['const { ["arc"]: draw } = ctx; draw();', 'arc'],
  ];
  module(world + 'Literals', [
    'const labels = ["arc"];',
    'const obj = { arc: 1, ellipse: 2 };',
    'const fn = (x = { arc: 1 }) => x;',
    'const { x = { arc: 1 } } = obj;',
    'if (fn({ arc: 1 })) { fn(); }',
  ].join('\n'));
  check(...cases.map(([source, method], i) => {
    // Separate modules keep the escaped spelling isolated from literal matches.
    module(world + 'Indirect' + i, source);
    return `${world}Indirect${i}.js:1 Medium Contract Rule 1 forbids ${method}()`;
  }));
});

test('CLAUDE.md must be an exact @AGENTS.md pointer', t => {
  const { write, check } = fixture(t);
  check();
  write('CLAUDE.md', '# CLAUDE\n\nDrifted copy\n');
  check('root parity mismatch: CLAUDE.md must contain only @AGENTS.md');
});

test('runtime dependencies and bare imports fail across the client and server', t => {
  const { write, module, check } = fixture(t);
  write('package.json', JSON.stringify({ optionalDependencies: { optional: '*' }, peerDependencies: { peer: '*' } }));
  module('domain/current', "import 'client-lib'; import('lazy-lib'); import 'node:path';");
  write('claudeville/services/helper.cjs', "require('fs'); require /* comment */ ('server-lib');");
  write('claudeville/services/cjs-note.js', "// import something\nconst msg = 'export value';\nrequire('cjs-bare-lib');");
  write('claudeville/services/cjs-clean.js', "// import something\nconst msg = 'export value';\nmodule.exports = require('node:fs');");
  write('claudeville/extra.mjs', "export * from '@scope/more';");
  check(
    'package.json has runtime optionalDependencies: optional',
    'package.json has runtime peerDependencies: peer',
    'bare runtime import: claudeville/src/domain/current.js -> client-lib',
    'bare runtime import: claudeville/src/domain/current.js -> lazy-lib',
    'bare runtime import: claudeville/services/helper.cjs -> server-lib',
    'bare runtime import: claudeville/services/cjs-note.js -> cjs-bare-lib',
    'bare runtime import: claudeville/extra.mjs -> @scope/more',
  );
});

test('adapter registration resolves the local CommonJS constructor alias', t => {
  const { write, check } = fixture(t);
  write('claudeville/adapters/new.js', '');
  const declaration = "const { NewAdapter: Local } = require('./new');";
  write('claudeville/adapters/index.js', declaration + 'new Local();');
  check();
  write('claudeville/adapters/index.js', declaration + 'new NewAdapter();');
  check('unregistered adapter: claudeville/adapters/new.js');
});

test('unused Canvas, fixed position and adapter allowances fail', t => {
  const { root, module, write, check } = fixture(t);
  module('presentation/character-mode/DebugOverlay', '');
  fs.unlinkSync(path.join(root, 'claudeville/adapters/shared.js'));
  write('claudeville/css/layout.css', '.toast-container { content: "position: fixed" }');
  check(
    'presentation/character-mode/DebugOverlay.js unused Rule 1 exception: ctx.arc(x, y, radius, 0, Math.PI * 2);',
    'presentation/character-mode/DebugOverlay.js unused Rule 1 exception: ctx.arc(point.x, point.y - 4, 6, 0, Math.PI * 2);',
    'presentation/character-mode/DebugOverlay.js unused Rule 1 exception: ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);',
    'presentation/character-mode/DebugOverlay.js unused Rule 1 exception: ctx.ellipse(contact.x, contact.y, contact.width / 2, contact.depth / 2, 0, 0, Math.PI * 2);',
    'unused adapter helper: shared.js',
    'unused position: fixed allowance: layout.css .toast-container',
  );
});

test('fixed overlays respect grouping, strings and nested conditional blocks', t => {
  const { write, check } = fixture(t);
  write('claudeville/css/dashboard.css', `
    .hint { content: "position: fixed" }
    @media screen { @supports (display: grid) {
      :is(.one, .two), [title="a,b"] { content: "}"; position:fixed }
    } }
  `);
  check(...[':is(.one, .two)', '[title="a,b"]'].map(selector =>
    `position: fixed is not allowlisted: claudeville/css/dashboard.css selector ${selector}`));
});

test('Markdown fragments resolve visible local and remote headings, including duplicates', t => {
  const { write, git, check } = fixture(t);
  write('page.md', '# Café: `x.y`!\n## Café: xy\n~~~\n# Hidden\n~~~\n');
  write('guide.md', '## Local\n[one](page.md#caf%C3%A9-xy) [two](page.md#café-xy-1) [here](#local)');
  git('add', 'guide.md', 'page.md');
  check();
  write('guide.md', '[bad](page.md#hidden)\n[here](#missing)\n[ref]: page.md#café-xy-2');
  check(...['page.md#hidden', '#missing', 'page.md#café-xy-2'].map(href =>
    `missing Markdown fragment: guide.md -> ${href}`));
});

test('theme tokens detect palette drift, aliases, duplicate declarations, alpha, grid and JS writes', t => {
  const { root, write } = fixture(t);
  const read = file => fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
  const script = 'scripts/smoke/theme-tokens.mjs';
  const reset = 'claudeville/css/reset.css';
  for (const file of [script, 'claudeville/css/frame-kit.css', 'claudeville/css/topbar.css', 'claudeville/src/config/theme.js']) {
    write(file, read(file));
  }
  const css = read(reset).replace(/(--cv-status-errored:[^;]+);/, '$1 } :root {');
  write(reset, css);
  const js = 'claudeville/src/config/check.js';
  write(js, `// style.setProperty('--cv-status-idle', 'red')
    const note = "idle: '#abc'";`);
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  const good = run();
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.equal(good.stdout.trim().split('\n').length, 1);
  assert.match(run('--verbose').stdout, /PASS reset.css/);
  write(reset, css.replace('--cv-status-errored: #e06c5b', '--cv-status-errored: #ffffff')
    .replace(/--ink-3:[^;]+;/, '--ink-3: rgba(255,255,255,10%); --ink-3: #fff;'));
  write('claudeville/css/other.css', '.panel { --cv-status-idle: var(--gold); --fs-body: 13px; --lh-body: 1.25 }');
  write(js, `const colors = { 'idle': /* split */ '#abc' };
    style.setProperty(
      '--cv-status-idle', 'red');`);
  const bad = run();
  assert.equal(bad.status, 1);
  for (const reason of ['duplicate declaration of --ink-3', 'STATUS_VISUALS.errored.color', '4.5:1',
    '--cv-status-idle', '--fs-body: 13px', '--lh-body: 1.25', 'private status hex table', 're-stamp']) {
    assert.ok(bad.stdout.includes(reason), bad.stdout);
  }
});

test('new single-statement .call(this) delegate shims fail in guarded World monoliths', t => {
  const { module, check } = fixture(t);
  module('presentation/character-mode/IsometricRenderer', [
    'function topLevel(x) { return fn.call(this, x); }',
    'export class IsometricRenderer {',
    '  guarded(x) { if (!x) { return delegate.guarded.call(this, x); } return null; }',
    '  partial(...args) { return delegate.partial.call(this, IsometricRenderer, ...args); }',
    '  reordered(a, b) { return delegate.reordered.call(this, b, a); }',
    '  transformed(x) { return delegate.transformed.call(this, x(123)); }',
    '  nestedFn(x) { function inner(y) { return fn.call(this, y); } return inner(x); }',
    '  nestedArrow(x) { const f = (y) => { return fn.call(this, y); }; return f(x); }',
    '  defaultExtra(a = DEFAULT_VAL) { return fn.call(this, a, DEFAULT_VAL); }',
    '  destructured({ a = 1 } = {}) { return fn.call(this, a); }',
    '  nonRestApply(args) { return ns.fn.apply(this, args); }',
    '  static staticShim(x) { return ns.fn.call(this, x); }',
    '  get accessor() { return ns.getVal.call(this); }',
    '  set accessor(v) { ns.setVal.call(this, v); }',
    '  forwarded(...args) { return delegate.forwarded.call(this, ...args); }',
    '  bareCall(x) { return fn.call(this, x); }',
    '  bareOptCall(x) { return fn?.call(this, x); }',
    '  spreadArguments() { return ns.fn.call(this, ...arguments); }',
    '  chainedRest(...args) { return a.b.fn.call(this, ...args); }',
    '  applyRest(...args) { return ns.fn.apply(this, args); }',
    '  applyArguments(a, b) { return ns.fn.apply(this, arguments); }',
    '  optChainCall(x) { return ns.fn?.call(this, x); }',
    '  computedMemberCall(x) { return ns[\'fn\'].call(this, x); }',
    '  async awaitCall(x) { return await ns.fn.call(this, x); }',
    '  defaultPass(a = 1, b = make(2, 3)) { return ns.fn.call(this, a, b); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/AgentSprite', [
    'export class AgentSprite {',
    '  voidShim(a) { motion.voidShim.call(this, a); }',
    '  drawInject(ctx, zoom = 1, renderMode = \'full\') { return drawAtScreenPosition.call(this, ctx, zoom, renderMode, ACTIVE_PROFILE_REFS); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/HarborTraffic', [
    'export class HarborTraffic {',
    '  shipShim(x) { return harbor.shipShim.call(this, x); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/HarborEventIngest', [
    'export class HarborEventIngest {',
    '  ingestShim(x) { return ingest.ingestShim.call(this, x); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/HarborMotion', [
    'export class HarborMotion {',
    '  motionShim(x) { return motion.motionShim.call(this, x); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/HarborMomentsAndCards', [
    'export class HarborMomentsAndCards {',
    '  cardShim(x) { return cards.cardShim.call(this, x); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/HarborMarkPainters', [
    'export class HarborMarkPainters {',
    '  markShim(x) { return marks.markShim.call(this, x); }',
    '}',
  ].join('\n'));
  module('presentation/character-mode/WorldLifecycle', [
    'export class WorldLifecycle {',
    '  async bootShim(...args) { await lifecycle.bootShim.apply(this, args); }',
    '}',
  ].join('\n'));
  check(
    'presentation/character-mode/IsometricRenderer.js:15 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:16 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:17 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:18 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:19 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:20 forbids single-statement .apply(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:21 forbids single-statement .apply(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:22 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:23 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:24 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/IsometricRenderer.js:25 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/AgentSprite.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/HarborTraffic.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/HarborEventIngest.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/HarborMotion.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/HarborMomentsAndCards.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/HarborMarkPainters.js:2 forbids single-statement .call(this) delegate shim (use installDelegateMethods)',
    'presentation/character-mode/WorldLifecycle.js:2 forbids single-statement .apply(this) delegate shim (use installDelegateMethods)',
  );
});

test('artifact and vendor guards fail on ignored tracked files and stale bytes without rewriting', t => {
  const { root, write, git } = fixture(t);
  const artifacts = 'scripts/agents/check-artifacts.mjs';
  const refresh = 'scripts/vendor/refresh-js-yaml.mjs';
  for (const script of [artifacts, refresh]) write(script, fs.readFileSync(new URL('../../' + script, import.meta.url)));
  write('.gitignore', '/agents/\n*.tmp\n');
  write('bad.tmp', 'scratch');
  git('add', '-f', 'bad.tmp');
  const run = script => spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
  const ignored = run(artifacts);
  assert.equal(ignored.status, 1);
  assert.match(ignored.stderr, /bad.tmp: ignored file is tracked/);
  write('package-lock.json', JSON.stringify({ packages: { 'node_modules/js-yaml': { version: '1' } } }));
  write('node_modules/js-yaml/package.json', '{"version":"1"}');
  write('node_modules/js-yaml/dist/js-yaml.min.js', 'current');
  const vendor = 'claudeville/vendor/js-yaml.min.js';
  write(vendor, 'old');
  assert.equal(run(refresh).status, 1);
  assert.equal(fs.readFileSync(path.join(root, vendor), 'utf8'), 'old');
  write(vendor, 'current');
  assert.equal(run(refresh).status, 0);
});

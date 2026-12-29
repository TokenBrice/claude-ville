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
  const calls = /\beventBus\s*\.\s*(?:on|off|emit|once)\s*\(\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1\s*[,)]/g;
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
  return { write, module, baseline, check, git };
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
    write(`claudeville/css/${profile}.css`, `@media (width <= 500px) { :root[data-cv-profile="${profile}"] .main {} }`);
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
  module(world + 'DebugOverlay', call + call);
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
  ];
  module(world + 'Literals', 'const labels = ["arc"];');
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

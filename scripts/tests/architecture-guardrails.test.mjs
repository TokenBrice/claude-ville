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
  write('scripts/smoke/architecture.mjs', fs.readFileSync(new URL('../smoke/architecture.mjs', import.meta.url)));
  write('scripts/smoke/architecture-baseline.json', JSON.stringify({
    sharedToCharacterMode: [
      'presentation/shared/current.js -> presentation/character-mode/current.js',
      'presentation/shared/stale.js -> presentation/character-mode/removed.js',
    ],
  }));
  write('package.json', '{}');
  write('AGENTS.md', '# AGENTS\n\n');
  write('CLAUDE.md', '# CLAUDE\n\n');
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
  return { write, module, check, git };
}

test('layer checks parse static imports and re-exports and ratchet shared dependencies', t => {
  const { module, check } = fixture(t);
  module('domain/current', `
    import { value } from '../config/current.js';
    // import '../presentation/current.js';
    const example = "export * from '../infrastructure/current.js'";
    const lazy = () => import('../presentation/current.js');
  `);
  module('config/current', "export { other } from './other.js';");
  module('application/current', "import '../infrastructure/current.js';");
  module('presentation/shared/current', "export * from '../character-mode/./current.js';");
  check();

  module('domain/current', `
    import {
      value,
    } /* comment */ from '../application/current.js';
    import '../infrastructure/current.js';
    export * from '/src/presentation/current.js';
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
    ...['application', 'domain', 'infrastructure', 'presentation'].map(layer => `forbidden layer import: config/current.js -> ${layer}/current.js`),
    'forbidden layer import: application/current.js -> presentation/current.js',
    'forbidden layer import: infrastructure/current.js -> presentation/current.js',
    'forbidden layer import: presentation/shared/current.js -> presentation/dashboard-mode/current.js',
    'new shared-to-character-mode import: presentation/shared/current.js -> presentation/character-mode/new.js',
  );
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
    '````markdown',
    '[Example](/agents/)',
    '```',
    '[Example](missing.md)',
    '````',
    '~~~',
    '[Example](missing.md)',
    '~~~~',
    '> ~~~markdown',
    '> [Example](missing.md)',
    '> ~~~',
  ].join('\n');
  write('docs/guide.md', guide);
  git('add', '--', 'docs', 'scripts/agents');
  write('docs/untracked.md', '[Bad link](missing.md)');
  check();

  write('docs/guide.md', `${guide}\n[Relative](../agents/notes.md)\n[Root](/agents/)\n[Local](untracked.md)\n[Missing](missing.md)`);
  check(
    'Markdown link into agents/: docs/guide.md -> ../agents/notes.md',
    'Markdown link into agents/: docs/guide.md -> /agents/',
    'untracked Markdown link target: docs/guide.md -> untracked.md',
    'untracked Markdown link target: docs/guide.md -> missing.md',
  );
});

test('desktop CSS rejects max-width media queries and preserves profile and wide-screen rules', t => {
  const { write, check } = fixture(t);
  for (const profile of ['mobile', 'strip']) {
    write(`claudeville/css/${profile}.css`, `@media (max-width: 500px) { :root[data-cv-profile="${profile}"] .main {} }`);
  }
  const dashboard = `
    /* @media (max-width: 800px) {} */
    .label::after { content: "@media (max-width: 800px)"; }
    @media (prefers-reduced-motion: reduce) { .main {} }
    @media (min-width: 2400px) { .main {} }
  `;
  write('claudeville/css/dashboard.css', dashboard);
  check();
  write('claudeville/css/dashboard.css', `${dashboard}\n@media screen and\n  (max-width: 1200px) { .main {} }`);
  check('desktop CSS max-width media query: claudeville/css/dashboard.css');
});

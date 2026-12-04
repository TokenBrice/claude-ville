import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir } from './support/tmp.mjs';

function fixture(t) {
  const root = makeTempDir('claudeville-exports-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, source) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, source);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  for (const file of ['check-exports.mjs', 'support/js-tokens.mjs']) {
    write(`scripts/smoke/${file}`, readFileSync(new URL(`../smoke/${file}`, import.meta.url)));
  }
  return {
    write,
    check(...unused) {
      git('add', '.');
      const result = spawnSync(process.execPath, ['scripts/smoke/check-exports.mjs'], { cwd: root, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, unused.length ? 1 : 0, result.stderr);
      if (unused.length) {
        assert.deepEqual(result.stderr.trim().split('\n'), [
          ...unused,
          `check:exports failed (${unused.length} unused exports)`,
        ]);
      } else {
        assert.match(result.stdout, /0 unused exports/);
      }
    },
  };
}

test('ratchets new ESM declarations and CommonJS export keys', t => {
  const { write, check } = fixture(t);
  write('claudeville/src/esm.js', 'export const used = true;');
  write('claudeville/server/adapter.cjs', 'module.exports = { used: true };');
  write('scripts/consumer.cjs', `
    async function run() { const { used: renamed } = await import('../claudeville/src/esm.js'); }
    const { used } = require('../claudeville/server/adapter.cjs');
    // require('../claudeville/server/adapter.cjs').extra;
    const example = "import { stray } from '../claudeville/src/esm.js'";
  `);
  check();

  write('claudeville/src/esm.js', 'export const used = true, stray = true;');
  write('claudeville/server/adapter.cjs', 'module.exports = { used: true, extra: true };');
  check(
    'claudeville/server/adapter.cjs: unused export extra',
    'claudeville/src/esm.js: unused export stray',
  );
});

test('resolves ESM bindings, re-exports, browser URLs and namespace members', t => {
  const { write, check } = fixture(t);
  write('claudeville/src/lib.js', `
    export default function main() {}
    export const plain = 1, aliased = 2, relayed = 3, lazy = 4, property = 5, page = 6;
    export function call() {}
    export const kept = 7, sequenced = 8;
  `);
  write('claudeville/src/bulk.js', 'export const one = 1, two = 2;');
  write('claudeville/src/star.js', 'export const left = 1, right = 2; export default 3;');
  write('claudeville/src/names.js', 'export const nested = 1;');
  write('scripts/barrel.mjs', `
    export { relayed as renamed } from '../claudeville/src/lib.js';
    export * from '../claudeville/src/star.js';
    export * as names from '../claudeville/src/names.js';
  `);
  write('scripts/browser/harness.mjs', `
    import def, { plain, aliased as used } from '../../claudeville/src/lib.js';
    import * as bulk from '../../claudeville/src/bulk.js';
    import * as lib from '../../claudeville/src/lib.js';
    Object.keys(bulk);
    lib?.kept;
    const { lazy: renamed } = await import('/src/lib.js');
    const mod = await import('/src/lib.js?now=1');
    mod['property'];
    (await import('/src/lib.js')).call();
    await import('/src/lib.js').then(({ sequenced: piece }) => piece);
  `);
  write('claudeville/index.html', `
    <!-- <script>import unwanted from '/src/star.js';</script> -->
    <script type="module">import { page } from './src/lib.js';</script>
    <script type="application/json">"import unwanted from '/src/star.js';"</script>
  `);
  check('claudeville/src/star.js: unused export default');
});

test('keeps opaque module objects and resolves computed paths in browser evaluations', t => {
  const { write, check } = fixture(t);
  for (const [dir, file] of [
    ['server', 'assign.cjs'], ['services', 'spread.cjs'], ['adapters', 'opaque.js'],
    ['src', 'opaque.js'], ['src', 'precise.js'],
  ]) {
    write(`claudeville/${dir}/${file}`, dir !== 'src'
      ? 'exports.one = 1; module.exports.two = 2;'
      : 'export const one = 1, two = 2;');
  }
  write('scripts/tests/support/test-tool.mjs', 'export const browse = 1;');
  write('scripts/smoke/support/browser-tool.mjs', 'export const browse = 1;');
  write('scripts/run.cjs', `
    Object.assign({}, require('../claudeville/server/assign.cjs'));
    module.exports = { ...require('../claudeville/services/spread.cjs') };
    const mod = require('../claudeville/adapters/opaque');
    JSON.stringify(mod);
    require('./smoke/support/browser-tool.mjs').browse;
  `);
  write('dev.mjs', `
    const prefix = '/src/';
    const mod = await import(prefix + 'opaque.js');
    Object.values(mod);
    const [{ one }] = await Promise.all([import(\`\${prefix}precise.js?clock=\${Date.now()}\`)]);
    const { browse } = await import('./scripts/tests/support/test-tool.mjs');
  `);
  check('claudeville/src/precise.js: unused export two');
});

test('preserves all five hashed terrain config namespaces and the explicit entrypoints', t => {
  const { write, check } = fixture(t);
  for (const file of ['artPalette', 'townPlan', 'scenery', 'buildings', 'buildingGrounding']) {
    write(`claudeville/src/config/${file}.js`, 'export const partOfCacheKey = 1;');
  }
  write('claudeville/src/presentation/App.js', 'export class App {}');
  write('claudeville/adapters/index.js', 'module.exports = { registry: true };');
  write('claudeville/server.js', 'module.exports = { _wireTest: true };');
  write('claudeville/src/config/ordinary.js', 'export const unused = true;');
  check('claudeville/src/config/ordinary.js: unused export unused');
});

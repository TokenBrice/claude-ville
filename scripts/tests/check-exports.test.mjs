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
  for (const file of ['check-exports.mjs', 'support/js-tokens.mjs', 'support/dep-graph.mjs']) {
    write(`scripts/smoke/${file}`, readFileSync(new URL(`../smoke/${file}`, import.meta.url)));
  }
  return {
    write, git,
    check(...diagnostics) {
      const result = spawnSync(process.execPath, ['scripts/smoke/check-exports.mjs'], { cwd: root, encoding: 'utf8' });
      assert.ifError(result.error);
      const unused = diagnostics.filter(line => line.includes(': unused export ')).length;
      assert.equal(result.status, diagnostics.length ? 1 : 0, result.stderr);
      if (diagnostics.length) diagnostics.push(`check:exports failed (${unused} unused exports)`);
      else assert.match(result.stdout, /0 unused exports/);
      assert.equal(result.stderr.trim(), diagnostics.join('\n'));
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

test('audits CommonJS accessors and methods by their property names', t => {
  const { write, check } = fixture(t);
  write('claudeville/server/methods.cjs', `
    module.exports = {
      get value() { return 1; },
      set write(v) {},
      async load() {},
      *iterate() {},
      async *stream() {},
      get: () => 1,
      async() {},
    };
  `);
  write('scripts/consumer.cjs', `
    const { value, write, load, iterate, stream, get, async } = require('../claudeville/server/methods.cjs');
  `);
  check();
  write('scripts/consumer.cjs', `
    const { get, async } = require('../claudeville/server/methods.cjs');
  `);
  check(...['iterate', 'load', 'stream', 'value', 'write'].map(name => (
    `claudeville/server/methods.cjs: unused export ${name}`
  )));
});

test('audits nested ESM binding names through defaults, computed keys and rest', t => {
  const { write, check } = fixture(t);
  write('claudeville/src/bindings.js', `
    export const { a, b: { c }, d: [e = 1], ['key']: alias, ...rest } = obj;
    export const [x, , { y: z }] = list;
  `);
  write('consumer.mjs', `import { a, c, e, alias, rest, x, z } from './claudeville/src/bindings.js';`);
  check();
  write('consumer.mjs', `import { a, e, alias, rest, x } from './claudeville/src/bindings.js';`);
  check('claudeville/src/bindings.js: unused export c', 'claudeville/src/bindings.js: unused export z');
});

test('resolves dynamic query fragments to the correct browser modules and named uses', t => {
  const { write, check } = fixture(t);
  write('claudeville/src/lib.js', 'export const fn = () => {}, other = 1;');
  write('claudeville/src/query.js', 'export const used = () => {}, other = 1;');
  write('claudeville/src/template.js', 'export const fn = () => {}, other = 1;');
  write('claudeville/index.html', `
    <script type="module">
      const { fn } = await import('/src/lib.js?v=' + Date.now());
      const { used } = await import('/src/query.js?fresh=' + !cached);
      const { fn: fromTemplate } = await import(\`/src/template.js?v=\${Date.now()}\`);
    </script>
  `);
  check(
    'claudeville/src/lib.js: unused export other',
    'claudeville/src/query.js: unused export other',
    'claudeville/src/template.js: unused export other',
  );
});

test('discards bare dynamic imports and preserves imports consumed by expressions', t => {
  const { write, check } = fixture(t);
  for (const name of ['boot', 'preload', 'voidMember', 'switchCase', 'switchNullish', 'switchDefault', 'switchTernary', 'implicit', 'passed', 'returned', 'condition', 'conditional', 'member', 'operator']) {
    write(`claudeville/src/${name}.js`, 'export const fn = () => {};');
  }
  write('consumer.mjs', `
    await import('/src/boot.js');
    import('/src/boot.js');
    void import('/src/preload.js');
    void (await import('/src/voidMember.js'))[key]();
    async function dispatch(mode, flag, config) {
      switch (mode) {
        case 'boot': await import('/src/switchCase.js'); break;
        case config.boot ?? 'boot': await import('/src/switchNullish.js'); break;
        default: await import('/src/switchDefault.js'); break;
      }
      switch (mode) {
        case 'keep': return flag ? null : await import('/src/switchTernary.js');
      }
    }
    const ready = true
    await import('/src/implicit.js')
    use(await import('/src/passed.js'));
    async function load() { return await import('/src/returned.js'); }
    if (await import('/src/condition.js')) use();
    if (ready) await import('/src/conditional.js');
    (await import('/src/member.js')).fn();
    typeof
      await import('/src/operator.js');
  `);
  check(...['boot', 'conditional', 'implicit', 'preload', 'switchCase', 'switchDefault', 'switchNullish'].map(name => `claudeville/src/${name}.js: unused export fn`));
});

test('rejects computed imports with an unresolved prefix in an audited directory', t => {
  const { write, check } = fixture(t);
  write('claudeville/src/index.js', 'export const unused = 1;');
  write('claudeville/src/consumer.js', `
    consume(await import('./?v=' + Date.now()));
    consume(await import('/src/' + filename));
    consume(await import(\`../services/\${name}.js\`));
    consume(await import(\`/src/missing.js?v=\${Date.now()}\`));
    consume(await import('../assets/' + filename));
    consume(await import('/src/' + filename ? first : second));
    consume(await import(pathFromRuntime));
  `);
  check(
    'claudeville/src/consumer.js: unresolvable computed import with prefix "./?v="',
    'claudeville/src/consumer.js: unresolvable computed import with prefix "/src/"',
    'claudeville/src/consumer.js: unresolvable computed import with prefix "../services/"',
    'claudeville/src/consumer.js: unresolvable computed import with prefix "/src/missing.js?v="',
    'claudeville/src/index.js: unused export unused',
  );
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

test('untracked consumers and modules participate while ignored files do not', t => {
  const { write, git, check } = fixture(t);
  write('claudeville/src/new.js', 'export const fresh = true;');
  write('.gitignore', 'ignored.mjs');
  write('ignored.mjs', "import { fresh } from './claudeville/src/new.js';");
  check('claudeville/src/new.js: unused export fresh');
  git('add', 'claudeville/src/new.js');
  write('consumer.mjs', "import { fresh } from './claudeville/src/new.js';");
  check();
});

test('an unresolved audited import fails even with no unused exports', t => {
  const { write, check } = fixture(t);
  write('consumer.mjs', "import('./claudeville/src/' + plugin);");
  check('consumer.mjs: unresolvable computed import with prefix "./claudeville/src/"');
});

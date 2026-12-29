import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeOwnedTempDir } from './support/tmp.mjs';
import { changedPaths, selectTests } from './support/select-tests.mjs';

function fixture(t) {
  const root = makeOwnedTempDir(t, 'cv-focused-');
  function write(file, text) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  const suite = (name, text = '') => write(`scripts/tests/${name}.test.mjs`, text);
  suite('architecture-guardrails');
  suite('catalog-check');
  return { root, write, git, suite };
}

test('selection follows import cycles, literal paths, CommonJS, URL and config loads', t => {
  const { root, write, suite } = fixture(t);
  write('lib.js', "import './cycle.js';");
  write('cycle.js', "import './lib.js';");
  suite('cycle', "import '../../cycle.js';");
  suite('cjs', "const load = createRequire(import.meta.url); load('../../lib');");
  suite('url', "new URL('../../lib.js', import.meta.url);");
  suite('lazy', "const file = '../../lib'; import(file + '.js');");
  suite('config', "loadConfigExports('lib.js', ['name']);");
  suite('literal', "readFileSync('dir/skin.css');");
  suite('unrelated');
  write('dir/skin.css', '');
  write('malformed.js', "import('./%E0%A4%A.js');");
  const plan = selectTests(root, ['lib.js', 'dir/skin.css']);
  assert.deepEqual([...plan.reasons.keys()].sort(), [
    'architecture-guardrails', 'catalog-check', 'cjs', 'config', 'cycle', 'lazy', 'literal', 'url',
  ].map(name => name + '.test.mjs'));
  for (const name of ['config', 'url', 'lazy', 'cjs']) {
    assert.ok(plan.reasons.get(name + '.test.mjs').has('imports lib.js'), name);
  }
  assert.deepEqual(plan.syntax, ['lib.js']);
  assert.ok(plan.guards.includes('check:theme-tokens'));
});

test('hub clamp applies per input, including one barrel and mentions, with a deep override', t => {
  const { root, write, suite } = fixture(t);
  write('src/hub.js', 'export const item = 1;');
  write('src/barrel.js', "export * from './hub.js';");
  write('src/consumer.js', "import './hub.js';");
  write('src/local.js', '');
  write('src/bridge.js', "import './local.js';");
  suite('barrel', "import '../../src/barrel.js';");
  suite('direct', "require('../../src/hub');");
  suite('deep', "import '../../src/consumer.js';");
  suite('local', "import '../../src/bridge.js';");
  suite('mentions', "read('hub.js');");
  const changes = ['src/hub.js', 'src/local.js'];
  const plan = selectTests(root, changes, { hubCap: 2 });
  assert.match(plan.warnings.join(' '), /3 reachable suites.*--deep/);
  assert.deepEqual([...plan.reasons.keys()].sort(), [
    'architecture-guardrails', 'barrel', 'catalog-check', 'direct', 'local', 'mentions',
  ].map(name => name + '.test.mjs'));
  assert.ok(selectTests(root, changes, { hubCap: 3 }).reasons.has('deep.test.mjs'));
  assert.ok(selectTests(root, changes, { hubCap: 1, deep: true }).reasons.has('deep.test.mjs'));
  assert.throws(() => selectTests(root, changes, { hubCap: 0 }), /hub-cap/);
});

test('changed and since include staged, unstaged, deleted and untracked inputs', t => {
  const { root, write, git, suite } = fixture(t);
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
  write('file.js', 'one');
  write('deleted.js', '');
  write('claudeville/server/kept.js', 'export const ok = 1;');
  suite('server-sibling', "import '../../claudeville/server/kept.js';");
  suite('other-area', '');
  git('add', '.');
  commit();
  const base = git('rev-parse', 'HEAD');
  write('committed.js', '');
  git('add', '.');
  commit();
  write('staged.js', '');
  git('add', 'staged.js');
  write('file.js', 'two');
  write('new file.js', '');
  unlinkSync(path.join(root, 'deleted.js'));
  const expected = ['deleted.js', 'file.js', 'new file.js', 'staged.js'];
  assert.deepEqual(changedPaths(root, {}).sort(), expected);
  assert.deepEqual(changedPaths(root, { since: base }).sort(), ['committed.js', ...expected]);
  assert.deepEqual(changedPaths(root, { paths: ['./file.js', 'file.js'] }), ['file.js']);

  // Unmatched deletion in a subdirectory falls back to sibling-directory suites + guardrails.
  const nestedDeletion = selectTests(root, ['claudeville/server/removed.js']);
  assert.ok(nestedDeletion.reasons.has('server-sibling.test.mjs'));
  assert.equal(nestedDeletion.reasons.has('other-area.test.mjs'), false);
  assert.ok(nestedDeletion.guards.includes('verify:architecture'));
  assert.ok(nestedDeletion.guards.includes('check:exports'));
  assert.ok(nestedDeletion.advice.includes('npm run test:unit'));

  // Unmatched root deletion falls back broadly rather than running only 2 contract tests.
  const rootDeletion = selectTests(root, ['deleted.js']);
  assert.match(rootDeletion.warnings.join(' '), /deleted or unknown.*no matching/);
  assert.deepEqual(rootDeletion.syntax, []);
  assert.ok(rootDeletion.reasons.has('server-sibling.test.mjs'));
  assert.ok(rootDeletion.reasons.has('other-area.test.mjs'));
  assert.ok(rootDeletion.guards.includes('verify:architecture'));
  assert.ok(rootDeletion.guards.includes('check:exports'));
  assert.ok(rootDeletion.advice.includes('npm run test:unit'));
  assert.ok(rootDeletion.advice.includes('npm run validate:full'));

  // Unmatched root config file falls back broadly with full-suite advisory and guardrails.
  write('.ignore', 'vendor/\n');
  const rootConfig = selectTests(root, ['.ignore']);
  assert.ok(rootConfig.reasons.has('server-sibling.test.mjs'));
  assert.ok(rootConfig.reasons.has('other-area.test.mjs'));
  assert.ok(rootConfig.guards.includes('verify:architecture'));
  assert.ok(rootConfig.guards.includes('check:artifacts'));
  assert.ok(rootConfig.advice.includes('npm run validate:full'));

  assert.throws(() => changedPaths(root, { paths: ['../outside.js'] }), /repository path/);
});

test('subprocess mappings and hardware recommendations cover non-imported inputs', t => {
  const { root, suite } = fixture(t);
  const names = ['agent-hooks', 'model-registry', 'manifest-validator', 'material-contract', 'release-changelog'];
  for (const name of names) suite(name);
  const plan = selectTests(root, ['scripts/agent-hooks/check.cjs', 'claudeville/src/config/models.json',
    'claudeville/assets/sprites/manifest.yaml', 'scripts/release/prepare.mjs', 'claudeville/server/watchManager.js']);
  for (const name of names) assert.ok(plan.reasons.has(name + '.test.mjs'));
  assert.ok(plan.guards.includes('models:check'));
  assert.ok(plan.guards.includes('check:exports'));
  for (const command of ['verify:render', 'verify:server', 'hardware WebGPU', 'art:gate']) {
    assert.ok(plan.advice.some(line => line.includes(command)));
  }
});

test('dry runs explain checks, execution runs syntax and guards, and failures retain assertion details', t => {
  const { root, write, suite } = fixture(t);
  for (const file of ['scripts/tests/run-unit.mjs', 'scripts/tests/support/select-tests.mjs',
    'scripts/smoke/support/dep-graph.mjs', 'scripts/smoke/support/js-tokens.mjs']) {
    write(file, readFileSync(new URL('../../' + file, import.meta.url)));
  }
  for (const name of readdirSync(import.meta.dirname).filter(name => name.endsWith('.test.mjs'))) {
    write('scripts/tests/' + name, '');
  }
  write('scripts/check-syntax.cjs', "console.log('SYNTAX', process.argv[2]);");
  write('package.json', JSON.stringify({
    scripts: {
      'verify:architecture': 'echo GUARD',
      'check:exports': 'echo EXPORTS',
    },
  }));
  write('claudeville/server/check.js', '');
  suite('match', "import '../../claudeville/server/check.js'; import test from 'node:test'; import assert from 'node:assert/strict'; test('shows difference', () => assert.equal('left', 'right'));");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => spawnSync(process.execPath, ['scripts/tests/run-unit.mjs', '--changed', ...args, '--for', 'claudeville/server/check.js'],
    { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  for (const mode of ['--route', '--list']) {
    const dry = run(mode);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /match.test.mjs.*imports/);
    assert.match(dry.stdout, /verify:server/);
    assert.match(dry.stdout, /Would run: npm run check:exports/);
    assert.doesNotMatch(dry.stdout, /SYNTAX|GUARD|EXPORTS|Unit tests/);
  }
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /SYNTAX claudeville\/server\/check.js/);
  assert.match(result.stdout, /GUARD/);
  assert.match(result.stdout, /EXPORTS/);
  assert.match(result.stdout, /match.test.mjs.*shows difference/);
  assert.match(result.stdout, /left[\s\S]*right/);
  assert.match(result.stdout, /1 failed/);

  // Guard invocations honor npm_execpath directly via node for cross-platform safety.
  const fakeNpm = path.join(root, 'fake-npm.cjs');
  write('fake-npm.cjs', "console.log('NPM_EXECPATH', process.argv.slice(2).join(' '));");
  const viaExecPath = spawnSync(process.execPath, ['scripts/tests/run-unit.mjs', '--changed', '--for', 'claudeville/server/check.js'],
    { cwd: root, env: { ...env, npm_execpath: fakeNpm }, encoding: 'utf8', timeout: 15000 });
  assert.equal(viaExecPath.status, 1, viaExecPath.stderr);
  assert.match(viaExecPath.stdout, /NPM_EXECPATH run verify:architecture/);
  assert.match(viaExecPath.stdout, /NPM_EXECPATH run check:exports/);
});

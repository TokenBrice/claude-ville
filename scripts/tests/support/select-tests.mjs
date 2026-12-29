import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { scanDependencies } from '../../smoke/support/dep-graph.mjs';

const unit = /^scripts\/tests\/[^/]+\.test\.mjs$/;
const contracts = ['architecture-guardrails.test.mjs', 'catalog-check.test.mjs'];
const mappings = [
  [/(?:^|\/)manifest\.yaml$|^scripts\/sprites\//, 'manifest-validator', 'material-contract'],
  [/\/models(?:\.generated\.js|\.json)$|^scripts\/models\//, 'model-registry'],
  [/^scripts\/agent-hooks\/|^\.claude\/settings\.json$/, 'agent-hooks'],
  [/^scripts\/release\/|^CHANGELOG\.md$/, 'release-changelog'],
  [/^scripts\/smoke\/(?:check-exports|support\/(?:dep-graph|js-tokens))\.mjs$/, 'check-exports', 'focused-runner'],
  [/^scripts\/tests\/(?:run-unit|support\/select-tests)\.mjs$/, 'focused-runner', 'script-helpers'],
];

export function changedPaths(root, { paths, since }) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  if (paths) {
    assert.ok(paths.length && !since, 'Expected --for <paths...> or --since=<ref>');
    return [...new Set(paths.map(file => {
      const relative = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
      assert.ok(relative && !relative.startsWith('../') && relative !== '..', `Expected a repository path: ${file}`);
      return relative;
    }))];
  }
  const [base] = git('rev-parse', '--verify', '--end-of-options', `${since ?? 'HEAD'}^{commit}`);
  return [...new Set([
    ...git('diff', '--name-only', '-z', '--no-renames', base.trim(), '--'),
    ...git('ls-files', '-o', '--exclude-standard', '-z'),
  ])].filter(file => file !== 'node_modules');
}

function routes(changes) {
  const guards = new Set();
  const advice = new Set();
  for (const file of changes) {
    if (/\/models(?:\.generated\.js|\.json)$|^scripts\/models\//.test(file)) guards.add('models:check');
    if (/\.css$|\/theme\.js$|\/theme-tokens\.mjs$/.test(file)) guards.add('check:theme-tokens');
    if (/\.md$|^package(?:-lock)?\.json$|^\.(?:gitignore|ignore)$|^claudeville\/|\/architecture(?:-baseline)?\./.test(file)) {
      guards.add('verify:architecture');
    }
    if (/^(?:claudeville\/|scripts\/(?:smoke|tests)\/support\/).*\.[cm]?js$|^scripts\/smoke\/check-exports\.mjs$|^package(?:-lock)?\.json$/.test(file)) {
      guards.add('check:exports');
    }
    if (/^\.(?:gitignore|ignore)$|^package(?:-lock)?\.json$/.test(file)) guards.add('check:artifacts');
    if (!file.includes('/') && !/\.md$/i.test(file)) advice.add('npm run validate:full');
    if (/^claudeville\/(?:server(?:\.js|\/)|adapters\/|services\/)/.test(file)) {
      advice.add('npm run verify:server');
      advice.add('npm run test:integration');
    }
    if (/^claudeville\/adapters\//.test(file)) advice.add('npm run truth:check (local provider logs)');
    if (/^claudeville\/(?:src\/|css\/|index\.html|assets\/)/.test(file)) {
      advice.add('npm run verify:render (browser, Canvas and hardware WebGPU where available, then manual review)');
    }
    if (/\/App\.js$|\/gpu\/|Emission|[Ll]ifecycle/.test(file)) advice.add('npm run verify:browser (browser and GPU)');
    if (/audio|sound|topbar/i.test(file)) {
      advice.add('npm run verify:render -- --sound');
      advice.add('npm run audio:probe (local browser)');
    }
    if (/^(?:claudeville\/assets\/sprites|scripts\/sprites)\/|manifest\.yaml$/.test(file)) {
      for (const command of ['sprites:audit-refresh', 'sprites:check-bakers', 'art:gate']) advice.add(`npm run ${command}`);
    }
    if (/character-mode\/|\/sprites\/|\/visual\/|manifest\.yaml$/.test(file)) {
      advice.add('npm run visual:gate (golden integrity)');
      advice.add('npm run visual:capture -- --out=<dir> then npm run visual:gate -- --candidate-dir <dir> (hardware WebGPU)');
    }
    if (/building|townPlan/i.test(file)) advice.add('npm run world:validate-buildings');
    if (/terrain|GroundBake|CoastBake/.test(file)) {
      advice.add('npm run world:validate-terrain');
      advice.add('npm run smoke:cold-load (hardware GPU)');
    }
  }
  return { guards: [...guards], advice: [...advice] };
}

export function selectTests(root, changes, { deep = false, hubCap = 100 } = {}) {
  assert.ok(Number.isSafeInteger(hubCap) && hubCap > 0, 'Expected --hub-cap=<positive integer>');
  const sources = new Map();
  const reverse = new Map();
  const barrels = new Map();
  const reasons = new Map();
  const warnings = [];
  const syntax = [];
  function edge(graph, target, importer) {
    if (!graph.has(target)) graph.set(target, new Set());
    graph.get(target).add(importer);
  }
  scanDependencies(root, {
    onSource(file, source) {
      if (unit.test(file)) sources.set(file, source);
    },
    onImport(file, target, names, reexport) {
      edge(reverse, target, file);
      if (reexport) edge(barrels, target, file);
    },
  });
  const { guards: initialGuards, advice: initialAdvice } = routes(changes);
  const guards = new Set(initialGuards);
  const advice = new Set(initialAdvice);
  for (const name of contracts) reasons.set(name, new Set(['repository contract']));
  if (!changes.length) warnings.push('No changed files. Running repository contracts only.');
  for (const file of changes) {
    const exists = existsSync(path.join(root, file)) && statSync(path.join(root, file)).isFile();
    if (!exists) {
      warnings.push(`${file}: deleted or unknown file. Review coverage with npm run test:unit.`);
      advice.add('npm run test:unit');
      guards.add('verify:architecture');
      if (/\.[cm]?js$/.test(file)) guards.add('check:exports');
    } else if (/\.[cm]?js$/.test(file)) {
      syntax.push(file);
    }
    const isRootConfig = !file.includes('/') && !/\.md$/i.test(file);
    if (!file.includes('/')) warnings.push(`${file}: repository-wide change. Consider npm run validate:full.`);

    // Set iteration visits new additions once, including in cyclic import graphs.
    const visited = new Set([file]);
    for (const target of visited) {
      for (const importer of reverse.get(target) ?? []) visited.add(importer);
    }
    const reachable = [...visited].filter(target => sources.has(target));
    const clamp = !deep && reachable.length > hubCap;
    if (clamp) warnings.push(`${file}: ${reachable.length} reachable suites exceed hub cap ${hubCap}. Keeping direct imports, one re-export and mentions. Use --deep or npm run test:unit for wider coverage.`);
    let matched = false;
    function include(target, reason) {
      if (!sources.has(target)) return;
      matched = true;
      edge(reasons, path.posix.basename(target), `${reason} ${file}`);
    }
    include(file, 'changed suite');
    for (const target of reachable) {
      if (reverse.get(file)?.has(target)) include(target, 'imports');
      else if (!clamp && target !== file) include(target, 'depends on');
    }
    if (clamp) {
      for (const barrel of barrels.get(file) ?? []) {
        for (const target of reverse.get(barrel) ?? []) include(target, `via ${barrel} re-export of`);
      }
    }
    for (const [target, source] of sources) {
      if (source.includes(path.posix.basename(file))) include(target, 'mentions');
    }
    for (const [pattern, ...names] of mappings) {
      if (pattern.test(file)) for (const name of names) include(`scripts/tests/${name}.test.mjs`, 'mapped to');
    }
    if (!matched && file.includes('/')) {
      const dir = path.posix.dirname(file);
      const prefix = `${dir}/`;
      const siblingSeeds = [...reverse.keys()].filter(target => target.startsWith(prefix));
      const siblingVisited = new Set(siblingSeeds);
      for (const target of siblingVisited) {
        for (const importer of reverse.get(target) ?? []) siblingVisited.add(importer);
      }
      const siblingReachable = [...siblingVisited].filter(target => sources.has(target));
      const siblingClamp = !deep && siblingReachable.length > hubCap;
      for (const target of siblingReachable) {
        const direct = siblingSeeds.some(seed => reverse.get(seed)?.has(target));
        if (direct || !siblingClamp) include(target, `directory fallback (${prefix}) for`);
      }
      for (const [target, source] of sources) {
        if (source.includes(prefix)) include(target, `directory mention (${prefix}) for`);
      }
    }
    if (!matched) {
      warnings.push(`${file}: no matching unit suite. Check the suggested smokes or run npm run test:unit.`);
      if (!exists || isRootConfig) {
        for (const target of sources.keys()) include(target, 'broad fallback for');
        advice.add('npm run test:unit');
        if (isRootConfig) {
          advice.add('npm run validate:full');
          guards.add('verify:architecture');
        }
      }
    }
  }
  return { reasons, syntax, warnings, guards: [...guards], advice: [...advice] };
}

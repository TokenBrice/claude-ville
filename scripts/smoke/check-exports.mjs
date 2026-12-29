#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { ALL_NAMED, scanDependencies } from './support/dep-graph.mjs';

// Audit JS, MJS and CJS library exports under these roots. Every working-tree JS
// file and inline HTML script can consume them, including the excluded files.
const ROOTS = [
  'claudeville/src/',
  'claudeville/server/',
  'claudeville/adapters/',
  'claudeville/services/',
  'scripts/audio/',
  'scripts/smoke/support/',
  'scripts/tests/support/',
];
const EXCLUDED = new Set([
  // CLI entrypoints and the snippet loaded by URL from the capture CLI.
  'scripts/audio/snippets/example-glass-bell.js',
  'scripts/audio/audio-capture.mjs',
  'scripts/audio/probe.mjs',
  'scripts/audio/evensong-harness.mjs',
  // Boot entrypoints and public adapter façades.
  'claudeville/src/presentation/App.js',
  'claudeville/adapters/index.js',
  'claudeville/adapters/gitEvents.js',
  'claudeville/adapters/t3code.js',
  // TerrainArtifactStore hashes these complete namespaces into the cache key.
  'claudeville/src/config/artPalette.js',
  'claudeville/src/config/townPlan.js',
  'claudeville/src/config/scenery.js',
  'claudeville/src/config/buildings.js',
  'claudeville/src/config/buildingGrounding.js',
]);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// Exceptions must identify the importer and the unresolved path prefix.
const COMPUTED_IMPORT_ALLOWLIST = new Set();

function findUnusedExports(root) {
  const exports = new Map();
  const used = new Map();
  scanDependencies(root, {
    onExport(file, name, commonJs) {
      if (!ROOTS.some(prefix => file.startsWith(prefix)) || EXCLUDED.has(file)) return;
      if (!exports.has(file)) exports.set(file, new Map());
      exports.get(file).set(name, commonJs);
    },
    onUnresolved(file, base, specifier) {
      if (!ROOTS.some(prefix => base.startsWith(prefix) || base === prefix.slice(0, -1))) return;
      if (COMPUTED_IMPORT_ALLOWLIST.has(`${file}:${specifier}`)) return;
      console.error(`${file}: unresolvable computed import with prefix ${JSON.stringify(specifier)}`);
      process.exitCode = 1;
    },
    onImport(file, target, names) {
      if (used.get(target) === null) return;
      if (names === null) {
        used.set(target, null);
      } else {
        if (!used.has(target)) used.set(target, new Set());
        for (const name of names) used.get(target).add(name);
      }
    },
  });
  const unused = [];
  for (const [file, names] of exports) {
    const references = used.get(file);
    if (references === null) continue;
    for (const [name, commonJs] of names) {
      if (references?.has(name) || (name !== 'default' && references?.has(ALL_NAMED))
          || (commonJs && references?.has('default'))) continue;
      unused.push({ file, name });
    }
  }
  return unused.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
}

const unused = findUnusedExports(ROOT);
for (const { file, name } of unused) console.error(`${file}: unused export ${name}`);
if (unused.length || process.exitCode) {
  console.error(`check:exports failed (${unused.length} unused exports)`);
  process.exitCode = 1;
} else {
  console.log('check:exports passed (0 unused exports)');
}

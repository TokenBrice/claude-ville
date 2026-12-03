#!/usr/bin/env node

const { readdirSync, statSync } = require('node:fs');
const { availableParallelism } = require('node:os');
const { join, relative } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const repoRoot = join(__dirname, '..');
const args = process.argv.slice(2);
const excludeTopLevelTests = args.includes('--exclude-top-level-tests');
const targets = args.filter((arg) => arg !== '--exclude-top-level-tests');
const exts = new Set(['.js', '.cjs', '.mjs']);
const execFileAsync = promisify(execFile);

if (!targets.length) {
  console.error('usage: node scripts/check-syntax.cjs [--exclude-top-level-tests] <file-or-directory> [...]');
  process.exit(2);
}

function hasJsExt(file) {
  return [...exts].some((ext) => file.endsWith(ext));
}

function collect(target, files = []) {
  const abs = join(repoRoot, target);
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    for (const name of readdirSync(abs).sort()) {
      if (name === 'node_modules' || name === '.git') continue;
      collect(join(target, name), files);
    }
  } else if (stat.isFile() && hasJsExt(target)) {
    files.push(abs);
  }
  return files;
}

async function main() {
  const files = targets.flatMap((target) => collect(target))
    .filter((file) => !excludeTopLevelTests || !/^scripts[\\/]tests[\\/][^\\/]+\.test\.mjs$/.test(relative(repoRoot, file)));
  let next = 0;
  let failures = 0;

  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      try {
        await execFileAsync(process.execPath, ['--check', file], { cwd: repoRoot });
      } catch (error) {
        failures++;
        const detail = (error.stderr || '') + (error.stdout || '') || error.message;
        console.error(`SYNTAX FAIL: ${relative(repoRoot, file)}\n${detail.trimEnd()}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(availableParallelism(), files.length) }, worker));
  if (failures) {
    console.error(`syntax check failed: ${failures}/${files.length} files`);
    process.exitCode = 1;
  } else {
    console.log(`syntax check passed: ${files.length} files`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

#!/usr/bin/env node

const { execFile } = require('node:child_process');
const path = require('node:path');

const CHECKS = [
  'normalization',
  'claude',
  'codex',
  'gemini',
  'kimi',
  'opencode',
  'omp',
];

function runCheck(name) {
  const scriptPath = path.join(__dirname, 'checks', `${name}.cjs`);
  return new Promise((resolve) => {
    execFile(process.execPath, [scriptPath], { env: { ...process.env } }, (error, stdout, stderr) => {
      resolve({
        name,
        ok: !error,
        stdout: stdout || '',
        stderr: stderr || '',
        error,
      });
    });
  });
}

Promise.all(CHECKS.map(runCheck)).then((results) => {
  const failed = results.filter((result) => !result.ok);
  for (const result of failed) {
    console.error(`[validate-fixtures] ${result.name} FAILED:`);
    if (result.stderr.trim()) console.error(result.stderr.trim());
    else if (result.error) console.error(result.error.message);
  }
  if (failed.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log('adapter fixture normalization checks passed');
});

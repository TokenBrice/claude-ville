const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('../../tests/support/tmp.cjs');

function writeTextFile(target, contents) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function writeJsonl(target, entries) {
  writeTextFile(target, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
}

function withTempDir(prefix, fn) {
  const root = makeTempDir(prefix);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = {
  withTempDir,
  writeJsonl,
  writeTextFile,
};

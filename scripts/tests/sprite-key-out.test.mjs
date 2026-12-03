import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { writePng } from '../sprites/pixellab-rest.mjs';
import { makeTempDir } from './support/tmp.mjs';

const cli = fileURLToPath(new URL('../sprites/key-out-bg.mjs', import.meta.url));

test('dark keying preserves a dark subject and supports a separate output and custom tolerance', (t) => {
    const dir = makeTempDir('claudeville-key-out-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const png = new PNG({ width: 5, height: 5 });
    for (let i = 0; i < png.data.length; i += 4) png.data.set([26, 28, 35, 255], i);
    const fringe = (png.width + 2) * 4;
    const subject = (2 * png.width + 2) * 4;
    png.data.set([42, 44, 51, 255], fringe);
    png.data.set([70, 72, 79, 255], subject);
    const raw = path.join(dir, 'raw.png');
    const out = path.join(dir, 'keyed', 'out.png');
    writePng(raw, png);

    execFileSync(process.execPath, [cli, '--dark', `--raw=${raw}`, `--out=${out}`]);
    const keyed = PNG.sync.read(readFileSync(out)).data;
    assert.equal(keyed[3], 0);
    assert.equal(keyed[fringe + 3], 0);
    assert.equal(keyed[subject + 3], 255);
    assert.deepEqual(PNG.sync.read(readFileSync(raw)).data, png.data);

    execFileSync(process.execPath, [cli, '--dark', '--tol=10', `--raw=${raw}`, `--out=${out}`]);
    assert.equal(PNG.sync.read(readFileSync(out)).data[fringe + 3], 255);

    execFileSync(process.execPath, [cli, raw]);
    assert.equal(PNG.sync.read(readFileSync(raw)).data[subject + 3], 0);
});

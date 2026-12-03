#!/usr/bin/env node
// Key out flat PixelLab mattes with the shared border flood fill.
// --dark uses a tighter tolerance for near-black mattes.
// Positional files are edited in place. --raw and --out preserve the input.

import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PNG } from 'pngjs';
import { keyOutEdgeBackground, writePng } from './pixellab-rest.mjs';

const { values: { dark, raw, out, tol }, positionals: files } = parseArgs({
    options: {
        dark: { type: 'boolean' },
        raw: { type: 'string' },
        out: { type: 'string' },
        tol: { type: 'string' },
    },
    allowPositionals: true,
});
const separateOutput = raw !== undefined || out !== undefined;
const tolerance = tol === undefined ? undefined : Number(tol);

if ((separateOutput ? !raw || !out || files.length > 0 : files.length === 0)
    || (tol !== undefined && (!dark || !tol.trim() || !Number.isFinite(tolerance) || tolerance < 0))) {
    console.error('usage: node scripts/sprites/key-out-bg.mjs [--dark [--tol=36]] <file.png> [...]');
    console.error('   or: node scripts/sprites/key-out-bg.mjs [--dark [--tol=36]] --raw=<raw.png> --out=<final.png>');
    process.exit(1);
}

for (const file of separateOutput ? [raw] : files) {
    if (!separateOutput && !existsSync(file)) {
        console.error(`SKIP (missing): ${file}`);
        continue;
    }
    const src = PNG.sync.read(readFileSync(file));
    const keyed = keyOutEdgeBackground(src, { dark, tolerance });
    const target = separateOutput ? out : file;
    writePng(target, keyed);
    console.log(`keyed ${target}  (${src.width}x${src.height})`);
}

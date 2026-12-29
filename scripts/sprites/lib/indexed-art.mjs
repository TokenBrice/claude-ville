import { readFileSync } from 'node:fs';

// A row encodes one byte per texel, indexing RGBA stops. For detail passes
// only covered texels consume a byte, and a null stop keeps the base colour.
export function applyIndexedArt(image, name, { coveredOnly = false } = {}) {
    const { palette, rows } = JSON.parse(readFileSync(new URL(`../sources/${name}.json`, import.meta.url), 'utf8'));
    const stops = palette.map(hex => hex === null ? null : Buffer.from(hex, 'hex'));
    if (rows.length !== image.height) throw new Error(`${name}: unexpected height`);
    for (let y = 0; y < image.height; y++) {
        const indices = Buffer.from(rows[y], 'hex');
        let position = 0;
        for (let x = 0; x < image.width; x++) {
            const offset = (image.width * y + x) * 4;
            if (coveredOnly && !image.data[offset + 3]) continue;
            const rgba = stops[indices[position++]];
            if (rgba === null) continue;
            if (rgba?.length !== 4) throw new Error(`${name}: invalid palette index or colour at ${x},${y}`);
            image.data.set(rgba, offset);
        }
        if (position !== indices.length || position * 2 !== rows[y].length) throw new Error(`${name}: unexpected width at row ${y}`);
    }
    return image;
}

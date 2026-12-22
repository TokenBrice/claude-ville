// A palette-indexed stamp in world art pixels. Upload only at a terrain or prop cache miss.
import { ART_RAMPS } from '../../config/artPalette.js';
function rgba(hex) {
    const rgb = parseInt(hex.slice(1), 16);
    return new Uint32Array(Uint8Array.of(rgb >> 16, rgb >> 8, rgb, 255).buffer)[0];
}
export const ramp = name => ART_RAMPS[name].map(rgba);

export function grain(x, y) {
    let k = Math.imul(x, 1619) ^ Math.imul(y, 31337);
    k = Math.imul(k ^ (k >>> 13), 0x45d9f3b);
    return (k ^ (k >>> 16)) & 255;
}

// Snow on a sky-facing texel: world-anchored 2:1 patches that cover a
// quarter more of the surface at each snow bucket, all of it at 4.
export function snowCovers(bucket, x, y) {
    return bucket > 0 && grain((x + 2 * y) >> 4, (x - 2 * y) >> 4) < bucket * 64;
}

// Integer stamp clipped in its own bounds. Packing in native byte order keeps
// ImageData portable and makes the thousands of joints a single upload.
export function stamp(left, top, width, height) {
    const pixels = new Uint32Array(width * height);
    function dot(x, y, color) {
        const i = x - left, j = y - top;
        if (i >= 0 && i < width && j >= 0 && j < height) pixels[j * width + i] = color;
    }
    function block(x, y, w, h, color) {
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) dot(x + i, y + j, color);
    }
    function draw(ctx, dx = 0, dy = 0) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const target = canvas.getContext('2d');
        const image = target.createImageData(width, height);
        image.data.set(new Uint8ClampedArray(pixels.buffer));
        target.putImageData(image, 0, 0);
        ctx.drawImage(canvas, left + dx, top + dy);
        canvas.width = canvas.height = 0;
    }
    return { dot, block, pixels, draw, width, height, left, top };
}

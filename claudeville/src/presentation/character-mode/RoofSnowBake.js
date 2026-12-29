import { paintRoofWeather, roofWeatherMap } from './RoofWeather.js';

// 1 on the texels whose centres lie inside any of `polys` ([[[x, y], ...]],
// sprite px).
function polygonMask(polys, width, height) {
    const mask = new Uint8Array(width * height);
    for (const poly of polys) {
        for (let y = 0; y < height; y++) {
            const py = y + 0.5;
            for (let x = 0; x < width; x++) {
                const px = x + 0.5;
                let inside = false;
                for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                    const [xi, yi] = poly[i];
                    const [xj, yj] = poly[j];
                    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
                }
                if (inside) mask[y * width + x] = 1;
            }
        }
    }
    return mask;
}

/**
 * Pure: snow on a prop's roof, in place. Returns the texels changed. Used by
 * PropWinter for props with a `roof`: `true` (the well: the slate colour
 * rule) or `{ poly | polys, sheet, caps }` — the roof's polygon (or several:
 * the gatehouse's two cones) in sprite px (tile colours and ink inside it
 * are roof; a `sheet` takes all of it as one smooth cloth; no polygon, no
 * roof texels), and `caps` for silhouette caps on crenels and copings.
 */
export function roofSnowPixels(data, width, height, bucket, roof = true) {
    if (!(bucket > 0) || !roof) return 0;
    const spec = roof === true ? null : roof;
    const region = spec ? polygonMask(spec.polys || (spec.poly ? [spec.poly] : []), width, height) : null;
    const map = roofWeatherMap({ width, height, albedo: data, region, sheet: spec?.sheet === true, caps: spec?.caps === true });
    if (!map) return 0;
    const out = new Uint8ClampedArray(map.w * map.h * 4);
    const written = paintRoofWeather(map, data, out, { bucket });
    for (let y = 0; y < map.h; y++) {
        for (let x = 0; x < map.w; x++) {
            const o = (y * map.w + x) * 4;
            if (!out[o + 3]) continue;
            const i = ((y + map.top) * width + x + map.left) * 4;
            data[i] = out[o];
            data[i + 1] = out[o + 1];
            data[i + 2] = out[o + 2];
        }
    }
    return written;
}

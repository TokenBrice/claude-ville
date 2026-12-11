#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { ART_RAMPS as ramps } from '../../claudeville/src/config/artPalette.js';
import { TERRACE_ANCHORS, wallCourseStop } from '../../claudeville/src/presentation/character-mode/TerraceWallPattern.js';
import { spillContact, VILLAGE_SURFACES } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { SURFACE_FACE } from './bake-surface-channel.mjs';
import { nb3Detail, spriteChannels, weathered, writeSpriteChannels } from './bake-terrace-kit.mjs';

export const SPILLWAY_SPEC = { frames: 4, frameWidth: 64, frameHeight: 96, width: 256, height: 96, anchor: TERRACE_ANCHORS.spill, fps: 6 };

// The sluice: NB3-weathered ashlar cheeks (`nb3-terrace-spillway.png`, frame
// 0's grid, shared by every frame) either side of a falling sheet. The sheet's
// ribbons slide 3 rows a frame over a 12-row period, so frame 3 hands back to
// frame 0 without a seam; foam streaks ride fixed columns, the crest and the
// splash pool break white (the brightest snow stops held to a few
// texels, under the 5 % Tier-A share).
const RIBBON_PERIOD = 12;

function waterColor(dx, row, h, f) {
    const ribbon = (dx * dx + dx + row - f * 3 + 4 * RIBBON_PERIOD) % RIBBON_PERIOD;
    const streak = (dx * 7 + 3) % 5 === 0;
    if (row === 0 || h === 0) return (dx + f) % 5 === 0 ? ramps.snow[3] : (dx + f) % 3 === 0 ? ramps.snow[2] : ramps.shallowWater[2];
    if (row === 1) return (dx + f) % 4 === 0 ? ramps.snow[2] : ramps.shallowWater[2];
    if (streak && ribbon < 4) return ribbon < 2 ? ramps.snow[2] : ramps.snow[1];
    if (ribbon < 2) return ramps.shallowWater[2];
    if (ribbon < 5) return ramps.shallowWater[1];
    if (ribbon > 9) return ribbon === 11 ? ramps.deepWater[1] : ramps.deepWater[2];
    return ramps.shallowWater[0];
}

function spillway() {
    const art = spriteChannels(SPILLWAY_SPEC.width, SPILLWAY_SPEC.height);
    const nb3 = nb3Detail('nb3-terrace-spillway.png');
    const { lip, pool } = VILLAGE_SURFACES.spills[0]
        ? spillContact(VILLAGE_SURFACES.spills[0], VILLAGE_SURFACES)
        : { lip: { x: 176, y: 808 }, pool: { x: 176, y: 825 } };
    const head = pool.y - lip.y;
    const [cx, cy] = TERRACE_ANCHORS.spill;
    for (let f = 0; f < 4; f++) for (let dx = -16; dx < 16; dx++) {
        const x = f * 64 + cx + dx;
        const mx = cx + dx;
        // The Archive spring falls toward +tileY, across the sunlit SW face.
        const foot = cy + Math.floor(dx / 2);
        const cheek = dx < -9 || dx >= 9;
        for (let h = 0; h <= head; h++) {
            const row = head - h;
            const y = foot - h;
            // Warm-ink arris down each cheek's outer edge and along its foot.
            const arris = cheek && (dx === -16 || dx === 15 || h === 0);
            // (ashlar[0], the ramp's own warm ink: the spillway stays strictly on ART_RAMPS.)
            const color = arris ? ramps.ashlar[0] : cheek
                ? weathered(nb3, x, y, wallCourseStop(dx + pool.x, row, head + 1, false), { mx, my: y })
                : waterColor(dx, row, h, f);
            art.pixel(x, y, color, cheek ? 'stone' : 'water', SURFACE_FACE.left, h);
        }
        if (cheek) {
            const y = foot - head - 1;
            art.pixel(x, y, dx === -16 || dx === 15 ? ramps.ashlar[0] : weathered(nb3, x, y, 5, { mx, my: y }), 'stone', SURFACE_FACE.up, head);
        } else {
            for (let y = 1; y <= 3; y++) {
                if (y === 3 && ((dx + f) & 3) === 0) continue;
                const spray = (dx + f + y + 18) % 4;
                const color = y === 1 ? (spray === 0 ? ramps.snow[3] : ramps.snow[2]) : spray === 0 ? ramps.snow[2] : ramps.shallowWater[y === 2 ? 2 : 1];
                art.pixel(x - y, foot + y, color, 'water', SURFACE_FACE.up, 0);
            }
        }
    }
    return art;
}

export const bakeLagoonSpillwayPng = () => spillway().png;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    writeSpriteChannels([{ rel: 'prop.lagoonSpillway.png', ...spillway() }], process.argv.slice(2));
}

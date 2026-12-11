#!/usr/bin/env node
// The Village Gate's gatehouse and the east wall's sea tower, authored at art
// resolution (scale 1: one texel per world px) by an orthographic ray cast of
// a handful of solids in the town's own 2:1 projection.
//
// Every texel is a palette stop: the masonry is the landmarks' own ashlar
// (ART_RAMPS.ashlar, shared with the curtain wall), the roofs the Command
// dome's slate, the doors ART_RAMPS.timber and the CLAUDEVILLE entablature a
// recessed carved-stone panel (W1-D 1.9): the chrome's display capitals
// (Press Start 2P, 1 texel per font px) V-cut into the ashlar, each 2-px
// stroke an ashlar[0] inset shadow wall beside an ashlar[3] lit wall over a
// lit ashlar[8] lip, flanked by two domeSlate/trimGold heraldic shields. Light is the
// baked upper-left key: SW-facing faces lit, SE-facing faces in shade, tops
// lit, one ashlar stop per block (per-block jitter, a bevel row on each
// block's top, joints one stop down), hard cast shadows from the solids
// themselves, a 1-px ink outline on the outer silhouette, a crevice line
// wherever a nearer surface overlaps a farther one, and a joint line on a
// drum wherever the gatehouse's straight masonry runs into it flush (the
// inside corner, which has no depth step to outline). No ground is baked:
// the ground bake owns yards and contact.
//
// v0.76 Phase 2 (2A) — NB3 master: the ray cast above is the geometry and
// light authority (silhouette, occluder, emissive, ink, crevices); the
// masonry, slate, oak and moss texels then come from a tracked Nano Banana 3
// master painted over that very render (scripts/sprites/sources/
// nb3-civic-{gate,gate-doors,sea-tower}.png: same size, same alpha, every
// texel an ART_RAMPS stop of the procedural texel's own family, its low-
// frequency light matched to the ray cast). `applyMaster` refuses a master
// whose silhouette differs by one texel, and keeps the baker's own texel
// wherever the render is authoritative: the carved CLAUDEVILLE panel and its
// shields, window glass and frames, gold finials, the portcullis iron, any
// emissive texel, and every surface-v1 protectInk texel (ink outline and
// inset cuts, the rule of bake-photometric-surface.mjs), so the photometric
// .surface.png sidecars stay bit-exact. On the gatehouse and sea tower
// masonry the master is further harmonized to the curtain wall's value
// ladder (MASTER_HARMONY, wave A4): procedural joints keep their place, faces
// stay within a stop of the ray cast, the master's grain survives as tooling.
// The gate-door master (wave A4) is an NB3 oak-plank refinement quantized
// to timber / leafMarcescent / dirt / iron, its light anchored to the ray
// cast's own texel.
//
// Outputs (claudeville/assets/sprites/props/):
//   prop.villageGate.png            gatehouse: two round towers, the arch
//                                   block, its parapet and the carved
//                                   CLAUDEVILLE entablature
//   prop.villageGate.emissive.png   the towers' lamp-room glass (fixtures)
//   prop.villageGate.occluder.png   2.3 surface channel (R height, G strength,
//                                   B face*64 + min(63, round(h / 4)))
//   prop.villageGateDoors.png       2-frame strip: doors shut, doors open
//   prop.villageGateDoors.occluder.png
//   prop.villageWallSeaTower.png    (+ .emissive.png, .occluder.png)
//
// Usage:
//   node scripts/sprites/bake-village-gate.mjs            write the PNGs
//   node scripts/sprites/bake-village-gate.mjs --check    verify on-disk bytes
//   node scripts/sprites/bake-village-gate.mjs --preview <dir>   4x previews
//   --no-master   skip the NB3 master (the procedural base it was painted on)
// The printed geometry (width, height, anchor, frame size) is what
// manifest.yaml declares for each id.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hexToRgb as hex } from './lib/color.mjs';
import { encodePng, readPng, resizeNearest } from './lib/png.mjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { VILLAGE_GATE_GEOMETRY, SEA_TOWER_GEOMETRY } from '../../claudeville/src/config/townPlan.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PROPS = join(repoRoot, 'claudeville/assets/sprites/props');
const SOURCES = join(repoRoot, 'scripts/sprites/sources');

// ---------------------------------------------------------------- palette
const ASHLAR = ART_RAMPS.ashlar.map(hex);
const INK = ASHLAR[0];
const CREVICE = ASHLAR[1];
// The Command dome's slate, dark -> light (joint, shade, body, lit, glint).
const SLATE = ART_RAMPS.domeSlate.map(hex);
const TIMBER = ART_RAMPS.timber.map(hex);
const GOLD = ART_RAMPS.trimGold.map(hex);
const MOSS = [...ART_RAMPS.grass.slice(0, 3), ...ART_RAMPS.foliage.slice(1, 4)].map(hex);
const GLASS = [hex(ART_RAMPS.slate[1]), hex(ART_RAMPS.slate[3])];
const EMIT = ART_RAMPS.emissive.map(hex);
const IRON = [hex(ART_RAMPS.slate[0]), hex(ART_RAMPS.stone[1]), hex(ART_RAMPS.stone[2])];
const SEAWEED = [hex(ART_RAMPS.foliage[0]), hex(ART_RAMPS.foliage[1])];
const EMIT_ALPHA = 160;

// ------------------------------------------------------------- projection
// Tiles X, Y (tileX, tileY), Z world px up. Screen: sx = 32 (X - Y),
// sy = 16 (X + Y) - Z. The solids live in true units (a 2:1 dimetric camera
// at 30 degrees): a tile is 32 * sqrt(2) long, a Z px 2 / sqrt(3).
const TU = 32 * Math.SQRT2;
const ZU = 2 / Math.sqrt(3);
// Toward the camera per unit of s = X + Y along a pixel's ray.
const RAY = [TU / 2, TU / 2, 16 * ZU];
const RAY_LEN = Math.hypot(...RAY);
// Upper-left key: from screen-left (world -X +Y) and above.
const KEY = (() => { const v = [-0.55, 1, 1.05]; const l = Math.hypot(...v); return v.map((c) => c / l); })();

const hash = (a, b = 0, c = 0) => {
    let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

// ------------------------------------------------------------------- SDFs
// All in true units; p = [x, y, z].
const len2 = (x, y) => Math.hypot(x, y);
function sdBox(p, c, h) {
    const qx = Math.abs(p[0] - c[0]) - h[0];
    const qy = Math.abs(p[1] - c[1]) - h[1];
    const qz = Math.abs(p[2] - c[2]) - h[2];
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
}
function sdCyl(p, cx, cy, r, z0, z1) {
    const d0 = len2(p[0] - cx, p[1] - cy) - r;
    const hz = (z1 - z0) / 2;
    const d1 = Math.abs(p[2] - (z0 + hz)) - hz;
    return Math.min(Math.max(d0, d1), 0) + Math.hypot(Math.max(d0, 0), Math.max(d1, 0));
}
// Capped cone: radius r0 at z0, r1 at z1 (iq's sdCappedCone).
function sdCone(p, cx, cy, r0, z0, z1, r1 = 0) {
    const h = (z1 - z0) / 2;
    const qx = len2(p[0] - cx, p[1] - cy);
    const qy = p[2] - (z0 + h);
    const k1x = r1; const k1y = h;
    const k2x = r1 - r0; const k2y = 2 * h;
    const cax = qx - Math.min(qx, qy < 0 ? r0 : r1);
    const cay = Math.abs(qy) - h;
    const t = Math.max(0, Math.min(1, ((k1x - qx) * k2x + (k1y - qy) * k2y) / (k2x * k2x + k2y * k2y)));
    const cbx = qx - k1x + k2x * t;
    const cby = qy - k1y + k2y * t;
    const s = cbx < 0 && cay < 0 ? -1 : 1;
    return s * Math.sqrt(Math.min(cax * cax + cay * cay, cbx * cbx + cby * cby));
}
function sdSphere(p, c, r) { return Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) - r; }
function sdEllipsoid(p, c, r) {
    const x = (p[0] - c[0]) / r[0]; const y = (p[1] - c[1]) / r[1]; const z = (p[2] - c[2]) / r[2];
    const k0 = Math.hypot(x, y, z);
    const k1 = Math.hypot(x / r[0], y / r[1], z / r[2]);
    return k1 > 0 ? (k0 * (k0 - 1)) / k1 : -Math.min(...r);
}
// Pointed arch opening in the wall plane (x along the wall, z up; true
// units), extruded through y in [y0, y1]: jambs at |x| = w below the spring,
// two arcs of radius R = rise * w meeting at the apex.
function sdArch2(x, z, w, spring, rise) {
    const R = rise * w;
    const rect = Math.max(Math.abs(x) - w, z - spring);
    const dl = Math.hypot(x - (R - w), z - spring) - R;
    const dr = Math.hypot(x + (R - w), z - spring) - R;
    // The arcs reach below the spring so the two parts overlap: a union's
    // min() reads 0 on a shared boundary, which the ray would stop at.
    const pointed = Math.max(Math.max(dl, dr), spring - 6 - z);
    return Math.min(rect, pointed);
}

// World (tiles, px) <-> true units.
const T = (X, Y, Z) => [X * TU, Y * TU, Z * ZU];

// ---------------------------------------------------------------- solids
// A solid: { id, kind, sdf(p), ...paint params }. The painter picks the
// solid nearest the hit and paints by its kind. `gatehouse` and `drum` mark
// the two masonry masses whose flush meeting takes a joint line.
function gatehouseSolids(G, { doors = null } = {}) {
    const s = [];
    const Yf = G.blockHalfDepth;
    const [xw, xe] = G.towerX;
    const bx = (xw + xe) / 2;
    const bh = (xe - xw) / 2;
    const arch = (p) => sdArch2(p[0], p[2], G.archHalfWidth * TU, G.archSpring * ZU, G.archRise);
    const archCut = (p, d) => Math.max(d, -Math.max(arch(p), Math.abs(p[1]) - (Yf + 0.3) * TU));
    // The arch block, its battered plinth and the string course.
    s.push({ id: 'block', kind: 'ashlar', gatehouse: true, plane: true, z0: G.plinthTop, course: 6,
        sdf: (p) => archCut(p, sdBox(p, T(bx, 0, G.blockTop / 2), [bh * TU, Yf * TU, (G.blockTop / 2) * ZU])) });
    s.push({ id: 'plinth', kind: 'ashlar', gatehouse: true, plane: true, z0: 0, course: 5, plinth: true,
        sdf: (p) => archCut(p, sdBox(p, T(bx, 0, G.plinthTop / 2), [bh * TU, (Yf + G.plinthOut) * TU, (G.plinthTop / 2) * ZU])) });
    s.push({ id: 'string', kind: 'band', gatehouse: true, band: G.stringZ,
        sdf: (p) => sdBox(p, T(bx, 0, (G.stringZ[0] + G.stringZ[1]) / 2), [bh * TU, (Yf + G.stringOut) * TU, ((G.stringZ[1] - G.stringZ[0]) / 2) * ZU]) });
    // Parapet: merlons on the outer lip, a low rail on the inner one.
    const mw = G.merlon.width / 32;
    const cw = G.merlon.gap / 32;
    const md = G.merlon.depth / 32;
    const mz0 = G.blockTop;
    const mz1 = G.blockTop + G.merlon.height;
    const merlonAt = (x) => {
        const period = mw + cw;
        const k = Math.round(x / period);
        return { k, cx: k * period };
    };
    s.push({ id: 'merlons', kind: 'merlon', gatehouse: true,
        sdf: (p) => {
            const X = p[0] / TU;
            const { cx } = merlonAt(X);
            const box = sdBox(p, T(cx, Yf - md / 2, (mz0 + mz1) / 2), [(mw / 2) * TU, (md / 2) * TU, ((mz1 - mz0) / 2) * ZU]);
            return Math.max(box, Math.abs(p[0] - bx * TU) - (bh - 0.2) * TU);
        } });
    s.push({ id: 'rail', kind: 'merlon', gatehouse: true,
        sdf: (p) => sdBox(p, T(bx, -Yf + md / 2, mz0 + G.railHeight / 2), [(bh - 0.2) * TU, (md / 2) * TU, (G.railHeight / 2) * ZU]) });
    // Raised portcullis: its teeth hang in the arch head.
    s.push({ id: 'portcullis', kind: 'iron',
        sdf: (p) => {
            const inArch = arch(p);
            const slab = Math.abs(p[1] - (Yf - 0.08) * TU) - 0.02 * TU;
            const low = G.portcullisBottom * ZU - p[2];
            return Math.max(slab, Math.max(inArch, low));
        } });
    for (const [k, cx] of G.towerX.entries()) {
        const side = k ? 1 : -1;
        const r = G.towerR;
        s.push({ id: `tower${side}`, kind: 'ashlar', drum: true, cyl: { cx, cy: 0, r }, z0: G.plinthTop, course: 6, windows: G.towerWindows,
            sdf: (p) => sdCyl(p, cx * TU, 0, r * TU, G.plinthTop * ZU, G.corbelZ[1] * ZU) });
        s.push({ id: `towerPlinth${side}`, kind: 'ashlar', drum: true, cyl: { cx, cy: 0, r: r + G.plinthOut }, z0: 0, course: 5, plinth: true,
            sdf: (p) => Math.min(
                sdCyl(p, cx * TU, 0, (r + G.plinthOut) * TU, 0, (G.plinthTop / 2) * ZU),
                sdCyl(p, cx * TU, 0, (r + G.plinthOut / 2) * TU, 0, G.plinthTop * ZU)) });
        // Corbels under the machicolation ring.
        const corbels = G.corbels;
        s.push({ id: `corbels${side}`, kind: 'corbel', drum: true, cyl: { cx, cy: 0, r: r + G.ringOut },
            sdf: (p) => {
                const ang = Math.atan2(p[1], p[0] - cx * TU);
                const per = (Math.PI * 2) / corbels;
                const a = ((ang % per) + per) % per - per / 2;
                const arc = Math.abs(a) * (r + G.ringOut) * TU - 0.045 * TU;
                const ring = sdCyl(p, cx * TU, 0, (r + G.ringOut) * TU, G.corbelZ[0] * ZU, G.corbelZ[1] * ZU);
                return Math.max(ring, arc);
            } });
        s.push({ id: `ring${side}`, kind: 'band', drum: true, band: [G.corbelZ[1], G.ringTop], cyl: { cx, cy: 0, r: r + G.ringOut },
            sdf: (p) => sdCyl(p, cx * TU, 0, (r + G.ringOut) * TU, G.corbelZ[1] * ZU, G.ringTop * ZU) });
        s.push({ id: `roof${side}`, kind: 'roof', cone: { cx, cy: 0, r0: r + G.eaveOut, z0: G.ringTop, z1: G.roofApex },
            sdf: (p) => sdCone(p, cx * TU, 0, (r + G.eaveOut) * TU, G.ringTop * ZU, G.roofApex * ZU) });
        s.push({ id: `finial${side}`, kind: 'gold',
            sdf: (p) => Math.min(
                sdCyl(p, cx * TU, 0, 0.022 * TU, (G.roofApex - 6) * ZU, (G.roofApex + 9) * ZU),
                sdSphere(p, T(cx, 0, G.roofApex + 5), 0.055 * TU)) });
    }
    if (doors) {
        const w = G.archHalfWidth;
        const y = G.doorY;
        const th = 0.035;
        if (doors === 'shut') {
            s.push({ id: 'doors', kind: 'door', door: true,
                sdf: (p) => Math.max(sdBox(p, T(0, y, 40), [w * TU, th * TU, 40 * ZU]), arch(p)) });
        } else {
            for (const side of [-1, 1]) {
                const hx = side * (w - th);
                // Swung in and folded flat against the passage's side walls:
                // no leaf reaches past the block's back face, so the way
                // through stays open to the eye.
                const yf = G.blockHalfDepth - 0.02;
                s.push({ id: `door${side}`, kind: 'door', door: true, open: side,
                    sdf: (p) => Math.max(sdBox(p, T(hx, 0, 40), [th * TU, yf * TU, 40 * ZU]), arch(p)) });
            }
        }
    }
    return s;
}

function seaTowerSolids(S) {
    const s = [];
    const r = S.towerR;
    s.push({ id: 'tower', kind: 'ashlar', cyl: { cx: 0, cy: 0, r }, z0: S.plinthTop, course: 6, windows: S.windows,
        sdf: (p) => sdCyl(p, 0, 0, r * TU, S.plinthTop * ZU, S.corbelZ[1] * ZU) });
    s.push({ id: 'towerPlinth', kind: 'ashlar', cyl: { cx: 0, cy: 0, r: r + S.plinthOut }, z0: 0, course: 5, plinth: true,
        sdf: (p) => Math.min(
            sdCyl(p, 0, 0, (r + S.plinthOut) * TU, 0, (S.plinthTop / 2) * ZU),
            sdCyl(p, 0, 0, (r + S.plinthOut / 2) * TU, 0, S.plinthTop * ZU)) });
    s.push({ id: 'corbels', kind: 'corbel', cyl: { cx: 0, cy: 0, r: r + S.ringOut },
        sdf: (p) => {
            const ang = Math.atan2(p[1], p[0]);
            const per = (Math.PI * 2) / S.corbels;
            const a = ((ang % per) + per) % per - per / 2;
            const arc = Math.abs(a) * (r + S.ringOut) * TU - 0.045 * TU;
            return Math.max(sdCyl(p, 0, 0, (r + S.ringOut) * TU, S.corbelZ[0] * ZU, S.corbelZ[1] * ZU), arc);
        } });
    // The gallery: a crenellated ring round the lamp room.
    s.push({ id: 'gallery', kind: 'band', band: [S.corbelZ[1], S.galleryFloor], cyl: { cx: 0, cy: 0, r: r + S.ringOut },
        sdf: (p) => sdCyl(p, 0, 0, (r + S.ringOut) * TU, S.corbelZ[1] * ZU, S.galleryFloor * ZU) });
    s.push({ id: 'galleryMerlons', kind: 'merlon', cyl: { cx: 0, cy: 0, r: r + S.ringOut },
        sdf: (p) => {
            const ang = Math.atan2(p[1], p[0]);
            const per = (Math.PI * 2) / S.merlons;
            const a = ((ang % per) + per) % per - per / 2;
            const arc = Math.abs(a) * (r + S.ringOut) * TU - (S.merlonShare * per / 2) * (r + S.ringOut) * TU;
            const shell = Math.max(sdCyl(p, 0, 0, (r + S.ringOut) * TU, S.galleryFloor * ZU, (S.galleryFloor + S.merlonHeight) * ZU),
                -(len2(p[0], p[1]) - (r + S.ringOut - 0.07) * TU));
            return Math.max(shell, arc);
        } });
    // Lamp room: a narrower drum glazed all round.
    s.push({ id: 'lamproom', kind: 'ashlar', cyl: { cx: 0, cy: 0, r: S.lampR }, z0: S.galleryFloor, course: 6, lamp: S.lampWindows,
        sdf: (p) => sdCyl(p, 0, 0, S.lampR * TU, S.galleryFloor * ZU, S.eaveZ * ZU) });
    s.push({ id: 'roof', kind: 'roof', cone: { cx: 0, cy: 0, r0: S.lampR + S.eaveOut, z0: S.eaveZ, z1: S.roofApex },
        sdf: (p) => sdCone(p, 0, 0, (S.lampR + S.eaveOut) * TU, S.eaveZ * ZU, S.roofApex * ZU) });
    s.push({ id: 'finial', kind: 'gold',
        sdf: (p) => Math.min(
            sdCyl(p, 0, 0, 0.022 * TU, (S.roofApex - 6) * ZU, (S.roofApex + 10) * ZU),
            sdSphere(p, T(0, 0, S.roofApex + 6), 0.06 * TU)) });
    // The rock the tower stands on, half in the sea.
    for (const [i, rock] of S.rocks.entries()) {
        s.push({ id: `rock${i}`, kind: 'rock', rock: i,
            // A faceted boulder: its ellipsoid cut by seven planes (sky-facing
            // mostly), so the key lands on flat facets, not a smooth dome.
            sdf: (() => {
                const c = T(rock.x, rock.y, rock.z);
                const planes = Array.from({ length: 7 }, (_, k) => {
                    const az = hash(i, k, 3) * Math.PI * 2;
                    const el = 0.15 + hash(i, k, 5) * 1.1;
                    const nx = Math.cos(az) * Math.cos(el);
                    const ny = Math.sin(az) * Math.cos(el);
                    const nz = Math.sin(el);
                    // Offset: the ellipsoid's support along n, pulled in.
                    const sup = Math.hypot(nx * rock.rx * TU, ny * rock.ry * TU, nz * rock.rz * ZU);
                    return [nx, ny, nz, sup * (0.72 + hash(i, k, 7) * 0.18)];
                });
                return (p) => {
                    let d = sdEllipsoid(p, c, [rock.rx * TU, rock.ry * TU, rock.rz * ZU]);
                    for (const [nx, ny, nz, off] of planes) d = Math.max(d, (p[0] - c[0]) * nx + (p[1] - c[1]) * ny + (p[2] - c[2]) * nz - off);
                    return Math.max(d, -p[2]);
                };
            })() });
    }
    return s;
}

// ------------------------------------------------------------- ray cast
function sceneSdf(solids, p) {
    let d = Infinity;
    for (const solid of solids) d = Math.min(d, solid.sdf(p));
    return d;
}
function nearestSolid(solids, p) {
    let best = null;
    let bd = Infinity;
    for (const solid of solids) {
        const d = Math.abs(solid.sdf(p));
        if (d < bd) { bd = d; best = solid; }
    }
    return best;
}
function normalAt(solid, p) {
    const e = 0.05;
    const f = (dx, dy, dz) => solid.sdf([p[0] + dx, p[1] + dy, p[2] + dz]);
    const n = [f(e, 0, 0) - f(-e, 0, 0), f(0, e, 0) - f(0, -e, 0), f(0, 0, e) - f(0, 0, -e)];
    const l = Math.hypot(...n) || 1;
    return n.map((c) => c / l);
}
// First hit along the pixel's ray from the camera: s from high to low.
function castPixel(solids, sx, sy, zTop) {
    const a = sx / 32;
    let s = (zTop + sy) / 16;
    const sEnd = (sy - 12) / 16;
    for (let i = 0; i < 600 && s > sEnd; i++) {
        const X = (s + a) / 2;
        const Y = (s - a) / 2;
        const Z = 16 * s - sy;
        const p = [X * TU, Y * TU, Z * ZU];
        const d = sceneSdf(solids, p);
        if (d < 0.02) return { s, X, Y, Z, p };
        // 0.7: the rocks' lumps make their field steeper than a distance.
        s -= Math.max(0.004, (0.7 * d) / RAY_LEN);
    }
    return null;
}
function inShadow(solids, p, n) {
    let t = 0.8;
    for (let i = 0; i < 120 && t < 260; i++) {
        const q = [p[0] + n[0] * 0.35 + KEY[0] * t, p[1] + n[1] * 0.35 + KEY[1] * t, p[2] + n[2] * 0.35 + KEY[2] * t];
        if (q[2] > 400) return false;
        const d = sceneSdf(solids, q);
        if (d < 0.05) return true;
        t += Math.max(0.25, d);
    }
    return false;
}

// -------------------------------------------------------------- painting
const clampIdx = (i, lo, hi) => Math.max(lo, Math.min(hi, i));
function lambert(n) { return Math.max(0, n[0] * KEY[0] + n[1] * KEY[1] + n[2] * KEY[2]); }
// Ashlar stop for a wall normal, the curtain's mapping (VillageWall): the
// SW face 5, turning through 4 at the camera to 3 on the SE face and 2 on
// a drum's far edge.
function wallStop(n) {
    const b = Math.min(1, lambert(n) / 0.62);
    if (n[2] < 0.5 && (n[0] - n[1]) / Math.SQRT2 > 0.88) return 2;
    return 3 + Math.round(b * 2);
}

// Coursed blocks along u (px) and z (px). Returns { course, block, u0, u1, row, joint }.
function blockAt(u, z, z0, courseH, seed) {
    const course = Math.floor((z - z0) / courseH);
    const row = (z - z0) - course * courseH; // 0 = bottom row
    const cell = 13;
    const off = hash(course, seed, 11) * cell;
    let k = Math.floor((u - off) / cell);
    const edge = (j) => off + j * cell + Math.round((hash(course, j, seed) - 0.5) * 7);
    if (u < edge(k)) k -= 1;
    else if (u >= edge(k + 1)) k += 1;
    const u0 = edge(k);
    const u1 = edge(k + 1);
    return { course, block: k, u0, u1, row, joint: row < 1 || u - u0 < 1 };
}

// Set by the ashlar/band painters on a procedural mortar texel (a block or
// flag joint, a band's shadowed underside): `applyMaster` keeps it.
let paintJoint = false;
function paintAshlar(solid, hit, n, sx, ctx) {
    const { Z } = hit;
    let u;
    let blockNormal = n;
    if (solid.cyl) {
        const ang = Math.atan2(hit.Y - solid.cyl.cy, hit.X - solid.cyl.cx);
        u = ang * solid.cyl.r * TU;
        const b = blockAt(u, Z, solid.z0, solid.course, solid.id.length * 7 + (solid.cyl.cx > 0 ? 3 : 0));
        const mid = ((b.u0 + b.u1) / 2) / (solid.cyl.r * TU);
        blockNormal = [Math.cos(mid), Math.sin(mid), 0];
    } else {
        u = sx + (n[0] > 0.5 ? 400 : 0);
    }
    const top = n[2] > 0.7;
    if (top) {
        // A plinth's ledge is the lit lip; a walk or merlon top lies in
        // flags lit by the key, joints every 9 px.
        if (solid.plinth) return ASHLAR[8];
        const f = blockAt(sx + 2 * (hit.X + hit.Y) * 16, hit.Y * 64, 0, 9, 5);
        let stop = 8 - (hash(f.course, f.block, 3) < 0.4 ? 1 : 0);
        if (f.joint) { stop = 6; paintJoint = true; }
        return mossy(ASHLAR[stop], hit, sx, 0.2);
    }
    const b = blockAt(u, Z, solid.z0, solid.course, solid.id.length * 7 + (solid.cyl?.cx > 0 ? 3 : 0));
    const base = wallStop(blockNormal);
    let stop = base;
    const j = hash(b.course, b.block, 29);
    if (j < 0.15) stop -= 1; else if (j > 0.85) stop += 1;
    stop = solid.plinth ? clampIdx(base - 1, 3, 4) : clampIdx(stop, 2, 6);
    let px;
    if (b.joint) paintJoint = true;
    if (b.joint) px = ASHLAR[solid.plinth ? 2 : clampIdx(stop >= 4 ? stop - 2 : stop - 1, 1, 4)];
    else if (b.row >= solid.course - 1 && hash(b.course, b.block, 37) < 0.5) px = ASHLAR[stop + 1];
    else px = ASHLAR[stop];
    // Weathering: a few blocks carry a crevice speck.
    if (!b.joint && hash(b.course, b.block, 71) < 0.08 && hash(Math.floor(u), Math.floor(Z), 5) < 0.18) px = ASHLAR[clampIdx(stop - 2, 1, 4)];
    // Moss creeps up the plinth and the lowest courses' joints.
    const mossReach = solid.plinth ? 0.32 : Z < solid.z0 + 8 ? 0.12 : 0;
    if (mossReach) px = mossy(px, hit, sx, mossReach, b.joint);
    return px;
}

// Moss in clumps (4 x 3 px cells), lit on its upper rows.
function mossy(px, hit, sx, reach, joint = false) {
    const cx = Math.floor(sx / 4);
    const cz = Math.floor(hit.Z / 3);
    if (hash(cx, cz, 91) >= reach * (joint ? 1.3 : 1)) return px;
    const fx = Math.floor(sx);
    const fz = Math.floor(hit.Z);
    // Ragged clump edge.
    const edge = fx - cx * 4 === 0 || fx - cx * 4 === 3;
    if (edge && hash(fx, fz, 17) < 0.5) return px;
    const top = fz - cz * 3 === 2;
    return MOSS[top ? 2 : hash(fx, fz, 23) < 0.5 ? 1 : 0];
}

// A string course or ring: its top row the lit lip, its bottom row the
// shadow under the projection.
function paintBand(solid, hit, n) {
    if (n[2] > 0.7) return ASHLAR[8];
    const stop = wallStop(n);
    const [z0, z1] = solid.band;
    if (hit.Z >= z1 - 1) return ASHLAR[stop >= 4 ? 8 : stop + 2];
    if (hit.Z < z0 + 1) { paintJoint = true; return ASHLAR[clampIdx(stop - 2, 1, 5)]; }
    return ASHLAR[clampIdx(stop + 1, 3, 8)];
}

function paintRoof(solid, hit, n) {
    const { cx, cy, r0, z0, z1 } = solid.cone;
    const ang = Math.atan2(hit.Y - cy, hit.X - cx);
    const t = (hit.Z - z0) / (z1 - z0); // 0 eave -> 1 apex
    const courseH = 4;
    const course = Math.floor((hit.Z - z0) / courseH);
    const row = (hit.Z - z0) - course * courseH;
    const radius = Math.max(0.05, r0 * (1 - t));
    const u = ang * radius * TU;
    const tile = 6;
    const off = (course % 2) * (tile / 2);
    const k = Math.floor((u + off) / tile);
    const du = (u + off) - k * tile;
    const l = lambert(n);
    let stop = clampIdx(1 + Math.round((l / 0.75) * 3.2), 1, 4);
    const j = hash(course, k, 41);
    if (j < 0.18) stop -= 1; else if (j > 0.88) stop += 1;
    stop = clampIdx(stop, 1, 4);
    // Scalloped lower lip of each course, a joint between slates.
    if (row < 1 || (du < 1 && row < courseH - 1)) return SLATE[clampIdx(stop - 2, 0, 2)];
    if (row >= courseH - 1 && stop >= 3) return SLATE[Math.min(5, stop + 1)];
    return SLATE[stop];
}

function paintGold(n) {
    const l = lambert(n);
    return GOLD[l > 0.55 ? 3 : l > 0.25 ? 2 : l > 0.05 ? 1 : 0];
}

// Sea rock: faceted by the key in 3-px cells (lit tops 6-7, flanks 3-5),
// a wet dark band and weed at the waterline, lichen on the lit tops.
function paintRock(solid, hit, n, sx) {
    const l = lambert(n);
    let stop = clampIdx(2 + Math.round((l / 0.7) * 4), 2, 6);
    const facet = hash(Math.floor(sx / 3), Math.floor(hit.Z / 3), 31 + solid.rock);
    if (facet < 0.2) stop -= 1; else if (facet > 0.85) stop += 1;
    stop = clampIdx(stop, 2, 7);
    if (hit.Z < 1.5) return hash(Math.floor(sx / 2), 7, solid.rock) < 0.5 ? SEAWEED[0] : ASHLAR[2];
    if (hit.Z < 3) return hash(Math.floor(sx / 3), 9, solid.rock) < 0.4 ? SEAWEED[1] : ASHLAR[clampIdx(stop - 2, 2, 4)];
    if (n[2] > 0.55 && hash(Math.floor(sx / 2), Math.floor(hit.Z / 2), 3 + solid.rock) < 0.18) return MOSS[4];
    return ASHLAR[stop];
}

function paintIron(hit, sx) {
    // A lattice: bars every 5 px, rails every 6 px; points at the bottom.
    const bar = ((Math.floor(sx) % 5) + 5) % 5 === 0;
    const rail = Math.floor(hit.Z) % 6 === 0;
    if (bar || rail) return IRON[bar && rail ? 2 : 1];
    return null; // open: see through
}

// Door leaves: vertical planks (4 px), two iron straps with studs, the
// meeting seam and a ring pull either side of it; an open leaf shows its
// edge-on face in shade.
function paintDoor(solid, hit, n, sx) {
    const l = lambert(n);
    let stop = clampIdx(1 + Math.round((l / 0.6) * 2), 1, 3);
    if (solid.open) stop = solid.open < 0 ? 2 : 1;
    const col = ((Math.floor(sx) % 4) + 4) % 4;
    const z = Math.floor(hit.Z);
    if (!solid.open && Math.abs(hit.X) < 0.025) return TIMBER[0];
    if (z === 11 || z === 35) return col === 2 ? IRON[2] : IRON[1];
    if (z === 10 || z === 34) return IRON[0];
    if (!solid.open && z === 23 && Math.abs(Math.abs(hit.X) - 0.07) < 0.03) return IRON[2];
    if (col === 0) return TIMBER[Math.max(0, stop - 1)];
    if (col === 1 && stop < 3) return TIMBER[stop + 1];
    return TIMBER[stop];
}

// Arch dressing on the block's face: voussoirs round the head, quoined
// jambs, the sign plaque. Returns a colour or null (plain ashlar).
// The carved panel and the shields set `archKeep`: their texels stay the
// baker's own (the NB3 master never repaints the lettering).
let archKeep = false;
function paintArchFace(G, hit, n, sx, sy, glyphs) {
    archKeep = false;
    if (n[1] < 0.9) return null;
    const x = hit.X * TU;
    const z = hit.Z * ZU;
    const w = G.archHalfWidth * TU;
    const d = sdArch2(x, z, w, G.archSpring * ZU, G.archRise);
    const ring = G.voussoirDepth * ZU;
    const ref = wallStop(n);
    if (d > 0 && d < ring && hit.Z > G.archSpring - 1) {
        // Voussoirs: radial joints about the arch's centre line.
        const ang = Math.atan2(z - G.archSpring * ZU, x);
        const k = Math.round(ang / (Math.PI / G.voussoirs));
        const key = k === Math.round(G.voussoirs / 2);
        const dang = Math.abs(ang - k * (Math.PI / G.voussoirs)) * Math.hypot(x, z - G.archSpring * ZU);
        if (dang > (Math.PI / G.voussoirs) * Math.hypot(x, z - G.archSpring * ZU) / 2 - 1.1) return ASHLAR[ref - 2];
        if (d > ring - 1.2) return ASHLAR[ref - 2];
        if (d < 1.2) return ASHLAR[1];
        return ASHLAR[clampIdx(ref + (key ? 2 : 1), 2, 8)];
    }
    if (d > 0 && d < ring - 2 && hit.Z <= G.archSpring - 1) {
        // Quoins: long and short blocks up each jamb.
        const course = Math.floor((hit.Z - G.plinthTop) / 6);
        const reach = course % 2 ? ring - 2 : ring * 0.6;
        if (d > reach) return null;
        const row = (hit.Z - G.plinthTop) - course * 6;
        if (row < 1 || d > reach - 1.2) return ASHLAR[ref - 2];
        if (d < 1.2) return ASHLAR[1];
        return ASHLAR[clampIdx(ref + 1, 2, 8)];
    }
    // The carved entablature, centred on the block's face over the arch: a
    // recessed panel of smooth dressed stone (ashlar[5]) in the wall (it
    // steps down the 2:1 slope with the courses) under a 1-px moulding, lit
    // on its top and left lips, its reveal in shade along the inner top and
    // left and lit along the inner bottom and right. Each letter stands
    // upright in its own CARVED_CELL-px cell, the cell dropping with the
    // panel, so no stroke is ever sheared; each 2-px stroke is V-cut: its
    // left wall the cut's inset shadow (ashlar[0]), its right wall ashlar[3],
    // a lit lip under it (ashlar[8]) and beside it (ashlar[7]). A heraldic
    // shield hangs either side, upright in its own cell (SHIELD_ROWS).
    const P = G.sign;
    const Yp = 32 * G.blockHalfDepth;
    const faceX = Math.floor(sx) + Math.round(Yp); // px from the arch's centre line
    const halfW = Math.ceil(glyphs.width / 2) + 3;
    const py = Math.floor(sy);
    const H = P.z1 - P.z0;
    // A cell's top row (screen y) for a cell centred at face column `centre`.
    const cellTop = (centre) => Math.floor((centre - Yp) / 2 + Yp - P.z1);
    if (faceX >= -halfW && faceX <= halfW && hit.Z >= P.z0 && hit.Z < P.z1) {
        archKeep = true;
        const gx = faceX + halfW;
        const gz = Math.floor(P.z1 - hit.Z); // rows from the panel top
        const W = halfW * 2;
        if (gz === 0 || gx === 0) return ASHLAR[8];
        if (gz === H - 1 || gx === W) return ASHLAR[2];
        if (gz === 1 || gx === 1) return ASHLAR[3];
        if (gz === H - 2 || gx === W - 1) return ASHLAR[7];
        const runLeft = -glyphs.inkLeft - Math.floor(glyphs.width / 2);
        const letterAt = (fx, ry) => {
            const runCol = fx - runLeft;
            const k = Math.floor(runCol / CARVED_CELL);
            const rows = glyphs.letters[k];
            if (!rows) return false;
            const col = runCol - CARVED_CELL * k;
            const centre = runLeft + CARVED_CELL * k + Math.floor(CARVED_CELL / 2);
            const row = ry - (cellTop(centre) + P.textTop);
            return row >= 0 && row < rows.length && col >= 0 && col < rows[row].length && rows[row][col];
        };
        // V-cut: a stroke's left wall lies in the cut's shadow, its right
        // wall takes the key; the field lip under it and right of it is lit.
        if (letterAt(faceX, py)) return letterAt(faceX - 1, py) ? ASHLAR[3] : ASHLAR[0];
        if (letterAt(faceX, py - 1)) return ASHLAR[8];
        if (letterAt(faceX - 1, py)) return ASHLAR[7];
        return ASHLAR[5];
    }
    // The shields: centred SHIELD_GAP px beyond either end of the panel.
    for (const side of [-1, 1]) {
        const centre = side * (halfW + SHIELD_GAP + Math.floor(SHIELD_W / 2));
        const col = faceX - (centre - Math.floor(SHIELD_W / 2));
        if (col < 0 || col >= SHIELD_W) continue;
        const row = py - (cellTop(centre) + 1);
        if (row < 0 || row >= SHIELD_ROWS.length) continue;
        const code = SHIELD_ROWS[row][col];
        if (code === '.') continue;
        archKeep = true;
        return SHIELD_COLOURS[code];
    }
    return null;
}

// Tower windows on a cylinder: returns { albedo, emit } or null.
function paintWindow(solid, hit, n) {
    const list = solid.windows || solid.lamp;
    if (!list || !solid.cyl) return null;
    const ang = Math.atan2(hit.Y - solid.cyl.cy, hit.X - solid.cyl.cx);
    const u = ang * solid.cyl.r * TU;
    for (const win of list) {
        const cu = win.angle * solid.cyl.r * TU;
        const du = u - cu;
        const half = win.width / 2;
        const top = win.z1 - (Math.abs(du) > half - 1.5 ? 0 : 0);
        // Pointed head: the top shrinks toward the edges.
        const headZ = win.z1 - Math.max(0, Math.abs(du)) * (win.pointed ? 1 : 0);
        if (Math.abs(du) > half + 1 || hit.Z < win.z0 - 1 || hit.Z > headZ + 1) continue;
        void top;
        const inside = Math.abs(du) <= half - 1 && hit.Z >= win.z0 && hit.Z <= headZ - 1;
        if (!inside) return { albedo: ASHLAR[1], emit: null, frame: true };
        if (!win.lit) return { albedo: ASHLAR[0], emit: null };
        const rim = Math.abs(du) > half - 2 || hit.Z < win.z0 + 1 || hit.Z > headZ - 2;
        const glint = du < -half + 2.5 && hit.Z > headZ - 3.5;
        const albedo = glint ? GLASS[1] : GLASS[0];
        const core = Math.abs(du) < 1 && hit.Z < win.z0 + 3;
        const emit = rim ? EMIT[0] : core ? EMIT[2] : EMIT[1];
        return { albedo, emit };
    }
    return null;
}

// ------------------------------------------------------------ rendering
function render(solids, { width, height, ax, ay, zTop, glyphs, gate, onlyDoors = false }) {
    const n = width * height;
    const albedo = new Uint8ClampedArray(n * 4);
    const emit = new Uint8ClampedArray(n * 4);
    const occ = new Uint8ClampedArray(n * 4);
    const depth = new Float32Array(n).fill(-Infinity);
    const ids = new Int16Array(n).fill(-1);
    const heights = new Float32Array(n);
    const covered = new Uint8Array(n);
    // 1 where the procedural texel is kept over the NB3 master: the carved
    // panel and shields, window glass and frames, gold, the portcullis iron.
    const keep = new Uint8Array(n);
    // 1 on a procedural mortar line or crevice: the master never moves it.
    const joint = new Uint8Array(n);
    for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
            const sx = px - ax + 0.5;
            const sy = py - ay + 0.5;
            let hit = castPixel(solids, sx, sy, zTop);
            let solid = hit ? nearestSolid(solids, hit.p) : null;
            // The portcullis is a lattice: through its gaps, cast on.
            let guard = 0;
            while (hit && solid?.kind === 'iron' && paintIron(hit, sx) === null && guard++ < 4) {
                const rest = solids.filter((q) => q !== solid);
                hit = castPixel(rest, sx, sy, hit.Z - 0.01);
                solid = hit ? nearestSolid(rest, hit.p) : null;
            }
            if (!hit || !solid) continue;
            covered[py * width + px] = 1;
            if (onlyDoors && !solid.door) continue;
            if (!onlyDoors && solid.door) continue;
            const nrm = normalAt(solid, hit.p);
            paintJoint = false;
            let rgb;
            let emitRgb = null;
            let kept = solid.kind === 'gold' || solid.kind === 'iron';
            switch (solid.kind) {
                case 'ashlar': {
                    const win = paintWindow(solid, hit, nrm);
                    const arch = gate && solid.id === 'block' ? paintArchFace(gate, hit, nrm, sx, sy, glyphs) : null;
                    if (win) { rgb = win.albedo; emitRgb = win.emit; kept = true; } else rgb = arch || paintAshlar(solid, hit, nrm, sx);
                    if (!win && arch && archKeep) kept = true;
                    break;
                }
                case 'plinth': rgb = paintAshlar(solid, hit, nrm, sx); break;
                case 'band': rgb = paintBand(solid, hit, nrm); break;
                case 'corbel': rgb = ASHLAR[clampIdx(wallStop(nrm) - (nrm[2] < -0.3 ? 2 : 0), 1, 7)]; break;
                case 'merlon': rgb = nrm[2] > 0.7 ? ASHLAR[8] : paintAshlar({ ...solid, z0: 0, course: 6 }, hit, nrm, sx); break;
                case 'roof': rgb = paintRoof(solid, hit, nrm); break;
                case 'gold': rgb = paintGold(nrm); break;
                case 'rock': rgb = paintRock(solid, hit, nrm, sx); break;
                case 'iron': rgb = paintIron(hit, sx) || IRON[0]; break;
                case 'door': rgb = paintDoor(solid, hit, nrm, sx); break;
                default: rgb = ASHLAR[5];
            }
            // Hard cast shadow from the structure itself (never on glass).
            if (!emitRgb && solid.kind !== 'gold' && inShadow(solids, hit.p, nrm)) rgb = shadowOf(rgb, solid.kind);
            const p = py * width + px;
            const i = p * 4;
            if (kept) keep[p] = 1;
            if (paintJoint) joint[p] = 1;
            albedo.set(rgb, i); albedo[i + 3] = 255;
            if (emitRgb) { emit.set(emitRgb, i); emit[i + 3] = EMIT_ALPHA; }
            depth[p] = hit.s;
            ids[p] = solids.indexOf(solid);
            const h = Math.max(0, Math.min(255, Math.round(hit.Z)));
            heights[p] = hit.Z;
            let face;
            if (solid.kind === 'roof' || solid.kind === 'gold') face = 3;
            else if (nrm[2] > 0.7) face = 0;
            else face = nrm[1] >= nrm[0] ? 1 : 2;
            occ[i] = h; occ[i + 1] = 255; occ[i + 2] = face * 64 + Math.min(63, Math.round(h / 4)); occ[i + 3] = 255;
        }
    }
    // Outline: the outer silhouette in ink; a crevice line on a farther
    // surface wherever a nearer one overlaps it, and on a drum's masonry
    // wherever the gatehouse's masonry meets it without standing behind it
    // (the inside corner where the arch block runs into the west drum).
    const out = Uint8ClampedArray.from(albedo);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            if (ids[p] < 0) continue;
            const nb = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
            let edge = false;
            let behind = false;
            const joins = solids[ids[p]].drum === true;
            for (const [qx, qy] of nb) {
                if (qx < 0 || qy < 0 || qx >= width || qy >= height) { edge = true; continue; }
                const q = qy * width + qx;
                if (!covered[q]) edge = true;
                else if (ids[q] < 0) continue;
                else if (depth[q] > depth[p] + 0.12 && Math.abs(heights[q] - heights[p]) > 2 && solids[ids[q]].kind !== 'iron') behind = true;
                else if (joins && solids[ids[q]].gatehouse && depth[q] > depth[p] - 0.12) behind = true;
            }
            const i = p * 4;
            if (edge) { out.set(INK, i); emit[i + 3] = 0; }
            else if (behind && !emit[i + 3]) { out.set(CREVICE, i); joint[p] = 2; }
        }
    }
    return { albedo: out, emit, occ, keep, joint, width, height };
}

function shadowOf(rgb, kind) {
    const ramp = kind === 'roof' ? SLATE : kind === 'door' ? TIMBER : ASHLAR;
    let best = 0;
    let bd = Infinity;
    for (let k = 0; k < ramp.length; k++) {
        const d = Math.abs(ramp[k][0] - rgb[0]) + Math.abs(ramp[k][1] - rgb[1]) + Math.abs(ramp[k][2] - rgb[2]);
        if (d < bd) { bd = d; best = k; }
    }
    if (bd > 30) return rgb; // moss, glass: keep
    const drop = kind === 'roof' ? 1 : 2;
    return ramp[Math.max(kind === 'roof' ? 0 : 1, best - drop)];
}

// A cone roof's silhouette in sprite px (for PropWinter's roof polygons):
// the apex, then the eave ellipse from its left tangent round the front to
// its right tangent, one px outside the eave.
function roofPolygon({ cx, cy = 0, r0, z0, z1 }, anchor) {
    const [ax, ay] = anchor;
    const at = (X, Y, Z) => [Math.round(32 * (X - Y) + ax), Math.round(16 * (X + Y) - Z + ay)];
    const out = [at(cx, cy, z1 + 1)];
    const r = r0 + 1.5 / TU;
    for (let k = 0; k <= 12; k++) {
        const a = (3 * Math.PI) / 4 - (k / 12) * Math.PI;
        out.push(at(cx + r * Math.cos(a), cy + r * Math.sin(a), z0 - 1));
    }
    return out;
}

// Crop to the content, keeping the anchor.
function crop(result, ax, ay, pad = 1) {
    const { width, height } = result;
    let x0 = width; let y0 = height; let x1 = -1; let y1 = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (result.albedo[(y * width + x) * 4 + 3]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
    x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, Math.max(y1 + pad, ay));
    const w = x1 - x0 + 1; const h = y1 - y0 + 1;
    const cut = (src) => {
        const d = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) d.set(src.subarray(((y + y0) * width + x0) * 4, ((y + y0) * width + x0 + w) * 4), y * w * 4);
        return d;
    };
    const cutMask = (src) => {
        const d = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) d.set(src.subarray((y + y0) * width + x0, (y + y0) * width + x0 + w), y * w);
        return d;
    };
    return { albedo: cut(result.albedo), emit: cut(result.emit), occ: cut(result.occ), keep: cutMask(result.keep), joint: cutMask(result.joint), width: w, height: h, anchor: [ax - x0, ay - y0] };
}

// Press Start 2P capitals (the chrome's display face, rasterised at its
// native 8 px): 8-px cells, the eighth column the face's own spacing.
const CARVED_CELL = 8;
const CARVED = Object.freeze({
    A: ['..###...', '.##.##..', '##...##.', '##...##.', '#######.', '##...##.', '##...##.'],
    C: ['..####..', '.##..##.', '##......', '##......', '##......', '.##..##.', '..####..'],
    D: ['#####...', '##..##..', '##...##.', '##...##.', '##...##.', '##..##..', '#####...'],
    E: ['#######.', '##......', '##......', '######..', '##......', '##......', '#######.'],
    I: ['.######.', '...##...', '...##...', '...##...', '...##...', '...##...', '.######.'],
    L: ['.##.....', '.##.....', '.##.....', '.##.....', '.##.....', '.##.....', '.######.'],
    U: ['##...##.', '##...##.', '##...##.', '##...##.', '##...##.', '##...##.', '.#####..'],
    V: ['##...##.', '##...##.', '##...##.', '###.###.', '.#####..', '..###...', '...#....'],
});
// The run's letters (7 rows x 8 cols each) and its inked extent in run
// columns (cell k starts at column CARVED_CELL * k).
function carvedRun(text) {
    const letters = [...text].map((ch) => {
        const rows = CARVED[ch];
        if (!rows) throw new Error(`no carved glyph for ${ch}`);
        return rows.map((r) => [...r].map((c) => c === '#'));
    });
    let inkLeft = Infinity;
    let inkRight = -1;
    letters.forEach((rows, k) => rows.forEach((row) => row.forEach((on, x) => {
        if (on) { inkLeft = Math.min(inkLeft, CARVED_CELL * k + x); inkRight = Math.max(inkRight, CARVED_CELL * k + x); }
    })));
    return { letters, inkLeft, width: inkRight - inkLeft + 1 };
}

// The twin heraldic shields (7 x 10, upright): a trimGold rim lit on its
// upper-left, a domeSlate field per pale (lit dexter, shaded sinister), a
// gold crown in chief, the point inked into the stone.
const SHIELD_W = 7;
const SHIELD_GAP = 2;
const SHIELD_ROWS = Object.freeze([
    'RRRRRRr',
    'RCLCSCr',
    'RCCCCcr',
    'RLLMSSr',
    'RLLMSSr',
    'RLLMSSr',
    '.RLMSr.',
    '.rLMSr.',
    '..rMr..',
    '...k...',
]);
const SHIELD_COLOURS = Object.freeze({
    R: GOLD[2], r: GOLD[0], C: GOLD[3], c: GOLD[1],
    L: SLATE[4], M: SLATE[3], S: SLATE[2], k: INK,
});

// ------------------------------------------------------------- NB3 master
// surface-v1 protectInk (bake-photometric-surface.mjs): max channel under
// 0.075, or under 0.13 on the silhouette edge.
function protectInk(data, width, height, p) {
    const i = p * 4;
    const max = Math.max(data[i], data[i + 1], data[i + 2]);
    if (max < 0.075 * 255) return true;
    if (max >= 0.13 * 255) return false;
    const x = p % width;
    const y = (p - x) / width;
    const clear = (q) => data[q * 4 + 3] === 0;
    return x === 0 || y === 0 || x === width - 1 || y === height - 1
        || clear(p - 1) || clear(p + 1) || clear(p - width) || clear(p + width);
}

// Index of an exact ART_RAMPS.ashlar stop, or -1.
function ashlarIndex(data, i) {
    for (let k = 0; k < ASHLAR.length; k++) {
        if (ASHLAR[k][0] === data[i] && ASHLAR[k][1] === data[i + 1] && ASHLAR[k][2] === data[i + 2]) return k;
    }
    return -1;
}

// v0.76 wave A4 — curtain-wall harmony. On masonry the master is a grain
// layer, not a value authority: the raw NB3 strokes (dark mortar a full
// course off the ray cast's, two to four stops under the face) read as
// dark-mortar brick bolted to the pale curtain wall (VillageWall: faces 4-6,
// joints SHADE 3, its NB3 grain +-1 stop, the weathered/carvePillar ladder).
// So, wherever the procedural texel is an ashlar stop:
//   - the procedural joints, band undersides and crevices keep their place;
//     a joint may sink one stop (`joints`: 'master' where the master's own
//     mortar runs along it, 'all' on every joint), never a crevice or ink;
//   - a block face takes the master's stop clamped to one stop under the
//     procedural block (never below stop 3, the joint band) and at most
//     `lift` stops over it (the lit tooling, never darker mortar);
//   - the master's misaligned mortar is settled back into its block, and
//     its carved grain is kept as sparse chisel pits and glints.
const FACE_FLOOR = 3;
const SHADE_MAX = 2;
const SETTLE_PASSES = 2;
const MASTER_HARMONY = Object.freeze({
    gate: Object.freeze({ joints: 'master', lift: 4, toolRadius: 2 }),
    seaTower: Object.freeze({ joints: 'all', lift: 3, toolRadius: 3 }),
});

function harmonizeAshlar(procStop, masterStop, lift) {
    const lo = Math.max(1, procStop - 1, Math.min(procStop, FACE_FLOOR));
    const hi = Math.min(ASHLAR.length - 1, procStop + lift);
    return clampIdx(masterStop, lo, hi);
}

// The harmonized grain, settled toward the curtain wall's even horizontal
// tone: a texel under its block whose neighbours across that line are not
// is the master's own mortar, misaligned with the procedural courses, and
// takes the block's stop; then a lone texel along a row (a run of one
// between two other stops) joins a neighbour, so the tooling reads as broad
// strokes across a block, not per-texel noise. Shade (stops 1-2: the SE
// faces and cast shadows) keeps the master's grain as painted: its stops sit
// far apart, so the texture reads, and no lit face is cut by it.
function settleGrain(stops, procStops, width, height, lift) {
    const n = width * height;
    const lifted = (q) => stops[q] < 0 || stops[q] >= procStops[q];
    let cur = Int8Array.from(stops);
    for (let p = 0; p < n; p++) {
        const s = stops[p];
        if (s < 0 || s >= procStops[p] || procStops[p] <= SHADE_MAX) continue;
        const x = p % width;
        const inRow = x > 0 && x < width - 1;
        const inCol = p >= width && p < n - width;
        if ((inCol && lifted(p - width) && lifted(p + width)) || (inRow && lifted(p - 1) && lifted(p + 1))) cur[p] = procStops[p];
    }
    for (let k = 0; k < SETTLE_PASSES; k++) {
        const next = Int8Array.from(cur);
        for (let p = 0; p < n; p++) {
            const s = cur[p];
            const x = p % width;
            if (s < 0 || x === 0 || x === width - 1 || procStops[p] <= SHADE_MAX) continue;
            const l = cur[p - 1];
            const r = cur[p + 1];
            if (l < 0 || r < 0 || l === s || r === s) continue;
            const ok = (t) => harmonizeAshlar(procStops[p], t, lift) === t;
            next[p] = ok(l) ? l : ok(r) ? r : s;
        }
        cur = next;
    }
    return cur;
}

// Chisel tooling: the master's carved grain kept as sparse texels rather
// than as mortar. Where the master reads darker than its block, the darkest
// texel of its neighbourhood (`radius`) becomes a pit two stops down (the
// procedural weathering speck's depth, never into the joint band); where it
// reads lighter, the lightest becomes a glint two or three stops up. Only
// steps whose OKLab distance reads as a mark are used.
const PIT = [-1, -1, 1, -1, -1, 3, -1, 5, 6];
const GLINT = [-1, -1, 4, 5, 7, 8, -1, -1, -1];
function toolGrain(settled, masterStops, procStops, width, height, radius) {
    const n = width * height;
    const score = (p) => masterStops[p] - procStops[p] + hash(p % width, Math.floor(p / width), 53) * 0.9;
    for (let p = 0; p < n; p++) {
        const m = masterStops[p];
        if (m < 0) continue;
        const proc = procStops[p];
        const dev = m - proc;
        const target = dev <= -1 ? PIT[proc] : dev >= 1 ? GLINT[proc] : -1;
        if (target < 0) continue;
        const x = p % width;
        const y = Math.floor(p / width);
        const sp = score(p);
        let extreme = true;
        for (let dy = -radius; dy <= radius && extreme; dy++) {
            for (let dx = -radius; dx <= radius; dx++) {
                if (!dx && !dy) continue;
                const qx = x + dx; const qy = y + dy;
                if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
                const q = qy * width + qx;
                if (masterStops[q] < 0) continue;
                const sq = score(q);
                if (dev < 0 ? sq <= sp : sq >= sp) { extreme = false; break; }
            }
        }
        if (extreme) settled[p] = target;
    }
}

function applyMaster(result, file, harmony = null) {
    const master = readPng(join(SOURCES, file));
    const { albedo, emit, keep, joint, width, height } = result;
    if (master.width !== width || master.height !== height) {
        throw new Error(`${file}: ${master.width}x${master.height}, the render is ${width}x${height}`);
    }
    const out = Uint8ClampedArray.from(albedo);
    // Per masonry texel: the harmonized master stop, the procedural stop and
    // the master's own (-1 off the masonry).
    const n = width * height;
    const stops = new Int8Array(n).fill(-1);
    const procStops = new Int8Array(n).fill(-1);
    const masterStops = new Int8Array(n).fill(-1);
    for (let p = 0; p < n; p++) {
        const i = p * 4;
        if ((albedo[i + 3] > 0) !== (master.data[i + 3] > 0)) throw new Error(`${file}: silhouette differs at ${p % width},${Math.floor(p / width)}`);
        if (!albedo[i + 3] || keep?.[p] || emit?.[i + 3] || protectInk(albedo, width, height, p)) continue;
        const procStop = harmony ? ashlarIndex(albedo, i) : -1;
        const masterStop = procStop >= 0 ? ashlarIndex(master.data, i) : -1;
        if (procStop >= 0 && joint[p]) {
            const sink = joint[p] === 1 && (harmony.joints === 'all' || (masterStop >= 0 && masterStop < procStop));
            if (sink) out.set(ASHLAR[Math.max(1, procStop - 1)], i);
            continue;
        }
        if (masterStop >= 0) {
            stops[p] = harmonizeAshlar(procStop, masterStop, harmony.lift);
            procStops[p] = procStop;
            masterStops[p] = masterStop;
            continue;
        }
        out[i] = master.data[i];
        out[i + 1] = master.data[i + 1];
        out[i + 2] = master.data[i + 2];
        if (protectInk(out, width, height, p)) throw new Error(`${file}: master texel at ${p % width},${Math.floor(p / width)} would read as ink`);
    }
    if (harmony) {
        const settled = settleGrain(stops, procStops, width, height, harmony.lift);
        toolGrain(settled, masterStops, procStops, width, height, harmony.toolRadius);
        for (let p = 0; p < n; p++) if (settled[p] >= 0) out.set(ASHLAR[settled[p]], p * 4);
    }
    return { ...result, albedo: out };
}

// ---------------------------------------------------------------- output
function png(data, w, h) {
    return encodePng({ data, width: w, height: h }, { colorType: 6 });
}

function bakeGate() {
    const G = VILLAGE_GATE_GEOMETRY;
    const glyphs = carvedRun(G.sign.text);
    const W = 300; const H = 320; const ax = 150; const ay = 250;
    const zTop = G.roofApex + 20;
    const base = render(gatehouseSolids(G), { width: W, height: H, ax, ay, zTop, glyphs, gate: G });
    const gate = crop(base, ax, ay);
    const frames = ['shut', 'open'].map((state) => render(gatehouseSolids(G, { doors: state }), { width: W, height: H, ax, ay, zTop, glyphs, gate: G, onlyDoors: true }));
    // Door strip: both frames cropped to one shared box.
    let x0 = W; let y0 = H; let x1 = -1; let y1 = -1;
    for (const f of frames) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (f.albedo[(y * W + x) * 4 + 3]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    const fw = x1 - x0 + 1; const fh = y1 - y0 + 1;
    const strip = (key) => {
        const d = new Uint8ClampedArray(fw * 2 * fh * 4);
        frames.forEach((f, k) => {
            for (let y = 0; y < fh; y++) d.set(f[key].subarray(((y + y0) * W + x0) * 4, ((y + y0) * W + x0 + fw) * 4), (y * fw * 2 + k * fw) * 4);
        });
        return d;
    };
    return {
        gate,
        doors: { albedo: strip('albedo'), occ: strip('occ'), width: fw * 2, height: fh, frameWidth: fw, anchor: [ax - x0, ay - y0] },
    };
}

function bakeSeaTower() {
    const S = SEA_TOWER_GEOMETRY;
    const W = 200; const H = 280; const ax = 100; const ay = 230;
    const base = render(seaTowerSolids(S), { width: W, height: H, ax, ay, zTop: S.roofApex + 20 });
    return crop(base, ax, ay);
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const previewAt = args.indexOf('--preview');
const previewDir = previewAt >= 0 ? args[previewAt + 1] : null;
const noMaster = args.includes('--no-master');
let { gate, doors } = bakeGate();
let tower = bakeSeaTower();
if (!noMaster) {
    gate = applyMaster(gate, 'nb3-civic-gate.png', MASTER_HARMONY.gate);
    doors = applyMaster(doors, 'nb3-civic-gate-doors.png');
    tower = applyMaster(tower, 'nb3-civic-sea-tower.png', MASTER_HARMONY.seaTower);
}
const files = [
    ['prop.villageGate.png', png(gate.albedo, gate.width, gate.height)],
    ['prop.villageGate.emissive.png', png(gate.emit, gate.width, gate.height)],
    ['prop.villageGate.occluder.png', png(gate.occ, gate.width, gate.height)],
    ['prop.villageGateDoors.png', png(doors.albedo, doors.width, doors.height)],
    ['prop.villageGateDoors.occluder.png', png(doors.occ, doors.width, doors.height)],
    ['prop.villageWallSeaTower.png', png(tower.albedo, tower.width, tower.height)],
    ['prop.villageWallSeaTower.emissive.png', png(tower.emit, tower.width, tower.height)],
    ['prop.villageWallSeaTower.occluder.png', png(tower.occ, tower.width, tower.height)],
];
console.log(`prop.villageGate: width ${gate.width} height ${gate.height} anchor [${gate.anchor}]`);
{
    const G = VILLAGE_GATE_GEOMETRY;
    const polys = G.towerX.map((cx) => roofPolygon({ cx, r0: G.towerR + G.eaveOut, z0: G.ringTop, z1: G.roofApex }, gate.anchor));
    console.log(`  PropWinter roof polys: ${JSON.stringify(polys)}`);
}
console.log(`prop.villageGateDoors: width ${doors.frameWidth} (x2 frames) height ${doors.height} anchor [${doors.anchor}]`);
console.log(`prop.villageWallSeaTower: width ${tower.width} height ${tower.height} anchor [${tower.anchor}]`);
{
    const S = SEA_TOWER_GEOMETRY;
    console.log(`  PropWinter roof poly: ${JSON.stringify(roofPolygon({ cx: 0, r0: S.lampR + S.eaveOut, z0: S.eaveZ, z1: S.roofApex }, tower.anchor))}`);
}
if (previewDir) {
    mkdirSync(previewDir, { recursive: true });
    for (const [name, data, w, h] of [
        ['gate', gate.albedo, gate.width, gate.height], ['gate-emit', gate.emit, gate.width, gate.height],
        ['doors', doors.albedo, doors.width, doors.height], ['tower', tower.albedo, tower.width, tower.height],
        ['tower-emit', tower.emit, tower.width, tower.height]]) {
        writeFileSync(join(previewDir, `${name}-4x.png`), encodePng(resizeNearest({ data, width: w, height: h }, w * 4, h * 4)));
    }
} else if (check) {
    if (noMaster) throw new Error('--check always composites the NB3 masters');
    let stale = 0;
    for (const [name, bytes] of files) {
        const path = join(PROPS, name);
        if (!existsSync(path) || !readFileSync(path).equals(bytes)) { console.error(`stale: ${name}`); stale++; }
    }
    process.exit(stale ? 1 : 0);
} else {
    if (noMaster) throw new Error('--no-master only previews (pass --preview <dir>)');
    for (const [name, bytes] of files) writeFileSync(join(PROPS, name), bytes);
    console.log(`wrote ${files.length} files to ${PROPS}`);
}

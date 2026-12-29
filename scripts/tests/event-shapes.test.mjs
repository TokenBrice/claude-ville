import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_SHAPES, drawEventShape, eventShapeSvgPath } from '../../claudeville/src/presentation/shared/EventShapes.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import {
    ParticleSystem,
    particleMotifMask,
    SMOKE_PUFF_RADII,
} from '../../claudeville/src/presentation/character-mode/ParticleSystem.js';
import {
    GPU_PARTICLE_INSTANCE_BYTES,
    GPU_PARTICLE_MOTIF_SIZE,
    GPU_PARTICLE_SHAPES,
    SMOKE_PUFF_LIT_GAIN,
    SMOKE_PUFF_SHADE_GAIN,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

function makeGpuViews(capacity = 16) {
    const buffer = new ArrayBuffer(capacity * GPU_PARTICLE_INSTANCE_BYTES);
    return {
        capacity,
        f32: new Float32Array(buffer),
        u8: new Uint8Array(buffer),
        u16: new Uint16Array(buffer),
    };
}

test('every event and district has a distinct monochrome 16 pixel silhouette', () => {
    for (const id of ['edit-strike', 'read-page', 'shell-slate', 'message-scroll', 'incident-bracket', 'child-return', 'release-crown', 'stale-seal', 'turn-sand', ...BUILDING_DEFS.map(b => `district-${b.type}`)]) assert.ok(EVENT_SHAPES[id], id);
    const signatures = new Set();
    for (const [id, rows] of Object.entries(EVENT_SHAPES)) {
        assert.equal(rows.length, 16, id);
        for (const row of rows) assert.match(row, /^[01]{16}$/);
        const signature = rows.join('');
        assert.ok(!signatures.has(signature), `duplicate ${id}`);
        signatures.add(signature);
    }
});

test('Canvas and SVG stamp the same occupied pixels at integer scales', () => {
    for (const id of Object.keys(EVENT_SHAPES)) {
        const pixels = new Set();
        const ctx = { fillRect(x, y, w, h) { for (let a = x; a < x + w; a++) for (let b = y; b < y + h; b++) pixels.add(`${a},${b}`); } };
        drawEventShape(ctx, id, 0, 0, 1, '#fff');
        const svgPixels = new Set();
        for (const [, x, y, w] of eventShapeSvgPath(id).matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+Z/g)) for (let a = Number(x); a < Number(x) + Number(w); a++) svgPixels.add(`${a},${y}`);
        assert.deepEqual(pixels, svgPixels, id);
        const scaled = [];
        drawEventShape({ fillRect(...r) { scaled.push(r); } }, id, .3, .7, 2.2, '#fff');
        assert.ok(scaled.every(r => r.every(Number.isInteger)));
        assert.equal(scaled.reduce((n, r) => n + r[2] * r[3], 0), pixels.size * 4);
    }
});

test('OD-16a: retired particle motifs spawn as pixel rects/blobs while preserving the GPU motifs slot', () => {
    const retiredPresets = [
        'mining', 'portalRune', 'forgeSpark', 'mineDust',
        'archiveMote', 'beaconMote', 'questPing', 'fretMote', 'distressRelief',
    ];
    const ps = new ParticleSystem();
    for (const type of retiredPresets) {
        ps.clear();
        ps.spawn(type, 100, 100, 2, { calm: false, pressureLevel: 0, seed: 7 });
        assert.equal(ps.particles.length, 2, `${type} spawns`);
        for (const p of ps.particles) assert.equal(p.shape, null, `${type} carries no EVENT_SHAPES motif`);

        const views = makeGpuViews(4);
        const packed = ps.packGpuInstances(views);
        assert.equal(packed, 2, `${type} packs GPU instances`);
        for (let i = 0; i < packed; i++) {
            const shape = views.u8[i * GPU_PARTICLE_INSTANCE_BYTES + 20];
            assert.notEqual(shape, GPU_PARTICLE_SHAPES.motif, `${type} never emits motif GPU shape`);
            assert.ok(shape === GPU_PARTICLE_SHAPES.rect || shape === GPU_PARTICLE_SHAPES.blob, `${type} uses rect/blob`);
            assert.equal(views.u8[i * GPU_PARTICLE_INSTANCE_BYTES + 22], 0, `${type} writes motif slot 0`);
        }

        // Canvas draw emits standard rect/blob fills rather than 8x8 motifs.
        const fills = [];
        ps.particles[0].draw({ fillStyle: '', globalAlpha: 1, fillRect: (...r) => fills.push(r) });
        assert.ok(fills.length >= 1 && fills.length <= 3, `${type} draws as rect or 3-rect blob`);
    }

    // Even explicit EVENT_SHAPES names in options.shape stay retired; GPU motifs texture stays valid.
    ps.clear();
    ps.spawn('sparkle', 50, 50, 1, { calm: false, pressureLevel: 0, seed: 3, shape: 'incident-bracket' });
    assert.equal(ps.particles[0].shape, null);
    const mask = particleMotifMask();
    assert.equal(mask.width, GPU_PARTICLE_MOTIF_SIZE);
    assert.ok(mask.height >= GPU_PARTICLE_MOTIF_SIZE);
    assert.ok(mask.data instanceof Uint8Array);
    assert.equal(mask.data.byteLength, mask.width * mask.height);
});

test('OD-16a: first-step hearth smoke aligns Canvas rim shading with GPU smoke shader', () => {
    const ps = new ParticleSystem();
    const baseColor = '#9a5a36';
    ps.spawn('smoke', 120, 80, 1, {
        calm: false,
        pressureLevel: 0,
        seed: 11,
        spread: [0, 0],
        life: [120, 120],
        baseColor,
    });
    assert.equal(ps.particles.length, 1);
    const puff = ps.particles[0];
    assert.equal(puff.shape, 'smoke');

    // Step 0 (radius === SMOKE_PUFF_RADII[0]): Canvas paints three-tone rim-shaded baseColor.
    const styles = new Set();
    const ctx = {
        globalAlpha: 1,
        fillStyle: '',
        fillRect() { styles.add(this.fillStyle); },
    };
    puff.draw(ctx);
    const baseRgb = [0x9a, 0x5a, 0x36];
    const litTone = `rgb(${baseRgb.map((c, i) => Math.min(255, Math.round(c * SMOKE_PUFF_LIT_GAIN[i]))).join(', ')})`;
    const shadeTone = `rgb(${baseRgb.map((c, i) => Math.min(255, Math.round(c * SMOKE_PUFF_SHADE_GAIN[i]))).join(', ')})`;
    assert.deepEqual(styles, new Set([baseColor, litTone, shadeTone]), 'step-0 hearth smoke renders all 3 tones on Canvas');

    // GPU packs the same step-0 puff as GPU_PARTICLE_SHAPES.smoke, ungraded (flags === 0), baseColor RGB.
    const views = makeGpuViews(2);
    assert.equal(ps.packGpuInstances(views), 1);
    assert.equal(views.f32[2], SMOKE_PUFF_RADII[0] * 2);
    assert.equal(views.f32[3], SMOKE_PUFF_RADII[0] * 2);
    assert.deepEqual([views.u8[16], views.u8[17], views.u8[18]], baseRgb);
    assert.equal(views.u8[20], GPU_PARTICLE_SHAPES.smoke);
    assert.equal(views.u8[21], 0);
});

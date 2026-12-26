import test from 'node:test';
import { frameFixture } from './support/world-frame.mjs';
import { renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    HARBOR_HULL_SCENE_CATEGORY,
    HarborTraffic,
    TURN_BEAT_MS,
    TURN_BEATS,
    headingTurnBeats,
    plateSink,
} from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { branchPennonTones, drawBranchPennon } from '../../claudeville/src/presentation/character-mode/PixelPennant.js';
import { gradeTone } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { withPostcardFrame } from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { SpriteRenderer } from '../../claudeville/src/presentation/character-mode/SpriteRenderer.js';
import { transformViolations } from '../sprites/texel-transform-check.mjs';

// Phase 2 Track 2C — C2 night-grading parity for the harbour's physical
// marks (graded on the ungraded GPU overlay only, never twice on Canvas),
// semantic plates ungraded on both backends (the Canvas ones replayed after
// the atmosphere grade), Medium Contract Rule 1 pixel grammar for the
// harbour props, the 2-step held heading turn, and one `item.marksHidden`
// per hull for marks, lamp light, lamp glow and lamp cuts.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WORLD = join(ROOT, 'claudeville/src/presentation/character-mode');

// A deep-night C2 grade (GradeEvaluator lightGrade shape).
const NIGHT = Object.freeze({
    gain: [0.32, 0.36, 0.55], purkinje: [1, 1, 1], saturation: 0.8, exposure: 1,
    lift: [0, 0, 0], gamma: [1, 1, 1], shadowTint: [1, 1, 1], highlightTint: [1, 1, 1], faceMix: 0,
});

function rgbCss(hex) {
    const n = Number.parseInt(hex.slice(1), 16);
    return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

// A recording 2D context: every fill colour, rect, text and call name.
function recordingCtx() {
    const calls = [];
    const fills = [];
    const rects = [];
    const texts = [];
    let fillStyle = '#000000';
    const ctx = {
        calls, fills, rects, texts,
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        font: '10px monospace',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        strokeStyle: '#000000',
        lineWidth: 1,
        shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
        get fillStyle() { return fillStyle; },
        set fillStyle(value) { fillStyle = value; fills.push(value); },
        _transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        getTransform() { return { ...this._transform }; },
        save() { calls.push('save'); },
        restore() { calls.push('restore'); },
        translate(x, y) { calls.push('translate'); this._transform.e += x; this._transform.f += y; },
        scale() { calls.push('scale'); },
        measureText: text => ({ width: String(text).length * 6 }),
        fillRect(x, y, w, h) { calls.push('fillRect'); rects.push({ x, y, w, h, fill: fillStyle }); },
        fillText(text, x, y) { calls.push('fillText'); texts.push({ text, x, y, fill: fillStyle }); },
        drawImage() { calls.push('drawImage'); },
    };
    for (const name of ['beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'stroke', 'strokeRect', 'setLineDash', 'arc', 'ellipse', 'clearRect']) {
        ctx[name] = () => calls.push(name);
    }
    return ctx;
}

function ship(extra = {}) {
    return {
        id: 'grade-ship', type: 'ship', project: '/w/grading', branch: 'main', status: 'docked',
        x: 400, y: 300, tailX: 400, tailY: 300, ...extra,
    };
}

const overlayContext = () => ({ ungradedOverlay: true, renderer: { _lastAtmosphere: { lightGrade: NIGHT } } });
const canvasContext = () => ({ renderer: { _lastAtmosphere: { lightGrade: NIGHT } } });

// ─── 2.3 — C2 grading parity ────────────────────────────────────────────────

test('2.3: branch pennon tones take the C2 grade before rastering, keyed on the graded hex', () => {
    const authored = branchPennonTones({ accent: '#d6a951' });
    for (const tone of Object.values(authored)) assert.match(tone, /^#[0-9a-f]{6}$/, 'tones are #rrggbb (gradeTone input)');
    const graded = branchPennonTones({ accent: '#d6a951', lightGrade: NIGHT });
    for (const name of Object.keys(authored)) {
        assert.equal(graded[name], gradeTone(authored[name], NIGHT), `${name} is gradeTone(authored)`);
        assert.notEqual(graded[name], authored[name], `${name} darkens at night`);
    }
    // Painted (no document in Node: the direct painter) in the graded tones.
    const night = recordingCtx();
    drawBranchPennon(night, 50, 50, { accent: '#d6a951', lightGrade: NIGHT });
    assert.ok(night.fills.includes(rgbCss(graded.cloth)), 'graded cloth painted');
    assert.equal(night.fills.includes(rgbCss(authored.cloth)), false, 'no authored cloth at night');
    const day = recordingCtx();
    drawBranchPennon(day, 50, 50, { accent: '#d6a951' });
    assert.ok(day.fills.includes(rgbCss(authored.cloth)), 'authored cloth without a grade');
});

test('2.3: physical marks are graded on the ungraded overlay and never twice on the Canvas depth pass', () => {
    const harbor = new HarborTraffic({});
    const docked = recordingCtx();
    harbor.draw(docked, { payload: ship() }, 2, null);
    assert.ok(docked.fills.length > 0, 'a docked ship draws its marks');

    // Every pennant painter asks the pass for its grade hook.
    const asked = [];
    const real = harbor._pennantGrade.bind(harbor);
    harbor._pennantGrade = () => {
        const hook = real();
        asked.push(hook);
        return hook;
    };
    const flagged = ship({ pushForce: 'true', pushStatus: 'success', prShip: true, pr: 7 });
    harbor.checksStateForShip = () => ({ outcome: 'pass' });
    const painters = ['_drawForcePennant', '_drawPullRequestPennant', '_drawChecksPassPennant', '_drawRejectedCautionFlag', '_drawSecondaryPennon'];
    const run = (context) => {
        asked.length = 0;
        const ctx = recordingCtx();
        harbor._markGrade = context?.ungradedOverlay ? NIGHT : null;
        for (const name of painters) harbor[name](ctx, flagged, 2);
        harbor._markGrade = null;
        return [...asked];
    };
    const onOverlay = run(overlayContext());
    assert.equal(onOverlay.length, painters.length);
    for (const hook of onOverlay) {
        assert.equal(typeof hook, 'function', 'the overlay pennants take a grade hook');
        assert.equal(hook('#d6a951'), gradeTone('#d6a951', NIGHT));
    }
    for (const hook of run(canvasContext())) assert.equal(hook, null, 'the Canvas depth pass paints authored pennants');

    // Through draw(): the overlay grades the flag, bands, chevrons and amend
    // mark; the Canvas pass leaves them authored (its grade comes after).
    const marks = ship({ untetheredFlag: true, detachedHead: true, branch: '', amendCount: 2, pushForce: 'includes', pushStatus: 'success' });
    const overlay = recordingCtx();
    harbor.draw(overlay, { payload: marks }, 2, overlayContext());
    const canvas = recordingCtx();
    harbor.draw(canvas, { payload: marks }, 2, canvasContext());
    for (const hex of ['#d6dadf', '#1a1a1a', '#f4f0e6', '#f6cf60']) {
        assert.ok(overlay.fills.includes(gradeTone(hex, NIGHT)), `${hex} graded on the overlay`);
        assert.equal(overlay.fills.includes(hex), false, `${hex} never authored on the overlay`);
        assert.ok(canvas.fills.includes(hex), `${hex} authored on the Canvas depth pass`);
        assert.equal(canvas.fills.includes(gradeTone(hex, NIGHT)), false, `${hex} not double-graded on Canvas`);
    }
    // The `--force-if-includes` underline (it flies on a departing hull).
    const underline = recordingCtx();
    harbor._markGrade = NIGHT;
    harbor._drawForceIncludesUnderline(underline, marks, 2);
    harbor._markGrade = null;
    assert.ok(underline.fills.includes(gradeTone('#ffd34a', NIGHT)));
    // The grade is per pass: nothing lingers after draw().
    assert.equal(harbor._markGrade, null);
    assert.equal(harbor._deferPlates, false);
    harbor.dispose();
});

test('2.3: the lagoon channel buoy grades its post and pennant, never its lantern', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 0;
    const payload = { type: 'lagoon-channel-buoy', x: 200, y: 200, profile: { accent: '#4aa0d0' } };
    const overlay = recordingCtx();
    harbor.draw(overlay, { payload }, 1, overlayContext());
    assert.ok(overlay.fills.includes(gradeTone('#1a1209', NIGHT)), 'post graded');
    assert.ok(overlay.fills.includes(gradeTone('#4aa0d0', NIGHT)), 'pennant graded');
    assert.ok(overlay.fills.includes('#4aa0d0'), 'the lantern keeps its own light');
    const canvas = recordingCtx();
    harbor.draw(canvas, { payload }, 1, canvasContext());
    assert.ok(canvas.fills.includes('#1a1209'), 'Canvas: authored post');
    assert.equal(canvas.fills.includes(gradeTone('#1a1209', NIGHT)), false, 'Canvas: never double-graded');
    harbor.dispose();
});

test('2.3: semantic plates stay ungraded on GPU and replay after the grade on Canvas', () => {
    const harbor = new HarborTraffic({});
    const hovered = ship({ id: 'hover-me', sha: 'abc1234', label: 'Fix the lighthouse lamp' });
    harbor.hoveredShipId = 'hover-me';
    const profile = { accent: '#4aa0d0', panel: '#14232a', labelText: '#f4df9f' };

    // GPU overlay: the hover cargo label draws at once, ungraded.
    const overlay = recordingCtx();
    harbor._markGrade = NIGHT;
    harbor._drawHoverCargoLabel(overlay, hovered, 2, 1, profile);
    harbor._markGrade = null;
    assert.ok(overlay.texts.length > 0, 'plate text drawn on the overlay');
    assert.ok(overlay.fills.includes('#4aa0d0'), 'plate rim in the authored accent');
    assert.equal(overlay.fills.includes(gradeTone('#4aa0d0', NIGHT)), false, 'never graded');

    // Canvas depth pass: nothing painted, one plate queued; its placement
    // claim is made now (depth order), recorded, and not repeated on replay.
    harbor._deferPlates = true;
    const depth = recordingCtx();
    harbor._drawHoverCargoLabel(depth, hovered, 2, 1, profile);
    harbor._drawCommitPennant(depth, { ...hovered, id: 'sha-plate', status: 'docked' }, 2, 1, profile);
    harbor._deferPlates = false;
    assert.equal(depth.texts.length, 0, 'no text inside the graded depth pass');
    assert.equal(depth.rects.length, 0, 'no plate fill inside the graded depth pass');
    assert.equal(harbor._postGradePlates.length, 2, 'both plates queued');
    const boxes = harbor._plateBoxes.length;
    assert.ok(boxes >= 1, 'the SHA plate claimed its box in depth order');
    const post = recordingCtx();
    assert.equal(harbor.drawPostGradePlates(post, 2), 2);
    assert.equal(harbor._plateBoxes.length, boxes, 'replay claims nothing twice');
    assert.ok(post.texts.some(t => /lighthouse/i.test(t.text)), 'cargo label replayed after the grade');
    assert.ok(post.texts.some(t => /abc1234/.test(t.text)), 'SHA plate replayed after the grade');
    assert.ok(post.fills.includes('#4aa0d0'), 'replayed plates keep the authored accent');
    assert.equal(harbor._postGradePlates.length, 0, 'the queue drains');

    // Gates: a postcard frame and a Pure Stage replay nothing (and drop it).
    harbor._deferPlates = true;
    harbor._drawHoverCargoLabel(recordingCtx(), hovered, 2, 1, profile);
    harbor._deferPlates = false;
    const { result } = withPostcardFrame(() => harbor.drawPostGradePlates(recordingCtx(), 2));
    assert.equal(result, 0, 'postcard: no plates');
    assert.equal(harbor._postGradePlates.length, 0);
    harbor._deferPlates = true;
    harbor._drawHoverCargoLabel(recordingCtx(), hovered, 2, 1, profile);
    harbor._deferPlates = false;
    harbor.setTheatreMode(true);
    assert.equal(harbor.drawPostGradePlates(recordingCtx(), 2), 0, 'Theatre: no plates');
    harbor.setTheatreMode(false);

    // A new frame drops a queue nobody replayed (the resident path).
    harbor._deferPlates = true;
    harbor._drawHoverCargoLabel(recordingCtx(), hovered, 2, 1, profile);
    harbor._deferPlates = false;
    harbor.beginPlateFrame(2, null, null);
    assert.equal(harbor._postGradePlates.length, 0);
    harbor.dispose();
});

test('2.3: draw() defers plates only on the Canvas depth pass; the frame replays them after the grade', () => {
    const harbor = new HarborTraffic({});
    harbor.hoveredShipId = 'grade-ship';
    const payload = ship({ sha: 'def5678', label: 'Plate parity' });
    const overlay = recordingCtx();
    harbor.draw(overlay, { payload }, 2, overlayContext());
    assert.ok(overlay.texts.length > 0, 'overlay: plates now');
    assert.equal(harbor._postGradePlates.length, 0);
    const canvas = recordingCtx();
    harbor.draw(canvas, { payload }, 2, canvasContext());
    assert.equal(canvas.texts.length, 0, 'Canvas depth pass: plates held');
    assert.ok(harbor._postGradePlates.length > 0);
    // A direct call (no pass context) paints at once, as before.
    const direct = recordingCtx();
    harbor.draw(direct, { payload }, 2);
    assert.ok(direct.texts.length > 0);
    const { renderer, overlay: frameOverlay } = frameFixture();
    renderer.camera.zoom = 2;
    const order = [];
    renderer._drawAtmosphere = () => order.push('grade');
    renderer.wildlifeRenderer = { drawFireflies: ctx => {
        assert.equal(ctx, frameOverlay);
        order.push('fireflies');
    } };
    renderer.harborTraffic = {
        drawFinaleEffects() {},
        drawScreenSummary() {},
        drawPostGradePlates(ctx, zoom) {
            assert.equal(ctx, frameOverlay);
            assert.equal(zoom, 2);
            order.push('plates');
        },
    };
    assert.equal(renderWorldFrame(renderer), true);
    assert.deepEqual(order, ['grade', 'fireflies', 'plates']);
    harbor.dispose();
});

test('2.3: the plate sink keeps state and measurement, drops every paint', () => {
    const ctx = recordingCtx();
    const sink = plateSink(ctx);
    assert.equal(plateSink(ctx), sink, 'one sink per context');
    sink.save();
    sink.translate(5, 7);
    sink.font = '11px serif';
    sink.fillStyle = '#123456';
    sink.fillRect(0, 0, 4, 4);
    sink.fillText('x', 0, 0);
    sink.drawImage({}, 0, 0);
    sink.restore();
    assert.equal(ctx.font, '11px serif');
    assert.equal(sink.measureText('abc').width, 18);
    assert.deepEqual(ctx.calls, ['save', 'translate', 'restore']);
    assert.equal(sink.getTransform().e, 5);
});

// ─── 2.4 — Rule 1 pixel grammar ─────────────────────────────────────────────

test('2.4: the harbour prop painters use whole-texel primitives only (no stroke, dash or path)', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 1;
    const profile = { accent: '#4aa0d0' };
    const convoy = ship({ status: 'departing', convoy: { count: 3, visibleCount: 3 }, convoyLeader: true });
    const banned = ['stroke', 'strokeRect', 'setLineDash', 'beginPath', 'lineTo', 'arc', 'ellipse', 'fill'];
    for (const zoom of [1, 2, 3]) {
        const paint = {
            _drawReleaseConvoyLine: ctx => harbor._drawReleaseConvoyLine(ctx, convoy, { x: 460, y: 330 }, zoom, 1, profile),
            _drawReleaseConvoyCue: ctx => harbor._drawReleaseConvoyCue(ctx, convoy, zoom, 1, profile),
            _drawLagoonChannelBuoy: ctx => harbor._drawLagoonChannelBuoy(ctx, { x: 200, y: 200, profile, castOff: 0.5 }, zoom),
            _drawInboundCrates: ctx => harbor._drawInboundCrates(ctx, ship({ inboundCargoCount: 3 }), zoom, profile),
            _drawHarborCrate: ctx => harbor._drawHarborCrate(ctx, ship(), zoom, 1, profile),
            _drawMooringTick: ctx => harbor._drawMooringTick(ctx, ship({ status: 'departing' }), zoom, profile, undefined, { shrink: 0.5, puff: true }),
            _drawRepoLabelIcon: ctx => harbor._drawRepoLabelIcon(ctx, 10, 10, 6, profile),
            _drawShipClassOverlay: ctx => harbor._drawShipClassOverlay(ctx, ship({ project: '/w/galleon' }), 1, profile, { key: 'galleon', cargoRows: 3, mastCount: 2, trim: 2 }, zoom),
            _drawFallbackBoat: ctx => harbor._drawFallbackBoat(ctx, 400, 300, 1, { cargoRows: 2, badge: true }, profile),
            _drawRepoAnchorage: ctx => harbor._drawRepoAnchorage(ctx, { x: 300, y: 300, project: '/w/grading', repoName: 'grading', docked: 2, laneCount: 2, profile }, zoom),
        };
        for (const [name, fn] of Object.entries(paint)) {
            const ctx = recordingCtx();
            fn(ctx);
            const used = banned.filter(call => ctx.calls.includes(call));
            assert.deepEqual(used, [], `${name} @z${zoom} paints whole texels only`);
            assert.ok(ctx.rects.length > 0, `${name} @z${zoom} paints`);
        }
        // World props keep world texels at every zoom (no 1/zoom shrink):
        // every crate and tick rect sits on whole world texels.
        const crates = recordingCtx();
        harbor._drawInboundCrates(crates, ship({ inboundCargoCount: 4, x: 400.4, y: 300.6 }), zoom, profile);
        for (const r of crates.rects) {
            for (const v of [r.x, r.y, r.w, r.h]) assert.ok(Number.isInteger(v), `crate rect ${JSON.stringify(r)} @z${zoom}`);
        }
        assert.ok(crates.rects.some(r => r.w === 4 && r.h === 4), 'crates stay 4 texels at every zoom');
    }
    // The convoy line is a dash of whole texels (6 on, 5 off), not a stroke.
    const line = recordingCtx();
    harbor._drawReleaseConvoyLine(line, ship({ x: 100, y: 100 }), { x: 160, y: 100 }, 2, 1, profile);
    const xs = [...new Set(line.rects.map(r => r.x))].sort((a, b) => a - b);
    assert.ok(xs.includes(100) && xs.includes(105) && !xs.includes(106) && xs.includes(111), 'dash 6 on, 5 off');
    harbor.dispose();
});

test('2.4: HarborTraffic.js has no world-space stroke, dash or path left, and no runtime rotation', () => {
    const source = readFileSync(join(WORLD, 'HarborTraffic.js'), 'utf8');
    for (const call of ['.stroke(', '.strokeRect(', '.setLineDash(', '.beginPath(', '.lineTo(', '.arc(']) {
        assert.equal(source.includes(call), false, `no ${call} in HarborTraffic.js`);
    }
    assert.deepEqual(transformViolations(source), [], 'texel-transform-check: no rotate or non-plate scale');
    // The cleaned painters dropped the 1/zoom world-prop shrink.
    for (const name of ['_drawReleaseConvoyLine', '_drawReleaseConvoyCue', '_drawLagoonChannelBuoy', '_drawInboundCrates', '_drawMooringTick', '_drawHarborCrate']) {
        const start = source.indexOf(`    ${name}(`);
        const end = source.indexOf('\n    }\n', start);
        assert.ok(start > 0 && end > start, name);
        assert.equal(/1 \/ Math\.max\(1, zoom/.test(source.slice(start, end)), false, `${name} keeps world texels`);
    }
});

// ─── 2.4 — 2-step held heading turn ─────────────────────────────────────────

test('2.4: headingTurnBeats holds two beats through the quarter view on a reversal', () => {
    assert.equal(TURN_BEATS, 2);
    assert.ok(TURN_BEAT_MS >= 180 && TURN_BEAT_MS <= 250);
    const reversal = headingTurnBeats('sw', 'ne', 1);
    assert.equal(reversal.length, 2);
    assert.equal(reversal[0].heading, 'sw', 'helm over on the old view');
    assert.ok(['se', 'nw'].includes(reversal[1].heading), 'then the quarter view between');
    assert.ok(reversal.every(beat => beat.heel !== 0), 'heeled into the turn on a baked roll frame');
    assert.notEqual(headingTurnBeats('sw', 'ne', -1)[1].heading, reversal[1].heading, 'the other side swings the other way');
    const quarter = headingTurnBeats('sw', 'se');
    assert.deepEqual(quarter.map(beat => beat.heading), ['sw', 'se'], 'a quarter turn on screen past 60 degrees');
    // A same-side flip (53 degrees on screen) and no change need no beats.
    assert.equal(headingTurnBeats('sw', 'nw'), null);
    assert.equal(headingTurnBeats('se', 'ne'), null);
    assert.equal(headingTurnBeats('sw', 'sw'), null);
    assert.equal(headingTurnBeats('sw', 'up'), null);
});

// Drives _settleShipMotion with a crafted payload heading along (hx, hy).
function sortie(harbor, now, status, [hx, hy], extra = {}) {
    const payload = { id: 'turner', status, x: 640, y: 480, tailX: 640 - hx, tailY: 480 - hy, ...extra };
    harbor._settleShipMotion(payload, now);
    return payload;
}
const NE = [32, -16];
const SW = [-32, 16];

test('2.4: a cast-off from rest swings through two held beats, then takes the first leg', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 1;
    const t0 = 1_000_000;
    const moored = { id: 'turner', status: 'docked', x: 640, y: 480, moorHeading: 'sw' };
    harbor._settleShipMotion(moored, t0);
    assert.equal(moored.heading, 'sw');
    const seen = [];
    for (let dt = 16; dt <= TURN_BEAT_MS * TURN_BEATS + 120; dt += 16) {
        const payload = sortie(harbor, t0 + dt, 'departing', NE, { castingOff: true });
        seen.push({ dt, heading: payload.heading, heel: payload.turnHeel });
    }
    const first = seen.filter(s => s.dt < TURN_BEAT_MS + 16);
    assert.ok(first.every(s => s.heading === 'sw' && s.heel !== 0), 'beat 1: helm over, held');
    const second = seen.filter(s => s.dt > TURN_BEAT_MS + 16 && s.dt < TURN_BEAT_MS * 2 + 16);
    assert.ok(second.length > 0 && second.every(s => ['se', 'nw'].includes(s.heading) && s.heel !== 0), 'beat 2: the quarter view, held');
    const after = seen.filter(s => s.dt > TURN_BEAT_MS * 2 + 16);
    assert.ok(after.length > 0 && after.every(s => s.heading === 'ne' && !s.heel), 'then the first leg, upright');
    // Never more than one view change per beat: no 180-degree snap.
    const changes = seen.filter((s, i) => i > 0 && s.heading !== seen[i - 1].heading).length;
    assert.equal(changes, 2, 'sw → quarter → ne');
    assert.ok(harbor._shipRoll({ turnHeel: 3 }) === 3, 'the beat holds its heel frame');
    harbor.dispose();
});

test('2.4: a boomerang turnaround steps about on held beats; reduced motion snaps', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 1;
    const t0 = 2_000_000;
    const OUT = { boomerangOutbound: true };
    const HOME = { boomerangOutbound: false };
    // Already out on its run, heading NE (past the outbound swing).
    for (let dt = 0; dt <= 1000; dt += 50) sortie(harbor, t0 + dt, 'rejecting', NE, OUT);
    assert.equal(sortie(harbor, t0 + 1016, 'rejecting', NE, OUT).heading, 'ne');
    // About at the apex (`boomerangOutbound` flips): the return heads SW.
    const at = t0 + 1100;
    const beat1 = sortie(harbor, at, 'rejecting', SW, HOME);
    assert.equal(beat1.heading, 'ne', 'beat 1 holds the old view');
    const beat2 = sortie(harbor, at + TURN_BEAT_MS + 10, 'rejecting', SW, HOME);
    assert.ok(['se', 'nw'].includes(beat2.heading), 'beat 2 the quarter view');
    assert.equal(sortie(harbor, at + TURN_BEAT_MS * 2 + 10, 'rejecting', SW, HOME).heading, 'sw', 'then home');
    // A cancel turns the same way, at half its clock.
    const cancel = new HarborTraffic({});
    cancel.motionScale = 1;
    for (let dt = 0; dt <= 1000; dt += 50) sortie(cancel, t0 + dt, 'cancelling', NE, { cancelPhaseProgress: 0.2 + dt / 5000 });
    assert.equal(sortie(cancel, at, 'cancelling', SW, { cancelPhaseProgress: 0.55 }).heading, 'ne');
    cancel.dispose();

    // Reduced motion: the new heading at once, no heel.
    const still = new HarborTraffic({});
    still.motionScale = 0;
    still._settleShipMotion({ id: 'turner', status: 'docked', x: 640, y: 480, moorHeading: 'sw' }, t0);
    const snap = sortie(still, t0 + 16, 'departing', NE, { castingOff: true });
    assert.equal(snap.heading, 'ne');
    assert.equal(snap.turnHeel, 0);
    for (let dt = 0; dt <= 300; dt += 50) sortie(still, t0 + 100 + dt, 'rejecting', NE, OUT);
    assert.equal(sortie(still, t0 + 500, 'rejecting', SW, HOME).heading, 'sw');
    still.dispose();
    harbor.dispose();
});

test('2.4: a hull turned from its return (no cast-off) and an under-way course change never beat', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 1;
    const t0 = 3_000_000;
    harbor._settleShipMotion({ id: 'turner', status: 'docked', x: 640, y: 480, moorHeading: 'sw' }, t0);
    assert.equal(sortie(harbor, t0 + 16, 'departing', NE, { castingOff: false }).heading, 'ne');
    harbor.dispose();
});

test('2.4 (Opus Minor 2): beats fire only leaving rest and at the apex, never on a route bend mid-leg', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 1;
    const t0 = 4_000_000;
    const SE = [32, 16];
    const OUT = { boomerangOutbound: true };
    const HOME = { boomerangOutbound: false };
    // Leaving rest: a boomerang from its mooring (SW) onto NE beats.
    harbor._settleShipMotion({ id: 'turner', status: 'docked', x: 640, y: 480, moorHeading: 'sw' }, t0);
    const leave = sortie(harbor, t0 + 16, 'rejecting', NE, OUT);
    assert.equal(leave.heading, 'sw', 'leaving rest: beat 1 holds the moored view');
    assert.notEqual(leave.turnHeel, 0);
    // Out on its run, a bend NE → SE (> 60 degrees on screen) mid-leg: at once.
    let t = t0 + 16 + TURN_BEAT_MS * TURN_BEATS + 50;
    assert.equal(sortie(harbor, t, 'rejecting', NE, OUT).heading, 'ne');
    const bendOut = sortie(harbor, t + 16, 'rejecting', SE, OUT);
    assert.equal(bendOut.heading, 'se', 'an outbound bend takes its view at once');
    assert.equal(bendOut.turnHeel, 0, 'and never heels');
    // The apex (`boomerangOutbound` flips): SE → NW beats.
    t += 100;
    const apex = sortie(harbor, t, 'rejecting', [-32, -16], HOME);
    assert.equal(apex.heading, 'se', 'apex: beat 1 holds the old view');
    assert.notEqual(apex.turnHeel, 0);
    t += TURN_BEAT_MS * TURN_BEATS + 50;
    assert.equal(sortie(harbor, t, 'rejecting', [-32, -16], HOME).heading, 'nw');
    // Mid-return, the route bends NW → SW → SE: each view at once, no 440 ms beat.
    for (const [dir, view] of [[SW, 'sw'], [SE, 'se']]) {
        t += 16;
        const bend = sortie(harbor, t, 'rejecting', dir, HOME);
        assert.equal(bend.heading, view, `the return bends to ${view} at once`);
        assert.equal(bend.turnHeel, 0);
        assert.equal(harbor._motion.get('turner').turn, null, 'no turn is running');
    }
    // A departure under way (past its cast-off) bends without a beat too.
    const dep = new HarborTraffic({});
    dep.motionScale = 1;
    dep._settleShipMotion({ id: 'turner', status: 'docked', x: 640, y: 480, moorHeading: 'sw' }, t0);
    assert.equal(sortie(dep, t0 + 16, 'departing', NE, { castingOff: true }).heading, 'sw', 'cast-off beats');
    const sail = t0 + 16 + TURN_BEAT_MS * TURN_BEATS + 50;
    assert.equal(sortie(dep, sail, 'departing', NE, { castingOff: false }).heading, 'ne');
    const turnUnderWay = sortie(dep, sail + 16, 'departing', SW, { castingOff: false });
    assert.equal(turnUnderWay.heading, 'sw', 'a course change under way never beats');
    assert.equal(turnUnderWay.turnHeel, 0);
    dep.dispose();
    harbor.dispose();
});

test('2.4 (Opus Minor 3): the turn heel is two baked roll steps in code and in the budget', () => {
    const source = readFileSync(join(WORLD, 'HarborTraffic.js'), 'utf8');
    assert.match(source, /const TURN_HEEL_DEG = 3;/);
    assert.ok(headingTurnBeats('sw', 'ne', 1).every(beat => Math.abs(beat.heel) === 3));
    const budget = readFileSync(join(ROOT, 'docs/motion-budget.md'), 'utf8');
    assert.doesNotMatch(budget, /heeled one baked roll frame/);
    assert.match(budget, /`TURN_HEEL_DEG` 3° into the turn \(two 1\.5° `HULL_ROLL_STEP_DEG` steps/);
});

test('2.4: motion-budget marks the 2-step turn shipped (and, since Phase 3.1, the verified reach)', () => {
    const budget = readFileSync(join(ROOT, 'docs/motion-budget.md'), 'utf8');
    const push = budget.split('\n').find(line => line.startsWith('| Push departure (ordinary landed push)'));
    const boomerang = budget.split('\n').find(line => line.startsWith('| Boomerang and cancel turnaround'));
    assert.match(push, /2-step held heading turn/);
    assert.doesNotMatch(push, /2-step held heading turn off the mooring is planned/);
    assert.match(boomerang, /2-step held heading turn \(Phase 2\.4, shipped/);
    assert.doesNotMatch(boomerang, /not shipped/);
    assert.match(boomerang, /clearance-bounded reach \(Phase 3\.1, shipped\): ≥ 3\.5 tiles for a rejection and ≥ 2\.0 tiles for a cancel/);
});

// ─── 2.5 — unified item.marksHidden ─────────────────────────────────────────

// A hull pose on a 40 x 25 frame anchored at (20, 24), masthead at (20, 2):
// the frame spans x 480..519, y 376..400 for a hull at (500, 400).
function hullItem(id, x = 500, y = 400, extra = {}) {
    const strip = {
        key: `strip-${id}`, frameWidth: 40, frameHeight: 25, frameOffset: 0, anchorX: 20, anchorY: 24,
        mastheads: Array.from({ length: 5 }, () => [20, 2]), image: { width: 200, height: 25 },
    };
    return {
        kind: 'harbor-hulls', id, x, y, fleetLead: false,
        pose: { id, strip, frame: 2, x, y, bob: 0, tide: 0, alpha: 1, lamps: { image: { id: `lamps-${id}` }, strength: 1 } },
        ...extra,
    };
}

// Masks in world px; a sprite's mask is tested at (x - dx, y - dy).
function maskedSprites(masks) {
    return {
        hitTest: (id, x, y, dx, dy) => Boolean(masks[id]?.(x - dx, y - dy)),
        drawSprite() {},
        assets: { getAnchor: () => [0, 0], getMask: id => (masks[id] ? true : null), get: () => null },
    };
}

function harborWith(items, masks) {
    const harbor = new HarborTraffic({ sprites: maskedSprites(masks) });
    harbor._lampsLit = true;
    harbor._hullItems = items;
    for (const item of items) harbor._hullItemPool.set(item.id, item);
    harbor._hullFrameSerial = 1;
    return harbor;
}

test('2.5: item.marksHidden reads building masks: the Harbor house hides, the slim Lighthouse does not', () => {
    const house = { entry: { id: 'building.harbor' }, wx: 0, wy: 0 };
    const tower = { entry: { id: 'building.lighthouse' }, wx: 0, wy: 0 };
    const masks = {
        // The house covers the whole hull frame.
        'building.harbor': (x, y) => x >= 470 && x <= 560 && y >= 360 && y <= 410,
        // The tower: a 4 px column past the hull's stern, never its masthead.
        'building.lighthouse': (x, y) => x >= 482 && x <= 486 && y >= 300 && y <= 420,
    };
    const hidden = hullItem('behind-house', 500, 400, { behindBuilding: true, behindBuildingDrawable: house });
    const beside = hullItem('beside-tower', 500, 400, { behindBuilding: true, behindBuildingDrawable: tower });
    const open = hullItem('open-water', 700, 400);
    const harbor = harborWith([hidden, beside, open], masks);
    assert.equal(harbor._marksHidden(hidden), true);
    assert.equal(hidden.marksHidden, true, 'stored on the item');
    assert.equal(harbor._marksHidden(beside), false, 'beside the slim tower the marks stay');
    assert.equal(beside.marksHidden, false);
    assert.equal(harbor._marksHidden(open), false);
    // Behind a building with no readable mask: hidden, as a body drops its name.
    const unknown = hullItem('unknown', 500, 400, { behindBuilding: true, behindBuildingDrawable: null });
    assert.equal(harbor._marksHidden(unknown), true);
    harbor.dispose();
});

test('2.5: item.marksHidden reads occluding props: Terrace apron mask, World Ash lean frame, bounds', () => {
    const masks = { 'prop.quotaTerraceApron': (x, y) => x >= 0 && x <= 60 && y >= 0 && y <= 40 };
    // The apron sprite at (470, 370) covers the hull's frame.
    const apron = hullItem('apron', 500, 400, { behindOccludingProps: [{ id: 'prop.quotaTerraceApron', wx: 470, wy: 370 }] });
    // Moved 200 px off, it covers nothing.
    const apronAside = hullItem('apron-aside', 500, 400, { behindOccludingProps: [{ id: 'prop.quotaTerraceApron', wx: 670, wy: 370 }] });
    // The World Ash: its live FoliageRenderer lean frame decides. Leaning
    // right, the crown covers the masthead; upright, it misses the hull.
    let lean = 0;
    const ash = { id: 'tree.worldAsh', hitTest: (x, y) => x >= 505 + lean - 12 && x <= 505 + lean && y >= 370 && y <= 380 };
    const underAsh = hullItem('ash', 500, 400, { behindOccludingProps: [ash] });
    const pillar = hullItem('pillar', 500, 400, { behindOccludingProps: [{ bounds: { x0: 470, y0: 360, x1: 530, y1: 410 } }] });
    const harbor = harborWith([apron, apronAside, underAsh, pillar], masks);
    assert.equal(harbor._marksHidden(apron), true, 'the Terrace apron hides');
    assert.equal(harbor._marksHidden(apronAside), false, 'an apron elsewhere does not');
    assert.equal(harbor._marksHidden(underAsh), true, 'the Ash crown over the masthead hides');
    // Next frame the Ash leans away: one fresh answer per frame.
    lean = 40;
    harbor._hullFrameSerial += 1;
    assert.equal(harbor._marksHidden(underAsh), false, 'leaning clear, the marks return');
    assert.equal(harbor._marksHidden(pillar), true, 'a bounds-only prop hides by its box');
    // A building that misses plus a prop that covers: hidden (either family).
    const both = hullItem('both', 500, 400, {
        behindBuilding: true,
        behindBuildingDrawable: { entry: { id: 'building.none' }, wx: 0, wy: 0 },
        behindOccludingProps: [{ id: 'prop.quotaTerraceApron', wx: 470, wy: 370 }],
    });
    harbor._hullItems.push(both);
    harbor._hullItemPool.set(both.id, both);
    assert.equal(harbor._marksHidden(both), true);
    harbor.dispose();
});

test('2.5: marks, lamp light, lamp glow and lamp cuts all honour the same item.marksHidden', () => {
    const masks = {
        'building.harbor': (x, y) => x >= 470 && x <= 560 && y >= 360 && y <= 410,
        'building.lighthouse': (x, y) => x >= 482 && x <= 486 && y >= 300 && y <= 420,
    };
    const house = hullItem('house', 500, 400, { behindBuilding: true, behindBuildingDrawable: { entry: { id: 'building.harbor' }, wx: 0, wy: 0 } });
    const tower = hullItem('tower', 500, 400, { behindBuilding: true, behindBuildingDrawable: { entry: { id: 'building.lighthouse' }, wx: 0, wy: 0 } });
    const terrace = hullItem('terrace', 500, 400, { behindOccludingProps: [{ bounds: { x0: 470, y0: 360, x1: 530, y1: 410 } }] });
    const open = hullItem('open', 800, 400);
    const harbor = harborWith([house, tower, terrace, open], masks);

    const lit = harbor._litLampItems().map(item => item.id).sort();
    assert.deepEqual(lit, ['open', 'tower'], 'lamp budget: hidden hulls carry no lamps');
    const lights = harbor.lampLightSources(1).map(source => source.id).sort();
    assert.deepEqual(lights, ['harbor-lamp:open', 'harbor-lamp:tower']);

    const cut = [];
    harbor.drawLampCuts({ get globalAlpha() { return 1; }, set globalAlpha(v) {}, drawImage: (image) => cut.push(image.id) }, 1, null);
    assert.deepEqual(cut.sort(), ['lamps-open', 'lamps-tower'], 'lamp cuts: same hulls');

    // drawLampGlow consults the same answer for every hull.
    const asked = new Map();
    const real = harbor._marksHidden.bind(harbor);
    harbor._marksHidden = (item) => {
        const value = real(item);
        asked.set(item.id, value);
        return value;
    };
    harbor.drawLampGlow(recordingCtx(), 2, 1);
    assert.deepEqual(Object.fromEntries([...asked].sort()), { house: true, open: false, terrace: true, tower: false });

    // The marks pass reads it too (the hull's item by ship id).
    assert.equal(harbor._marksHiddenBehindBuilding({ id: 'house' }), true);
    assert.equal(harbor._marksHiddenBehindBuilding({ id: 'tower' }), false);
    assert.equal(harbor._marksHiddenBehindBuilding({ id: 'terrace' }), true);
    const drawn = [];
    harbor._shipRevealLevel = () => 16;
    harbor._drawRepoFlag = (ctx, s) => drawn.push(s.id);
    harbor._drawShip(recordingCtx(), ship({ id: 'terrace' }), 2);
    harbor._drawShip(recordingCtx(), ship({ id: 'tower' }), 2);
    assert.deepEqual(drawn, ['tower'], 'the Terrace hides the flag; beside the tower it flies');
    harbor.dispose();
});

test('2.5: every lamp path reads item.marksHidden (no bare behindBuilding test left)', () => {
    const source = readFileSync(join(WORLD, 'HarborTraffic.js'), 'utf8');
    for (const name of ['_litLampItems', 'drawLampGlow', 'drawLampCuts', '_drawShip']) {
        const start = source.indexOf(`    ${name}(`);
        const end = source.indexOf('\n    }\n', start);
        const body = source.slice(start, end);
        assert.equal(/item\.behindBuilding/.test(body), false, `${name} has no bare behindBuilding test`);
        assert.match(body, /_marksHidden(BehindBuilding)?\(/, `${name} reads the unified answer`);
    }
});

test('2.5 (Astra MAJOR 2): a covered masthead zeroes the native hull emissive gate and every Canvas lamp cut', () => {
    // A two-lamp hull (stern lantern and masthead light on one lamp sidecar)
    // whose masthead alone is under the Harbor house's mask: the stern lamp
    // is uncovered, yet the whole hull's lamps hide on both backends.
    let covering = true;
    const masks = { 'building.harbor': (x, y) => covering && x >= 495 && x <= 505 && y >= 370 && y <= 382 };
    const lamps = { image: { id: 'lamps-mast' }, strength: 0.8 };
    const hull = { emissiveSource: lamps.image, emissiveGate: lamps.strength, id: 'harbor:hull:mast' };
    const reflect = { id: 'harbor:hull:mast:reflect' };
    const item = hullItem('mast', 500, 400, {
        behindBuilding: true,
        behindBuildingDrawable: { entry: { id: 'building.harbor' }, wx: 0, wy: 0 },
        records: [reflect, hull],
    });
    item.pose.lamps = lamps;
    const open = hullItem('open', 800, 400, { records: [] });
    const harbor = harborWith([item, open], masks);
    // The frame resolves occlusion, then the record build emits the hull.
    harbor.resolveHullOcclusion();
    assert.equal(item.marksHidden, true, 'the masthead under the house hides the marks');
    const emitted = HARBOR_HULL_SCENE_CATEGORY.emitSceneCommands(item, { renderer: { harborTraffic: harbor }, sequence: 3 });
    assert.equal(emitted.find(record => record.id === 'harbor:hull:mast').emissiveGate, 0, 'GPU: no lamp texel emits');
    assert.equal('emissiveGate' in reflect, false, 'the reflection twin takes no gate');
    const cut = [];
    const cutCtx = { get globalAlpha() { return 1; }, set globalAlpha(v) {}, drawImage: (image) => cut.push(image.id) };
    harbor.drawLampCuts(cutCtx, 1, null);
    assert.deepEqual(cut, ['lamps-open'], 'Canvas: the hull drops all of its lamps');
    // Next frame the house no longer covers it: the pooled record's gate
    // returns to the lamp strength (never stuck at 0).
    covering = false;
    harbor._hullFrameSerial += 1;
    harbor.resolveHullOcclusion();
    assert.equal(item.marksHidden, false);
    assert.equal(hull.emissiveGate, 0.8, 'unhidden: the lamp strength again');
    cut.length = 0;
    harbor.drawLampCuts(cutCtx, 1, null);
    assert.deepEqual(cut.sort(), ['lamps-mast', 'lamps-open']);
    // Before the frame resolved occlusion (the registry's enumerate) the
    // category leaves the fresh records alone.
    harbor._hullFrameSerial += 1;
    covering = true;
    hull.emissiveGate = 0.8;
    HARBOR_HULL_SCENE_CATEGORY.emitSceneCommands(item, { renderer: { harborTraffic: harbor } });
    assert.equal(hull.emissiveGate, 0.8, 'no verdict before this frame\'s occlusion');
    harbor.dispose();
});

test('2.5 (Astra Minor): behind a building whose mask has not loaded, the marks hide (real SpriteRenderer)', () => {
    const masks = new Map();
    const assets = {
        getMask: id => masks.get(id) || null,
        getDims: () => ({ w: 600, h: 500 }),
        getAnchor: () => [0, 0],
        get: () => null,
    };
    const sprites = new SpriteRenderer(assets);
    assert.equal(sprites.hitTest('building.lighthouse', 500, 380, 0, 0), false, 'hitTest answers false without a mask');
    const tower = { entry: { id: 'building.lighthouse' }, wx: 0, wy: 0 };
    const item = hullItem('beside-tower', 500, 400, { behindBuilding: true, behindBuildingDrawable: tower });
    const harbor = new HarborTraffic({ sprites });
    harbor._hullItems = [item];
    harbor._hullItemPool.set(item.id, item);
    harbor._hullFrameSerial = 1;
    assert.equal(harbor._marksHidden(item), true, 'mask still loading: hidden behind the building');
    // Loaded: the slim tower (a 4 px column past the stern) hides nothing.
    const mask = new Uint8Array(600 * 500);
    for (let y = 300; y <= 420; y++) for (let x = 482; x <= 486; x++) mask[y * 600 + x] = 1;
    masks.set('building.lighthouse', mask);
    harbor._hullFrameSerial += 1;
    assert.equal(harbor._marksHidden(item), false, 'mask loaded: beside the slim tower the marks stay');
    harbor.dispose();
});

test('2.3 (Astra Minor): the fleet shield body survives Theatre and postcards on Canvas, as on the GPU overlay', () => {
    const profile = { accent: '#4aa0d0', panel: '#14232a', labelText: '#f4df9f' };
    const lead = ship({ id: 'shield-lead', monogram: 'CV', repoFleetLead: true });
    for (const [name, wrap, theatre] of [['Theatre', fn => fn(), true], ['postcard', fn => withPostcardFrame(fn).result, false]]) {
        const harbor = new HarborTraffic({});
        harbor.setTheatreMode(theatre);
        // GPU overlay: the shield paints at once, its monogram gated.
        const overlay = recordingCtx();
        wrap(() => harbor._drawRepoShield(overlay, lead, 2, 1, profile));
        assert.ok(overlay.rects.length > 0, `${name}: GPU shield body`);
        assert.equal(overlay.texts.length, 0, `${name}: GPU monogram stands down`);
        // Canvas depth pass: held (nothing painted inside the graded pass).
        harbor._deferPlates = true;
        const depth = recordingCtx();
        wrap(() => harbor._drawRepoShield(depth, lead, 2, 1, profile));
        harbor._deferPlates = false;
        assert.equal(depth.rects.length, 0, `${name}: depth pass paints nothing`);
        assert.equal(harbor._postGradePlates.length, 1, `${name}: the shield is queued`);
        // Post-grade replay: the body lands, the monogram stays gated.
        const post = recordingCtx();
        assert.equal(wrap(() => harbor.drawPostGradePlates(post, 2)), 1, `${name}: the shield replays`);
        assert.deepEqual(post.rects, overlay.rects, `${name}: Canvas body matches the GPU overlay`);
        assert.equal(post.texts.length, 0, `${name}: no monogram`);
        // Plates still stand down in the same frame.
        harbor.hoveredShipId = lead.id;
        harbor._deferPlates = true;
        harbor._drawHoverCargoLabel(recordingCtx(), { ...lead, label: 'Cargo' }, 2, 1, profile);
        harbor._deferPlates = false;
        assert.equal(wrap(() => harbor.drawPostGradePlates(recordingCtx(), 2)), 0, `${name}: plates stay down`);
        harbor.dispose();
    }
    // Outside the stage both replay as before (the monogram included).
    const harbor = new HarborTraffic({});
    harbor._deferPlates = true;
    harbor._drawRepoShield(recordingCtx(), lead, 2, 1, profile);
    harbor._deferPlates = false;
    const post = recordingCtx();
    assert.equal(harbor.drawPostGradePlates(post, 2), 1);
    assert.ok(post.texts.some(t => t.text === 'CV'), 'monogram on an ordinary frame');
    harbor.dispose();
});

test('2.3 (Astra Minor): the channel buoy lantern lands ungraded after the grade on Canvas (night parity)', () => {
    const lanternFills = new Set(['#4aa0d0', '#fff6c8']);
    const lanternRects = ctx => ctx.rects.filter(r => lanternFills.has(r.fill));
    const payload = { type: 'lagoon-channel-buoy', x: 200, y: 200, profile: { accent: '#4aa0d0' }, castOff: 0.5, castOffAccent: '#4aa0d0' };
    const harbor = new HarborTraffic({});
    harbor.motionScale = 0;
    // GPU overlay: post and pennant graded, lantern and halo authored.
    const overlay = recordingCtx();
    harbor.draw(overlay, { payload }, 1, overlayContext());
    assert.ok(overlay.fills.includes(gradeTone('#1a1209', NIGHT)), 'GPU post graded');
    // On the overlay the pennant is graded, so the authored-colour texels
    // there are the lantern, its halo and the flare alone.
    const gpuLantern = lanternRects(overlay);
    const gpuPhysical = overlay.rects.filter(r => !lanternFills.has(r.fill));
    assert.ok(gpuLantern.some(r => r.fill === '#fff6c8'), 'GPU lantern core');
    // Canvas depth pass: the post and pennant only (the multiply grades
    // them once); no lantern or halo texel inside the graded pass.
    const depth = recordingCtx();
    harbor.draw(depth, { payload }, 1, canvasContext());
    assert.ok(depth.fills.includes('#1a1209'), 'Canvas post authored in the depth pass');
    assert.equal(depth.rects.some(r => r.fill === '#fff6c8'), false, 'no lantern core painted in the graded pass');
    assert.equal(depth.rects.length, gpuPhysical.length, 'the graded pass paints the physical texels only');
    assert.deepEqual(depth.rects.map(({ x, y, w, h }) => ({ x, y, w, h })), gpuPhysical.map(({ x, y, w, h }) => ({ x, y, w, h })),
        'the same base, post and pennant texels as the overlay');
    assert.equal(harbor._postGradePlates.length, 1, 'the lantern is held');
    // After the grade: the lantern, halo and flare exactly as on the overlay.
    const post = recordingCtx();
    assert.equal(harbor.drawPostGradePlates(post, 1), 1);
    assert.deepEqual(post.rects, gpuLantern, 'final night parity: same ungraded lantern texels, nothing else');
    assert.equal(post.fills.some(fill => fill === gradeTone('#fff6c8', NIGHT)), false, 'never night-graded');
    // A light, not a plate: it replays in Theatre and postcards too.
    for (const [name, wrap, theatre] of [['Theatre', fn => fn(), true], ['postcard', fn => withPostcardFrame(fn).result, false]]) {
        harbor.setTheatreMode(theatre);
        harbor.draw(recordingCtx(), { payload }, 1, canvasContext());
        const staged = recordingCtx();
        assert.equal(wrap(() => harbor.drawPostGradePlates(staged, 1)), 1, `${name}: lantern replays`);
        assert.deepEqual(lanternRects(staged), gpuLantern, `${name}: same lantern`);
        harbor.setTheatreMode(false);
    }
    harbor.dispose();
});

// A 2D context tracking a scale + translate transform; fillRect lands in
// screen px. Starts under the camera's zoom scale.
function screenCtx(zoom) {
    const rects = [];
    const stack = [];
    let t = { a: zoom, d: zoom, e: 0, f: 0 };
    let fillStyle = '#000000';
    return {
        rects, globalAlpha: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic',
        shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
        get fillStyle() { return fillStyle; },
        set fillStyle(v) { fillStyle = v; },
        getTransform: () => ({ a: t.a, b: 0, c: 0, d: t.d, e: t.e, f: t.f }),
        save() { stack.push({ ...t }); },
        restore() { t = stack.pop() || t; },
        translate(x, y) { t.e += x * t.a; t.f += y * t.d; },
        scale(x, y) { t.a *= x; t.d *= y; },
        measureText: text => ({ width: String(text).length * 6 }),
        fillRect(x, y, w, h) { rects.push({ x: t.e + x * t.a, y: t.f + y * t.d, w: w * t.a, h: h * t.d, fill: fillStyle }); },
        fillText() {},
    };
}

test('2.4 (Astra Minor): the convoy plate hangs from the chevrons\' anchor, clear above them at z1 and z2', () => {
    const harbor = new HarborTraffic({});
    const profile = { accent: '#4aa0d0', labelText: '#fff0b8' };
    const leader = ship({ id: 'cvy', x: 403, y: 297, convoyLeader: true, convoy: { count: 3 } });
    for (const zoom of [1, 2]) {
        const chevrons = screenCtx(zoom);
        harbor._drawReleaseConvoyCue(chevrons, { ...leader, convoyLeader: false }, zoom, 1, profile);
        const plate = screenCtx(zoom);
        harbor._drawReleaseConvoyPlate(plate, leader, zoom, 1, profile);
        assert.ok(chevrons.rects.length > 0 && plate.rects.length > 0);
        const chevronTop = Math.min(...chevrons.rects.map(r => r.y));
        const plateBottom = Math.max(...plate.rects.map(r => r.y + r.h));
        assert.equal(chevronTop - plateBottom, 3, `z${zoom}: the plate rim sits 3 screen px above the chevrons`);
        // Both on the same anchor column: the plate centred on the hull x.
        const plateLeft = Math.min(...plate.rects.map(r => r.x));
        const plateRight = Math.max(...plate.rects.map(r => r.x + r.w));
        assert.equal(Math.round((plateLeft + plateRight) / 2), Math.round(403 * zoom), `z${zoom}: centred on the anchor`);
        for (const r of plate.rects) assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y), 'whole screen px');
    }
    harbor.dispose();
});

test('2.3 (Opus Minor 4): the anchorage water patch is authored on Canvas and C2-graded only on the overlay', () => {
    const harbor = new HarborTraffic({});
    harbor.motionScale = 0;
    // A warm time-of-day tint must not reach either pass any more.
    harbor.setGradeState({ worldTint: 'rgba(40, 20, 80, 0.5)' });
    const glow = 'rgba(122, 200, 216, 0.32)';
    const payload = { type: 'repo-anchorage', project: '/w/anchor', x: 300, y: 300, present: true, lively: true, profile: { accent: '#4aa0d0', glow } };
    harbor._markerFade = () => 1;
    const canvas = recordingCtx();
    harbor.draw(canvas, { payload }, 1, canvasContext());
    assert.ok(canvas.fills.includes(glow), 'Canvas depth pass: the authored glow (graded once by the frame)');
    const overlay = recordingCtx();
    harbor.draw(overlay, { payload }, 1, overlayContext());
    const graded = gradeTone('#7ac8d8', NIGHT);
    const n = Number.parseInt(graded.slice(1), 16);
    assert.ok(overlay.fills.includes(`rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.32)`), 'overlay: C2-graded glow, alpha kept');
    assert.equal(overlay.fills.includes(glow), false);
    harbor.dispose();
});

test('anchored cutters reef, a rejected sortie unfurls, and the mast marks follow west wind', async t => {
    const { setPennantWeather } = await import('../../claudeville/src/presentation/character-mode/PixelPennant.js');
    const { FULL_SAIL } = await import('../../claudeville/src/presentation/character-mode/HarborHulls.js');
    const harbor = new HarborTraffic({});
    t.after(() => { harbor.dispose(); setPennantWeather(null, 0); });
    for (const arrivingKind of ['pr', 'fetch']) {
        assert.equal(harbor._sailStep({ isInbound: true, status: 'anchored', arrivingKind }), 0);
        assert.equal(harbor._sailStep({ isInbound: true, status: 'arriving', arrivingKind }), FULL_SAIL);
    }
    assert.equal(harbor._sailStep({ status: 'rejecting', boomerangOutbound: true }), FULL_SAIL);
    assert.equal(harbor._sailStep({ status: 'rejecting', boomerangOutbound: false }), 0);
    setPennantWeather({ windX: -0.5 }, 0);
    const ctx = recordingCtx();
    const marks = ship({ amendCount: 1 });
    const { x } = harbor._flagAnchor(marks);
    harbor._drawForceIncludesUnderline(ctx, marks, 2);
    assert.ok(ctx.rects[0].x + ctx.rects[0].w <= x);
    harbor._drawAmendSuperscript(ctx, marks, 2);
    assert.ok(ctx.getTransform().e < x);
    assert.equal(ctx.textAlign, 'right');
});

test('amend and collision marks hold whole texels in 2:1 steps', t => {
    const harbor = new HarborTraffic({});
    t.after(() => harbor.dispose());
    const ctx = recordingCtx();
    harbor._drawAmendFlash(ctx, ship({ x: 40.4, y: 50.2 }), { accent: '#123456' }, 2);
    assert.equal(ctx.globalAlpha, 1);
    assert.equal(ctx.globalCompositeOperation, 'source-over');
    assert.equal(ctx.rects.length, 10);
    assert.ok(ctx.rects.every(r => Number.isInteger(r.x) && Number.isInteger(r.y) && r.w === 2 && r.h === 1));
    const flare = recordingCtx();
    harbor._drawCollisionFlare(flare, 100, 100, 0.55);
    const ring = flare.rects.slice(0, -6);
    const extent = field => Math.max(...ring.map(r => r[field])) - Math.min(...ring.map(r => r[field]));
    assert.ok(Math.abs(extent('x') - 2 * extent('y')) <= 2);
    assert.equal(flare.globalAlpha, 1);
});

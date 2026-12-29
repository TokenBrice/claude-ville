import test from 'node:test';
import assert from 'node:assert/strict';

import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { hexToRgbTuple } from '../../claudeville/src/domain/utils/ColorMath.js';
import { AUTHORED_DAY_SITE, createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { drawTalkArcs, markTint } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';
import { gradeTone } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { drawVillageDirectorOverlays } from '../../claudeville/src/presentation/character-mode/VillageDirectorOverlay.js';
import { prepareSemanticGround, recordLiveGroundCues } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';

function atmosphereAt(minute) {
    return createAtmosphereSnapshot({
        now: new Date(2026, 5, 10, 0, 0, minute * 60), solarSite: AUTHORED_DAY_SITE,
        weatherOverride: 'clear', motionScale: 0,
    });
}

function markPixels(atmosphere) {
    const a = { x: 20, y: 40 }, b = { x: 250, y: 80 };
    const agentSprites = new Map([['a', a], ['b', b]]);
    const pair = { aId: 'a', bId: 'b' };
    const relationship = {
        teamToMembers: new Map([['Illuminators', ['a', 'b']]]), chatPairs: [pair],
        fileOverlap: { knots: [{ ...pair, kind: 'write-write' }] },
    };
    const colors = new Set();
    const ctx = {
        atlas: {}, globalAlpha: 1, begin() {}, end: () => [...colors],
        save() {}, restore() {}, fillRect() { colors.add(this.fillStyle); },
    };
    const ground = recordLiveGroundCues({
        camera: { zoom: 1 }, motionScale: 0, agentSprites,
        relationshipState: { getSnapshot: () => relationship }, _groundCueRecorder: ctx,
    }, { atmosphere, viewport: { width: 400, height: 300 } });
    assert.equal(ground.length, 3, 'council ring, file thread and knot');
    colors.clear();
    drawTalkArcs(ctx, { relationship, agentSprites, motionScale: 0, lightGrade: atmosphere.lightGrade });
    assert.equal(colors.size, 1);
    const [arc] = colors;
    colors.clear();
    drawVillageDirectorOverlays(ctx, {
        now: 2500, motionScale: 0,
        handoffs: [{ from: a, to: b, kind: 'summon', letter: b, startedAt: 1000 }],
    }, 2500, markTint(atmosphere.lightGrade));
    const wax = gradeTone(ART_RAMPS.clothCrimson[1], atmosphere.lightGrade);
    assert.ok(colors.has(wax), 'the director forwards the frame grade to the seal');
    return [...ground, arc, wax].map(color => color.startsWith('#')
        ? hexToRgbTuple(color) : color.match(/\d+/g).slice(0, 3).map(Number));
}

test('markTint uses the day strength for missing or non-finite night weights', () => {
    const horizon = { skyHorizon: '#112233' };
    for (const grade of [horizon, { ...horizon, night: NaN }, { ...horizon, night: Infinity }]) {
        assert.equal(markTint(grade).worldTint, 'rgba(17, 34, 51, 0.050)');
    }
});

test('marks follow the light through dawn, noon, dusk and night, including within a phase', () => {
    const samples = [330, 360, 405, 750, 1080, 1140, 1185, 1320].map(minute => markPixels(atmosphereAt(minute)));
    for (const index of samples[0].keys()) {
        const tones = new Set(samples.map(sample => sample[index].join(',')));
        assert.ok(tones.size > 4, `mark ${index} tracks more than four phase colours`);
    }
});

test('painted RGB stays continuous across every legacy phase change', () => {
    for (const boundary of [330, 420, 1050, 1200]) {
        const before = atmosphereAt(boundary - 0.25);
        const after = atmosphereAt(boundary);
        assert.notEqual(before.grade.worldTint, after.grade.worldTint);
        const left = markPixels(before).flat();
        const right = markPixels(after).flat();
        assert.ok(left.every((value, i) => Math.abs(value - right[i]) <= 1),
            `${before.phase} to ${after.phase} stays within one byte step`);
    }
});

test('retained director cues invalidate on a new light tint even within one phase', () => {
    const ctx = { setTransform() {}, clearRect() {} };
    const renderer = {
        camera: { zoom: 1, renderOffsetX: 0, renderOffsetY: 0 }, motionScale: 0,
        _semanticGroundCanvas: { getContext: () => ctx },
    };
    const snapshot = { recoveries: [{ agentId: 'a', center: { x: 10, y: 40 } }] };
    const atmosphere = { ...atmosphereAt(1080), lighting: { lightBoost: 1 } };
    const prepare = () => prepareSemanticGround(renderer, { width: 100, height: 100 }, snapshot, atmosphere);
    prepare().finish();
    atmosphere.grade = atmosphereAt(750).grade;
    assert.equal(prepare().dirty, false, 'the old phase tint cannot invalidate the texture');
    atmosphere.lightGrade = atmosphereAt(1140).lightGrade;
    assert.equal(prepare().dirty, true);
});

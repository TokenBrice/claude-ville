import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { AgentMotionController } from '../../claudeville/src/presentation/character-mode/AgentMotionController.js';
import {
    BODY_MARK_ALPHA_MIN as CACHES_BODY_MARK_ALPHA_MIN,
    bodyMarkPixels as cachesBodyMarkPixels,
    cellOpaqueRowRuns as cachesCellOpaqueRowRuns,
} from '../../claudeville/src/presentation/character-mode/AgentRenderCaches.js';
import {
    AgentSprite,
    BODY_MARK_ALPHA_MIN,
    bodyMarkPixels,
    cellOpaqueRowRuns,
} from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { CodexEquipmentRenderer } from '../../claudeville/src/presentation/character-mode/CodexEquipmentRenderer.js';
import { WorldAgentSprite } from '../../claudeville/src/presentation/character-mode/WorldAgentSprite.js';

test('AgentSprite keeps compatibility entry points while delegating GPU overlay ownership', () => {
    const calls = [];
    // A real sprite away from any queue: no floor candle joins its records.
    const sprite = Object.assign(Object.create(AgentSprite.prototype), {
        gpuOverlayRenderer: {
            setEnabled(value) { calls.push(['enabled', value]); },
            getRecords() { calls.push(['records']); return ['record']; },
            draw(ctx, zoom, mode) { calls.push(['draw', ctx, zoom, mode]); },
            setFrameRecord(record) { calls.push(['frame', record]); },
        },
    });
    const ctx = {};

    AgentSprite.prototype.setGpuWorldEnabled.call(sprite, true);
    assert.deepEqual(AgentSprite.prototype.getGpuWorldRecords.call(sprite), ['record']);
    AgentSprite.prototype.drawGpuWorldOverlay.call(sprite, ctx, 0.75, 'compact');
    AgentSprite.prototype._setGpuFrameRecord.call(sprite, { cell: { sx: 1 } });

    assert.deepEqual(calls, [
        ['enabled', true],
        ['records'],
        ['draw', ctx, 0.75, 'compact'],
        ['frame', { cell: { sx: 1 } }],
    ]);
});

// The five body-frame marks have exactly one owner per backend: the Canvas body
// pass, or this resident overlay. Striking one twice compounds its alpha, and
// dropping one (stance, before this) silently costs the resident backend a cue.
test('the resident overlay strikes every body-frame mark exactly once, in Canvas order', () => {
    const marks = [];
    const frameGeometry = { dx: 4, dy: 6, bounds: { minX: 0, maxX: 92, minY: 0, maxY: 92 }, drawScale: 1 };
    const host = {
        agent: { id: 'work-1', provider: 'claude', status: 'working', isDeparted: false },
        gpuWorldEnabled: true,
        selected: false,
        hovered: false,
        chatting: false,
        motionScale: 1,
        overlaySlot: null,
        nameTagSlot: null,
        gpuActionOverlay: false,
        x: 100,
        y: 80,
        _gpuFrameRecord: { frameGeometry, contentTopY: 40 },
        _drawSignatureMark: (_ctx, geometry) => marks.push(['signature', geometry]),
        _drawReceiveBeat: (_ctx, geometry) => marks.push(['receive-beat', geometry]),
        _drawStanceOverlay: (_ctx, geometry) => marks.push(['stance', geometry]),
        _drawActionPoseOverlay: (_ctx, geometry) => marks.push(['action-pose', geometry]),
        _drawToolRitualOverlay: (_ctx, geometry) => marks.push(['tool-ritual', geometry]),
        _drawStatus: () => {},
        _drawStatusEmote: () => {},
        _drawPlanModeGlyph: () => {},
        _drawRetryGlyph: () => {},
        _drawCompactNameStatus: () => {},
        _drawNameTag: () => {},
        _labelTopY: (topY) => topY,
    };
    const renderer = new AgentGpuOverlayRenderer(host);

    renderer.draw({}, 2, 'full');

    assert.deepEqual(marks.map(([name]) => name), [
        'signature',
        'receive-beat',
        'stance',
        'action-pose',
        'tool-ritual',
    ]);
    // Every mark reads the record's own frame geometry, so the resident body
    // and the Canvas body place the identical mark.
    assert.ok(marks.every(([, geometry]) => geometry === frameGeometry));

    // A half-scale crowd body keeps its identity and evidence marks, in the
    // same order, but never wears the 1:1-sized gestures.
    marks.length = 0;
    host._gpuFrameRecord = { frameGeometry: { ...frameGeometry, drawScale: 0.5, lod: true }, contentTopY: 40 };
    renderer.draw({}, 2, 'full');
    assert.deepEqual(marks.map(([name]) => name), ['signature', 'receive-beat', 'action-pose']);
});

test('departed GPU records are dim, non-emissive, and retain the same source geometry', () => {
    const source = { width: 736, height: 736 };
    const host = {
        agent: { id: 'done-1', provider: 'codex', status: 'completed', isDeparted: true },
        gpuWorldEnabled: true,
        spriteCanvas: source,
        assets: { assetVersion: 'test' },
    };
    const renderer = new AgentGpuOverlayRenderer(host);
    renderer.setFrameRecord({
        cell: { sx: 4, sy: 5, sw: 92, sh: 92 },
        dx: 10,
        dy: 20,
        drawScale: 1.25,
        profileKey: 'profile',
        spriteId: 'agent.codex.default',
        alpha: 0.8,
    });

    assert.equal(host._gpuFrameRecord.alpha, 0.8 * 0.58);
    assert.equal(host._gpuFrameRecord.emissive, 0);
    assert.equal(host._gpuFrameRecord.width, 115);
    assert.equal(host._gpuFrameRecord.height, 115);
    assert.deepEqual(renderer.getRecords(), [host._gpuFrameRecord]);
});

test('departed plaque is an explicit static cue with a complete reduced-motion fallback', () => {
    const calls = [];
    const ctx = {
        save() {},
        restore() {},
        translate(...args) { calls.push(['translate', ...args]); },
        scale(...args) { calls.push(['scale', ...args]); },
        fillRect(...args) { calls.push(['fillRect', ...args]); },
        fillText(...args) { calls.push(['fillText', ...args]); },
    };
    const renderer = new AgentGpuOverlayRenderer({ x: 100.4, y: 50.4, motionScale: 0 });

    renderer.drawDepartedTreatment(ctx);

    // Snapped anchor under the feet, screen-fixed scale, and a plate wide
    // enough for the word in 8 px Press Start 2P (8 px per glyph, C5).
    assert.deepEqual(calls[0], ['translate', 100, 60]);
    assert.deepEqual(calls[1], ['scale', 1, 1]);
    const rows = calls.filter(call => call[0] === 'fillRect');
    assert.ok(rows.every(row => row[4] === 1 && row.slice(1).every(Number.isInteger)));
    assert.equal(new Set(rows.map(row => row[2])).size, 14);
    const plate = rows.find(row => row[2] === 7 && row[3] > 1);
    assert.ok(plate && plate[3] >= 'DEPARTED'.length * 8 + 4, 'plate fits the 8 px word');
    assert.equal(plate[1], -plate[3] / 2);
    const text = calls.filter(call => call[0] === 'fillText');
    assert.deepEqual(text.map(call => call[1]), ['DEPARTED']);
    assert.ok(Number.isInteger(text[0][2]) && Number.isInteger(text[0][3]), 'text on whole pixels');
});

test('departed sprites settle once and allocate no ongoing animation work', () => {
    let resetCount = 0;
    const sprite = {
        agent: { isDeparted: true },
        x: 12,
        y: 34,
        targetX: 90,
        targetY: 80,
        moving: true,
        chatting: true,
        chatPartner: {},
        _gossiping: true,
        waypoints: [{ x: 20, y: 40 }],
        frame: 3,
        isArrivalPending: () => false,
        _resetWalkCycle() { resetCount += 1; },
    };

    AgentSprite.prototype.update.call(sprite, null, 16);
    AgentSprite.prototype.update.call(sprite, null, 16);

    assert.equal(sprite.moving, false);
    assert.equal(sprite.chatting, false);
    assert.equal(sprite.chatPartner, null);
    assert.deepEqual(sprite.waypoints, []);
    assert.equal(sprite.targetX, 12);
    assert.equal(sprite.targetY, 34);
    assert.equal(sprite.animState, 'idle');
    assert.equal(sprite.frame, 0);
    assert.equal(resetCount, 1);
});

test('split preserves model-tier behaviour and Agent.speech as the sole copy authority', async () => {
    const world = new URL('../../claudeville/src/presentation/character-mode/', import.meta.url);
    const read = name => readFile(new URL(name, world), 'utf8');
    const [source, motionSource, drawSource, equipmentSource, overlaySource] = await Promise.all([
        'AgentSprite.js',
        'AgentMotionController.js',
        'AgentDrawPhases.js',
        'CodexEquipmentRenderer.js',
        'AgentGpuOverlayRenderer.js',
    ].map(read));

    assert.match(source, /modelBehaviorProfile\(agent\?\.model, agent\?\.effort\)/);
    assert.match(source, /agent\.speech/);
    // The preset-pool era is over: the sprite must not reach for the old
    // bubbleText contract or manufacture its own line.
    for (const implementation of [source, motionSource, drawSource, equipmentSource]) {
        assert.doesNotMatch(implementation, /agent\.bubbleText|visitIntentBubble/);
    }
    assert.match(motionSource, /this\.motionScale/);
    assert.doesNotMatch(overlaySource, /Math\.sin|setInterval|requestAnimationFrame/);
    assert.match(source, /installDelegateMethods\(AgentSprite\.prototype,\s*\[\s*AgentMotionController,\s*CodexEquipmentRenderer,\s*\]\)/);
    // Single-line delegate forwarding shims are collapsed into installDelegateMethods.
    const singleLineDelegateShim = /^\s+[$\w]+\([^)]*\)\s*\{\s*\n\s+return\s+(?:AgentMotionController|CodexEquipmentRenderer)\.[$\w]+\.call\(this\b[^;\n]*\);\s*\n\s+\}/gm;
    assert.deepEqual([...source.matchAll(singleLineDelegateShim)].map(match => match[0]), []);
});

test('installDelegateMethods installs non-enumerable motion and equipment methods while preserving overrides and super calls', () => {
    const ownOverrides = new Set(['_restPlaceForState', '_waitsForPint', '_sustainedWorkStripGroup', '_drawWeaponAt']);
    for (const delegate of [AgentMotionController, CodexEquipmentRenderer]) {
        for (const [key, fn] of Object.entries(delegate)) {
            if (typeof fn !== 'function') continue;
            const descriptor = Object.getOwnPropertyDescriptor(AgentSprite.prototype, key);
            assert.ok(descriptor, `missing prototype method ${key}`);
            assert.equal(descriptor.enumerable, false, `${key} must be non-enumerable`);
            assert.equal(descriptor.writable, true, `${key} must be writable`);
            assert.equal(descriptor.configurable, true, `${key} must be configurable`);
            if (ownOverrides.has(key)) {
                assert.notEqual(descriptor.value, fn, `${key} must preserve class-defined override`);
            } else {
                assert.equal(descriptor.value, fn, `${key} must resolve directly to delegate function`);
            }
        }
    }

    // WorldAgentSprite's super.* hooks resolve through AgentSprite.prototype.
    for (const superKey of [
        'setTilePosition',
        '_screenToTile',
        '_keepBridgeLanes',
        '_isScreenSegmentWalkable',
        '_thoughtOwnsHead',
        '_drawToolGlyphBadge',
    ]) {
        assert.equal(typeof AgentSprite.prototype[superKey], 'function', `super.${superKey} target exists`);
        assert.equal(typeof WorldAgentSprite.prototype[superKey], 'function', `WorldAgentSprite.${superKey} exists`);
    }
});

test('AgentSprite constructor declares motion fields upfront and re-exports AgentRenderCaches helpers', () => {
    const sprite = new AgentSprite({ id: 'shape-check', position: { tileX: 10, tileY: 10 } }, { deferInitialTarget: true });
    const expectedDefaults = {
        leaving: false,
        visitRole: null,
        nightPhase: false,
        _placeKey: null,
        _placeRetryAt: 0,
        _restSeat: null,
        _restBuilding: null,
        _standRefreshAt: 0,
        _queueRefreshAt: 0,
        _lineAdvance: null,
        _squadGlance: null,
        _stillWorkPose: null,
        _stillWorkStation: null,
        _stillWorkTarget: null,
        _stillWorkRefusedKey: null,
        _stillWorkRunBoostUntil: 0,
        _chatApproachRoute: false,
        _chatStartMsgKey: null,
        _straightWalk: false,
        _fanTarget: null,
        _crossingTileMap: null,
        _crossingTilesFor: null,
        _routeLaneMap: null,
        _routePlazaTiles: null,
        _routeBridgeMap: null,
        _routeBridgeIds: null,
        _followGap: null,
        _followYield: null,
        _followYieldMs: 0,
        _followKnotMs: 0,
        _driftFailures: 0,
        _lastDriftRerouteAt: null,
        _steeredScratch: null,
        _preStepFrame: 0,
        _preStepDistance: 0,
        _preStepPhase: 0,
        _running: false,
        _runEntryPx: 0,
        _fidgetActiveMs: 0,
        _fidgetCooldownMs: null,
        _anchorReinforceMs: null,
        _stopLookActiveMs: 0,
        _stopLookCooldownMs: null,
        _stillX: null,
        _stillY: null,
        _motionTimeMs: null,
        _weather: null,
        _weatherDate: null,
        _depthSortY: null,
        _drawBaseY: null,
        _workStripMemo: null,
    };
    for (const [key, expected] of Object.entries(expectedDefaults)) {
        assert.equal(Object.hasOwn(sprite, key), true, `missing own field ${key}`);
        assert.equal(sprite[key], expected, `unexpected initial value for ${key}`);
    }
    assert.equal(sprite._crowd.shelterRetryAt, 0);

    assert.equal(BODY_MARK_ALPHA_MIN, CACHES_BODY_MARK_ALPHA_MIN);
    assert.equal(cellOpaqueRowRuns, cachesCellOpaqueRowRuns);
    assert.equal(bodyMarkPixels, cachesBodyMarkPixels);
    sprite.releaseRenderResources();
});

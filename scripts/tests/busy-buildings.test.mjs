import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';

import {
    BuildingSprite,
    DAYTIME_ROOM_GLASS_SHARE,
    FORGE_BANK_COOLDOWN_MS,
} from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { BuildingPartGates, workerTier } from '../../claudeville/src/presentation/character-mode/BuildingPartGates.js';
import {
    BUILDING_EMITTER_FALLBACKS,
    BUILDING_VISUAL_REGISTRY,
    getBuildingEffectAnchor,
    getBuildingPennantAnchor,
} from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import { ChimneySmoke } from '../../claudeville/src/presentation/character-mode/ChimneySmoke.js';
import { LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';
import { MarkGovernor, MarkTier, setActiveMarkGovernor, getActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { ritualDownbeat } from '../../claudeville/src/presentation/character-mode/RitualConductor.js';
import { RoomGlass, litStep, unlitStep } from '../../claudeville/src/presentation/character-mode/RoomGlass.js';
import { drawWorkDownbeat } from '../../claudeville/src/presentation/character-mode/WorkDownbeats.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

function recCtx() {
    const fills = [];
    const draws = [];
    const texts = [];
    return {
        fills,
        draws,
        texts,
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        fillStyle: '',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        save() {},
        restore() {},
        translate() {},
        scale() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        setTransform() {},
        measureText: (text) => ({ width: String(text).length * 7 }),
        fillRect(x, y, w, h) {
            fills.push({ x, y, w, h, fill: this.fillStyle, alpha: this.globalAlpha });
        },
        drawImage(...args) {
            draws.push({ args, alpha: this.globalAlpha });
        },
        fillText(text, x, y) {
            texts.push({ text, x, y, fill: this.fillStyle });
        },
    };
}

test('1. Forge banks whenever work.forge is closed, with a short 5–10 s cooldown against flicker', () => {
    assert.ok(FORGE_BANK_COOLDOWN_MS >= 5000 && FORGE_BANK_COOLDOWN_MS <= 10000);
    const gates = new BuildingPartGates();
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        partGates: gates,
        motionScale: 1,
        _forgeGlow: 0.22,
        _forgeWarmRemainingMs: 0,
        _forgeWorkload: { banked: false },
        _villageAtRest: () => false,
        _ritualsFor: () => [],
    });
    const forge = { type: 'forge' };

    // Starts empty with work.forge closed: banked immediately.
    gates.update({ workingIdsByType: new Map() });
    assert.equal(renderer._restMaskShowing(forge), true);

    // Worker arrives: ignites immediately and arms cooldown.
    gates.update({ workingIdsByType: new Map([['forge', new Set(['smith-1'])]]) });
    renderer._updateForgeGlow(16);
    assert.equal(renderer._restMaskShowing(forge), false);
    assert.equal(renderer._forgeWarmRemainingMs, FORGE_BANK_COOLDOWN_MS);
    assert.equal(renderer._forgeGlow, 0.62);

    // Steady active ticks must hold at target (0.62) without alternating decay below target,
    // and ritual cooldown must clamp at target rather than dipping to floor.
    renderer._updateForgeGlow(50);
    renderer._updateForgeGlow(50);
    assert.equal(renderer._forgeGlow, 0.62, 'active forge glow stays steady at target without 2-frame sawtooth');
    renderer._forgeGlow = 0.63;
    renderer._updateForgeGlow(50);
    assert.equal(renderer._forgeGlow, 0.62, 'post-ritual decay clamps at active target rather than undershooting');

    // Worker leaves: stays warm during cooldown against flicker.
    gates.update({ workingIdsByType: new Map() });
    renderer._updateForgeGlow(FORGE_BANK_COOLDOWN_MS - 1000);
    assert.equal(renderer._restMaskShowing(forge), false);

    // Once cooldown expires: Forge banks.
    renderer._updateForgeGlow(1000);
    assert.equal(renderer._restMaskShowing(forge), true);
});

test('2. Every landmark has a pennant anchor and occupancy pennants render at alpha 1 outside MarkGovernor', () => {
    for (const type of ['command', 'taskboard', 'forge', 'mine', 'archive', 'tavern', 'portal', 'watchtower', 'harbor']) {
        const anchor = getBuildingPennantAnchor(type);
        assert.ok(Array.isArray(anchor?.at) && anchor.at.length === 2, `${type} defines pennant.at`);
    }

    // Even under a saturated MarkGovernor with a nearby PRIMARY mark, pennants keep globalAlpha = 1.
    const prevGov = getActiveMarkGovernor();
    const gov = new MarkGovernor();
    gov.beginFrame({ regionSize: 200, motionScale: 1, pressureLevel: 2 });
    gov.admit(MarkTier.PRIMARY, 100, 100);
    for (let i = 0; i < 10; i++) gov.admit(MarkTier.AMBIENT, 100, 100);
    setActiveMarkGovernor(gov);
    try {
        const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
            assets: { getAnchor: () => [0, 0] },
            partGates: new BuildingPartGates(),
            frame: 0,
            motionScale: 1,
            atmosphereState: { weather: { type: 'clear', windX: 0.35 } },
            _visitorRepoByType: new Map([['forge', { project: 'p', count: 1, profile: { accent: '#ffaa33', hue: 30, saturation: 80, lightness: 60 } }]]),
            _patronIdsByType: new Map(),
            _buildingOccupancyInfo: () => ({ state: 'occupied', count: 1, capacity: 4, ratio: 0.25 }),
            _overlayLightGrade: () => null,
        });
        const alphas = [];
        const ctx = {
            _alpha: 0.2,
            get globalAlpha() { return this._alpha; },
            set globalAlpha(v) { this._alpha = v; alphas.push(v); },
            save() {},
            restore() {},
            drawImage() {},
        };
        renderer._drawOccupancyPennant(ctx, { type: 'forge' }, { id: 'building.forge' }, 100, 100, 'whole', null);
        assert.ok(alphas.includes(1), 'pennant forces full opacity (globalAlpha = 1)');
    } finally {
        setActiveMarkGovernor(prevGov);
    }
});

test('3. Occupied rooms glow warm amber by day (roomGlassGate) while light pools stay night-only (roomGate)', () => {
    assert.ok(DAYTIME_ROOM_GLASS_SHARE >= 0.5 && DAYTIME_ROOM_GLASS_SHARE <= 0.75);
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        atmosphereState: { clock: { minuteOfDay: 12 * 60 } },
        _roomLitByType: new Map([['archive', new Float32Array([1, 0, 1])]]),
    });
    // Daytime: occupied rooms get daytime glass share; empty rooms stay dark; ApertureLights roomGate stays 0.
    assert.equal(renderer.roomGlassGate('archive', 0), DAYTIME_ROOM_GLASS_SHARE);
    assert.equal(renderer.roomGlassGate('archive', 1), 0);
    assert.equal(renderer._glassGroupGate('archive', 1), DAYTIME_ROOM_GLASS_SHARE);
    assert.equal(renderer._glassGroupGate('archive', 2), 0);
    assert.equal(renderer._glassGroupGate('archive', 0), 0, 'hall panes stay dark');
    assert.equal(renderer.roomGate('archive', 0), 0, 'ApertureLights/water columns stay night-only');

    // Night: occupied rooms reach full 1.0 on both glass and light gates.
    renderer.atmosphereState = { clock: { minuteOfDay: 23 * 60 } };
    assert.equal(renderer.roomGlassGate('archive', 0), 1);
    assert.equal(renderer.roomGate('archive', 0), 1);
    assert.equal(renderer.roomGlassGate('archive', 1), 0);

    // RoomGlass.patch paints warm interior amber on daytime occupied rooms
    // (blended from base.emissive.png at DAYTIME_ROOM_GLASS_SHARE, alpha 255),
    // dark slate on empty rooms, and transparent pass-through at night.
    assert.equal(litStep(0.75), 0.75);
    assert.equal(unlitStep(0.75), 0.25);
    const prevDoc = globalThis.document;
    let lastImageData = null;
    globalThis.document = {
        createElement: () => ({
            width: 0,
            height: 0,
            getContext: () => ({
                createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
                putImageData: (img) => { lastImageData = img; },
            }),
        }),
    };
    try {
        const rg = new RoomGlass(null);
        // 2x1 sprite: pixel 0 is room 1 (occupied), pixel 1 is room 2 (empty).
        rg._maps.set('archive', {
            left: 0,
            top: 0,
            w: 2,
            h: 1,
            spriteWidth: 2,
            rooms: 2,
            group: new Int8Array([1, 2]),
            albedo: new Uint8ClampedArray([
                52, 52, 60, 255,
                52, 52, 60, 255,
            ]),
            emissive: new Uint8ClampedArray([
                252, 196, 124, 160,
                252, 196, 124, 160,
            ]),
            channels: { material: null, occluder: null },
        });
        // Noon: room 1 lit at 0.75 (night 0), room 2 empty (0).
        const dayPatch = rg.patch(
            'archive',
            (g) => (g === 1 ? DAYTIME_ROOM_GLASS_SHARE : 0),
            () => 0,
        );
        assert.equal(dayPatch.hasDaytimeLit, true);
        // Room 1 blended 75% toward warm amber [252, 196, 124]: R=202, G=160, B=108, A=255.
        assert.deepEqual([...lastImageData.data.slice(0, 4)], [202, 160, 108, 255]);
        // Room 2 remains dark slate albedo [52, 52, 60, 255].
        assert.deepEqual([...lastImageData.data.slice(4, 8)], [52, 52, 60, 255]);

        // Night: room 1 lit at 1.0 (night 1), room 2 empty (0).
        const nightPatch = rg.patch(
            'archive',
            (g) => (g === 1 ? 1 : 0),
            (g) => (g === 1 ? 1 : 0),
        );
        assert.equal(nightPatch.hasDaytimeLit, false);
        // Room 1 is transparent pass-through (full night emissive + bloom/pools).
        assert.deepEqual([...lastImageData.data.slice(0, 4)], [0, 0, 0, 0]);
        // Room 2 remains dark slate.
        assert.deepEqual([...lastImageData.data.slice(4, 8)], [52, 52, 60, 255]);
    } finally {
        globalThis.document = prevDoc;
    }
});

test('4. WorkDownbeats peak is 4x4 with 2-texel rays and DOWNBEAT_STRIDE is 2', () => {
    const ritual = { pose: 'hammer', phase: 'playing', beatOrigin: 0, motionEnabled: true };
    // Hammer period is 460 ms; stride 2 hits beat 0, 2, 4 (never 1, 3).
    assert.ok(ritualDownbeat(ritual, 0), 'beat 0 strikes');
    assert.equal(ritualDownbeat(ritual, 460), null, 'beat 1 skipped');
    const beat2 = ritualDownbeat(ritual, 920);
    assert.ok(beat2 && beat2.phase === 'peak', 'beat 2 hits peak at stride 2');

    const ctx = recCtx();
    const drawn = drawWorkDownbeat(ctx, ritual, 100, 100, { side: 1, scale: 1, now: 920 });
    assert.equal(drawn, true);
    const core = ctx.fills.find((f) => f.w === 4 && f.h === 4);
    assert.ok(core, 'peak draws a 4x4 cream core');
    const rays = ctx.fills.filter((f) => f.w === 2 && f.h === 2);
    assert.equal(rays.length, 6, 'peak draws three 2-step rays of 2x2 texels');
});

test('4. Worker tiers (1, 2–4, 5+), raised Forge/Portal emitters, and ChimneySmoke tiers + Lighthouse cottage', () => {
    assert.equal(workerTier(0), 0);
    assert.equal(workerTier(1), 1);
    assert.equal(workerTier(2), 2);
    assert.equal(workerTier(4), 2);
    assert.equal(workerTier(5), 3);
    assert.equal(workerTier(12), 3);

    const forgeSpark = BUILDING_EMITTER_FALLBACKS.forge.find((e) => e.type === 'forgeSpark');
    const portalRune = BUILDING_EMITTER_FALLBACKS.portal.find((e) => e.type === 'portalRune');
    assert.ok(forgeSpark.chance >= 0.1, `forgeSpark chance raised (${forgeSpark.chance})`);
    assert.ok(portalRune.chance >= 0.1, `portalRune chance raised (${portalRune.chance})`);
    assert.ok(Array.isArray(getBuildingEffectAnchor('watchtower', 'cottageSmokeTop')), 'Lighthouse defines cottageSmokeTop');

    // ChimneySmoke: Lighthouse cottage smokes by day when occupied; crown stays night-only; worker tiers step 420 -> 280 -> 140 ms.
    const smoke = new ChimneySmoke();
    smoke.sources = () => [
        { key: 'watchtower:0', type: 'watchtower', kind: 'crown', x: 100, y: 50, hearth: true, building: {}, localY: 50 },
        { key: 'watchtower:cottage', type: 'watchtower', kind: 'cottage', x: 80, y: 200, hearth: false, building: {}, localY: 237 },
        { key: 'forge:0', type: 'forge', kind: 'workshop', x: 300, y: 100, hearth: true, building: {}, localY: 15 },
    ];
    const spawned = [];
    const particles = { motionEnabled: true, countTagged: () => 0, spawn: (...args) => spawned.push(args) };
    const noon = { clock: { minuteOfDay: 12 * 60 }, phase: 'day', weather: { type: 'clear', windX: 0.35 } };

    // Occupied Lighthouse + 5-worker Forge at noon: cottage and Forge smoke; tower crown stays silent.
    smoke.update({
        now: 140,
        timeMs: 140,
        atmosphere: noon,
        particleSystem: particles,
        presence: new Map([
            ['watchtower', { count: 1, tier: 'occupied' }],
            ['forge', { count: 5, tier: 'busy' }],
        ]),
    });
    assert.deepEqual(spawned.map((s) => s[4].tag).sort(), ['chimney:forge:0', 'chimney:watchtower:cottage']);
    // 140 ms later: tier-3 Forge (5+ workers) emits again; tier-1 cottage (420 ms) waits.
    smoke.update({
        now: 280,
        timeMs: 280,
        atmosphere: noon,
        particleSystem: particles,
        presence: new Map([
            ['watchtower', { count: 1, tier: 'occupied' }],
            ['forge', { count: 5, tier: 'busy' }],
        ]),
    });
    assert.equal(spawned.filter((s) => s[4].tag === 'chimney:forge:0').length, 2, 'tier 3 (5+ workers) puffs every 140 ms');
    assert.equal(spawned.filter((s) => s[4].tag === 'chimney:watchtower:cottage').length, 1, 'tier 1 (1 worker) waits 420 ms');
});

test('4. LandmarkActivity draws ground stamps at zoom 1–2 while gating plates, and refreshes TTL on arrival', (t) => {
    const world = {
        buildings: new Map([
            ['forge', { position: { tileX: 26, tileY: 26 }, width: 4, height: 3, entrance: { tileX: 28, tileY: 29 }, containsPoint: (x, y) => x >= 26 && x <= 30 && y >= 26 && y <= 29 }],
            ['taskboard', { position: { tileX: 23, tileY: 32 }, width: 4, height: 3, entrance: { tileX: 25, tileY: 35 }, containsPoint: () => false }],
            ['command', { position: { tileX: 13, tileY: 14 }, width: 5, height: 4, entrance: { tileX: 15, tileY: 18 }, containsPoint: () => false }],
        ]),
    };
    const activity = new LandmarkActivity({ world });
    t.after(() => activity.dispose());

    const agent = {
        id: 'smith-1',
        currentTool: 'Edit',
        currentToolInput: 'src/app.js',
        targetBuildingType: 'forge',
        lastSessionActivity: 't1',
    };
    const t0 = 100_000;
    const walkingSprite = { agent, x: 0, y: 0, moving: true };
    activity.reconcile([agent], [walkingSprite], t0);
    const [billet] = [...activity.items.values()].filter((item) => item.type === 'forge');
    assert.ok(billet, 'forge billet created');
    const initialExpiry = billet.expiresAt;

    // Ground stamp draws even when _chitsVisible is false (zoom 1–2); text plate stays suppressed.
    const ctx = recCtx();
    let plateDraws = 0;
    const rendererStub = {
        _zoom: 1,
        _chitsVisible: () => false,
        _drawInstrumentPlate: () => { plateDraws++; return true; },
    };
    activity.draw(ctx, { payload: { ...billet, x: 50, y: 50, alpha: 1 } }, 1, rendererStub, null);
    assert.ok(ctx.fills.length > 0, 'forge billet stamp draws at zoom 1');
    assert.equal(plateDraws, 0, 'text plate stays gated at zoom 1');

    // Arrival at Forge refreshes TTL so the billet stays visible after a long walk.
    const forgePos = tileToWorld(27, 27);
    const arrivedSprite = { agent, x: forgePos.x, y: forgePos.y, moving: false };
    activity.reconcile([agent], [arrivedSprite], t0 + 15_000);
    assert.ok(billet.expiresAt > initialExpiry, 'TTL refreshed upon arrival at Forge');
    assert.equal(billet.arrivedRefreshed, true);
});

test('4 & 5. Persistent Archive/Portal/Command rituals, Mine outer-rail cart, and static Harbor crates', () => {
    const gates = new BuildingPartGates();
    gates.update({
        workingIdsByType: new Map([
            ['archive', new Set(['r1'])],
            ['portal', new Set(['p1'])],
            ['command', new Set(['c1'])],
            ['mine', new Set(['m1'])],
        ]),
    });
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        partGates: gates,
        motionScale: 1,
        frame: 0,
        assets: { get: () => null },
        _partClockMs: () => 600,
        _ritualsFor: () => [],
        _overlayLightGrade: () => null,
        _pendingCommits: 3,
        _buildingActivityInfo: () => ({ intensity: 0.7, occupancy: { ratio: 0.7 }, alert: false }),
        harborStatus: { failedPushActive: false },
    });

    const archiveCtx = recCtx();
    renderer._drawArchiveRitual(archiveCtx, { x: 100, y: 100 }, null);
    assert.ok(archiveCtx.fills.length > 0, 'Archive turning folio stays raised while work.archive is open');

    assert.ok(archiveCtx.fills.every(f => f.x + f.w <= 84), 'nothing covers the Archive doorway');
    const portalCtx = recCtx();
    renderer._drawPortalRitual(portalCtx, { x: 100, y: 100 }, null);
    assert.ok(portalCtx.fills.length > 0, 'Portal 3-ring dot aura stays active while work.portal is open');

    const cmdCtx = recCtx();
    renderer._drawCommandRitual(cmdCtx, (x, y) => ({ x, y }));
    assert.ok(cmdCtx.fills.length > 0, 'Command gold standard stays raised while work.command is open');

    const mineCtx = recCtx();
    const rail = { railA: { x: 77, y: 194 }, railB: { x: 47, y: 209 }, railLen: 33.54, ux: -0.894, uy: 0.447 };
    renderer._drawMineRitual(mineCtx, { x: 76, y: 186 }, rail, null);
    assert.ok(mineCtx.fills.length > 0, 'Mine parks loaded ore cart on outer rail while work.mine is open');

    // Harbor cargo crates are strictly static across frames (no sine bob).
    const harborCtxA = recCtx();
    renderer.frame = 0;
    renderer._drawHarborActivityMarkers(harborCtxA, { x: 140, y: 205 }, { type: 'harbor' }, null);
    const harborCtxB = recCtx();
    renderer.frame = 17;
    renderer._drawHarborActivityMarkers(harborCtxB, { x: 140, y: 205 }, { type: 'harbor' }, null);
    assert.ok(harborCtxA.fills.length > 0);
    assert.deepEqual(
        harborCtxA.fills.map((f) => [f.x, f.y, f.w, f.h]),
        harborCtxB.fills.map((f) => [f.x, f.y, f.w, f.h]),
        'Harbor cargo crates never bob across frames',
    );
});

test('Canvas clips each occupied daytime patch to its landmark columns before weather', () => {
    const base = {}, pane = {};
    const patch = { left: 6, top: 5, w: 9, h: 4, canvas: pane, hasDaytimeLit: true };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        assets: { get: () => base, getAnchor: () => [3, 7], getDims: () => ({ w: 24, h: 12 }) },
        glassPatchFor: () => patch,
        _drawRoofWeather(ctx) { ctx.drawImage('weather'); },
        _drawAnimatedOverlays() {},
    });
    const types = Object.keys(BUILDING_VISUAL_REGISTRY);
    assert.equal(types.length, 9);
    for (const type of types) {
        const ctx = recCtx();
        const draw = sx => renderer.drawDrawable(ctx, {
            kind: 'building-column', building: { type }, entry: { id: 'building.' + type },
            wx: 103, wy: 207, column: { sx, sw: 8 },
        });
        patch.hasDaytimeLit = true;
        for (const sx of [0, 8, 16]) draw(sx);
        assert.deepEqual(ctx.draws.map(d => d.args[0]), [base, pane, 'weather', base, pane, 'weather', base, 'weather'], type);
        assert.deepEqual(ctx.draws[1].args, [pane, 0, 0, 2, 4, 106, 205, 2, 4]);
        assert.deepEqual(ctx.draws[4].args, [pane, 2, 0, 7, 4, 108, 205, 7, 4]);
        patch.hasDaytimeLit = false;
        draw(8);
        assert.equal(ctx.draws.length, 10);
    }
});

test('only a live smith on the contact frame strikes sparks and an empty roster clears the crest', t => {
    const sprite = new BuildingSprite({}, {}, {});
    t.after(() => sprite.dispose());
    const forge = { type: 'forge', isAgentVisiting: () => true };
    sprite.buildings = [forge];
    sprite.roomGlass.roomCount = () => 1;
    const meta = { cell: 92, groups: { strike: { rows: [0, 4], contactFrame: 2 } } };
    let frame = 0;
    const smith = new AgentSprite({ id: 'one', project: 'flint', status: 'working', currentTool: 'Edit' }, {
        assets: { getActionStrip: id => id === 'smith' ? { image: {}, meta } : null },
        deferInitialTarget: true,
    });
    Object.assign(smith, tileToWorld(0, 0), {
        _lastBuildingType: 'forge', _spriteIdentity: { spriteId: 'smith' },
        _poseCell: { source: 'strip', group: 'strike', sy: 0, meta },
        _actionStripFrame: () => frame,
    });
    sprite.agentSprites = [smith];
    sprite.assets.getEntry = () => ({ emitters: { forgeSpark: [104, 198] } });
    sprite.assets.getAnchor = () => [0, 0];
    sprite._buildingScreenCenter = () => ({ x: 0, y: 0 });
    sprite._restMaskShowing = () => false;
    sprite._buildingActivityInfo = () => ({ intensity: 1 });
    const sparks = () => {
        sprite._updateVisitorCounts();
        const ctx = recCtx();
        sprite._drawForgeEnhancement(ctx, (x, y) => ({ x, y }), forge);
        const emitters = [];
        sprite._spawnBuildingParticle = (_, type) => emitters.push(type);
        sprite._spawnEmittersFor(forge);
        assert.equal(emitters.filter(type => type === 'forgeSpark').length, ctx.fills.length ? 2 : 0);
        return ctx.fills.length;
    };
    assert.equal(sparks(), 0);
    frame = 2;
    assert.ok(sparks() > 0, 'contact starts before the next body draw');
    smith._poseCell.sy = 184;
    sprite.setZoom(0.75);
    assert.equal(sparks(), 0, 'Canvas overview has no visible hammer');
    smith.selected = true;
    assert.ok(sparks() > 0, 'selected smiths retain their full body');
    smith.selected = false;
    smith.gpuWorldEnabled = true;
    assert.ok(sparks() > 0, 'the GPU still draws the strike strip');
    smith.gpuWorldEnabled = false;
    frame = 3;
    sprite.setZoom(2);
    assert.equal(sparks(), 0, 'zooming back in cannot replay the last drawn contact');
    frame = 2;
    assert.equal(sprite._visitorRepoByType.get('forge').project, 'flint');
    smith.observation = { state: 'stale' };
    assert.equal(sparks(), 0);
    sprite.agentSprites = [];
    assert.equal(sparks(), 0);
    assert.equal(sprite._visitorRepoByType.size, 0);
});

test('Harbor cargo follows pending commits across branches even when village work and failures diverge', t => {
    const renderer = new BuildingSprite({}, {}, {});
    t.after(() => renderer.dispose());
    renderer.setHarborStatus({ failedPushActive: true, activeWorkingCount: 80 });
    function crates(rows) {
        renderer._onHarborUpdated(rows);
        const ctx = recCtx();
        renderer._drawHarborActivityMarkers(ctx, { x: 0, y: 0 }, { type: 'harbor' });
        return ctx.fills.filter(f => f.w === 10).length;
    }
    assert.equal(crates([{ project: 'a', failedPushes: 1 }]), 0);
    assert.equal(crates([{ project: 'b', pendingCommits: 2 }, { project: 'a', count: 1 }]), 3);
    assert.equal(crates([{ project: 'a', pendingCommits: 8 }]), 4);
    assert.equal(crates([]), 0);
});

test('a completion cannot tick another agent’s task or another keyed task of its own', () => {
    const r = Object.assign(Object.create(BuildingSprite.prototype), { _taskboardPapers: [] });
    const first = { agentId: 'A', taskKey: 'one' };
    r._pinTaskboardPaper(first, 1);
    r._completeTaskboardPaper({ ...first, agentId: 'B' }, 2);
    r._completeTaskboardPaper({ ...first, taskKey: 'two' }, 3);
    assert.deepEqual(r._taskboardPapers.map(p => p.status), ['pinned', 'completed', 'completed']);
    r._completeTaskboardPaper(first, 4);
    assert.equal(r._taskboardPapers[0].completedAt, 4);
});

test('the Portal steps one bright rune around the ring only during work', () => {
    const r = Object.assign(Object.create(BuildingSprite.prototype), {
        assets: { getAnchor: () => [0, 0] }, motionScale: 1,
        _latestRitual: () => null, _drawPortalRitual() {},
    });
    const rune = (frame, count) => {
        r.frame = frame;
        r._workingVisitorCountFor = () => count;
        const ctx = recCtx();
        r._drawFunctionalOverlay(ctx, { type: 'portal' }, { id: 'building.portal' }, 0, 0);
        return ctx.fills.filter(f => f.w === 3);
    };
    assert.equal(rune(0, 0).length, 0);
    assert.equal(rune(0, 1).length, 1);
    assert.deepEqual(rune(0, 1), rune(19, 1));
    assert.notDeepEqual(rune(0, 1), rune(20, 1));
    r.motionScale = 0;
    assert.deepEqual(rune(0, 1), rune(20, 1));
});

test('Command cloth, Mine pick and paper flutter use held pixel poses and graded landmark colours', async () => {
    const { evaluateGrade } = await import('../../claudeville/src/presentation/character-mode/GradeEvaluator.js');
    const r = Object.assign(Object.create(BuildingSprite.prototype), {
        frame: 0, motionScale: 1, _ungradedOverlay: true,
        atmosphereState: { weather: { windX: 1 } },
        _ritualsFor: () => [], partGates: { isOpen: () => true },
        _ritualFade: () => 1, _ritualProgress: () => 0.11,
        _taskboardPapers: [{ slotSeed: 1, status: 'completed', completedAt: Date.now() - 200 }],
        _drawOnTaskboardSlate: (ctx, point, key, paint) => paint(ctx, point(0, 0)),
    });
    const point = (x, y) => ({ x, y });
    const render = method => {
        const ctx = recCtx();
        method(ctx);
        assert.ok(ctx.fills.length > 0);
        assert.ok(ctx.fills.every(({ x, y, w, h }) => [x, y, w, h].every(Number.isInteger)));
        return ctx.fills;
    };
    const command = ctx => r._drawCommandRitual(ctx, point);
    const mine = ctx => r._drawMineRitual(ctx, point(80, 60), r._mineRailSpan(point), {});
    const flag = render(command), pick = render(mine);
    r.frame = 10;
    assert.deepEqual(render(command), flag);
    r.frame = 16;
    assert.notDeepEqual(render(command), flag);
    r.frame = 0;
    r.atmosphereState.lightGrade = evaluateGrade({ minuteOfDay: 0 });
    assert.notDeepEqual(render(command), flag);
    assert.notDeepEqual(render(mine), pick);
    render(ctx => r._drawTaskboardRitual(ctx, point));
});

test('slate view identity survives zoom glide and changes when the fleet changes', t => {
    const r = new BuildingSprite({}, {}, {});
    t.after(() => r.dispose());
    const ctx = recCtx(), raster = recCtx();
    let repaints = 0;
    raster.clearRect = () => repaints++;
    const canvas = { getContext: () => raster };
    const previous = globalThis.document;
    globalThis.document = { createElement: () => canvas };
    t.after(() => { globalThis.document = previous; });
    const board = { fleet: [{ agentId: 'one', text: 'Ship', done: 1, total: 2 }] };
    r._taskboardBoard = () => board;
    r._paintTaskboardChalk = () => {};
    const view = r._taskboardFleetView(board.fleet);
    view.toJSON = () => assert.fail('serialized a cached view');
    const draw = zoom => {
        ctx.getTransform = () => ({ a: zoom, d: zoom, b: 0, c: 0, e: 0, f: 0 });
        r.setZoom(zoom, 2);
        r._drawTaskboardBoard(ctx, (x, y) => ({ x, y }));
    };
    for (const zoom of [1.2, 1.37, 1.88, 2]) draw(zoom);
    assert.equal(repaints, 1);
    assert.equal(canvas.width, 172);
    assert.deepEqual(ctx.draws.map(d => d.args[7]), [104, 118, 162, 172]);
    board.fleet = [{ ...board.fleet[0], done: 2 }];
    draw(2);
    assert.equal(repaints, 2);
});

test('column slices are reusable and distinct, and disposal releases only local canvases', () => {
    const art = { width: 16, height: 8 };
    const r = new BuildingSprite({ getAnchor: () => [0, 0], get: () => art }, {}, {});
    const entry = { id: 'building.command', layers: { trim: { anchor: [8, 8] } } };
    const b = { type: 'command' };
    const column = sx => r.partDrawsFor(entry, b, 0, 0, 'column', null, [], { sx, sw: 8 })[0];
    r._partPassSerial = 1;
    const first = column(0), second = column(8);
    assert.deepEqual([first.sx, first.sw, second.sx, second.sw], [0, 8, 8, 8]);
    r._partPassSerial++;
    assert.equal(column(0), first);
    const owned = Array.from({ length: 10 }, () => ({ width: 3, height: 3 }));
    r._taskboardSlateRaster = { canvas: owned[0] };
    r._forgeWorkloadCache = { canvas: owned[1] };
    r._surfaceCodeCanvas = owned[2];
    r._cycleCache.set('one', { cycle: { canvas: owned[3] } });
    r._procParts = new Map([['one', { image: owned[4] }]]);
    r._statusCloths = new Map([['one', { canvas: owned[5] }]]);
    r._partChannelCache.set('one', { material: owned[6] });
    r.roomGlass._litPatches.set('one', { canvas: owned[7], emissiveCanvas: owned[8] });
    r.roofWeather._patches.set('one', { canvas: owned[9] });
    r.dispose();
    assert.ok(owned.every(c => c.width === 0 && c.height === 0));
    assert.equal(art.width, 16);
    assert.equal(r._frameColumnPartCache.size, 0);
});

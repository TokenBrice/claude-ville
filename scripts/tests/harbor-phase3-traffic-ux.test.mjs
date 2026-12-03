import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CONVOY_ECHELON_TILES,
    CONVOY_SWAY_BUDGET_TILES,
    CHECKS_PENNANT_HOLD_MS,
    HARBOR_MAIDEN_VOYAGES_META_KEY,
    HarborTraffic,
    convoyEchelonOffset,
    convoyPlateLabel,
    harborCanonicalRepoRoot,
    hullAlphaMask,
    normalizeHarborPullRequestEvent,
} from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { hullGeometry } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { harborWaterField, toTile, toWorld } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { departureTimeline, returnVoyageTile, shipReturnReachTiles } from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { christeningText } from '../../claudeville/src/presentation/character-mode/ChronicleMonuments.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { withPostcardFrame } from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { SIM_T0, commitEvent, hullSprites, pushEvent } from './support/harbor-sim.mjs';

// Phase 3 Wave 3B (plan items 3.1–3.4, HarborTraffic / IsometricRenderer
// half): the shared boomerang reach, late-join cast-off quiet, the
// isotropic convoy echelon, hull-local mask hit-testing, the fleet card's
// live wiring and anchor hand-off, linked-worktree PR repos and the orphan
// checks jetty fallback, the reserved convoy lead plate, the Home Waters
// dedupe and the Maiden Voyage summary-card title.

// ─── helpers ────────────────────────────────────────────────────────────────

// A 5-frame hull strip, 20 x 32 px per frame, waterline anchor (10, 29):
// in frame 2 a tall mast/sail column (lx 10, rows 0..21) and the hull body
// (lx 3..16, rows 22..29); every other frame fully drawn, so a hit that
// read a neighbouring frame would show.
const FRAME_W = 20;
const STRIP_H = 32;
function stripImage({ readable = true } = {}) {
    const width = FRAME_W * 5;
    const data = new Uint8ClampedArray(width * STRIP_H * 4);
    for (let y = 0; y < STRIP_H; y++) {
        for (let x = 0; x < width; x++) {
            const frame = Math.floor(x / FRAME_W);
            const lx = x % FRAME_W;
            const drawn = frame !== 2 || (lx === 10 && y <= 21) || (lx >= 3 && lx <= 16 && y >= 22 && y <= 29);
            data[(y * width + x) * 4 + 3] = drawn ? 255 : 0;
        }
    }
    const image = { width, height: STRIP_H };
    if (readable) image.getContext = () => ({ getImageData: () => ({ data }) });
    return image;
}

function strip(image = stripImage()) {
    return { image, frameWidth: FRAME_W, frameOffset: 0, anchorX: 10, anchorY: 29, key: 'test-hull' };
}

// A harbor with one drawn ship and its pooled hull item, as a frame's
// enumerate + hull pass leave them. The hull's geometry: x 190..209,
// y 271..300, frame 2 at sx 40.
function hitHarbor({ image = stripImage(), revealStep = 4, sprites = null, item: itemExtra = {} } = {}) {
    const harbor = new HarborTraffic(sprites ? { sprites } : {});
    const ship = { type: 'ship', id: 's1', project: '/w/hit', branch: 'main', status: 'docked', x: 200, y: 300 };
    const hull = strip(image);
    const pose = { id: 's1', strip: hull, baseStrip: hull, frame: 2, x: 200, y: 300, bob: 0, tide: 0, revealStep };
    harbor._hullFrameSerial = 7;
    harbor._hullItemPool.set('s1', { id: 's1', pose, frame: 7, frameSerial: 7, ...itemExtra });
    harbor._shipHitEntries = [ship];
    return { harbor, ship, pose };
}

function memoryStore(initial = {}) {
    const meta = new Map(Object.entries(initial));
    return {
        meta,
        async getMeta(key, fallback = null) { return meta.has(key) ? structuredClone(meta.get(key)) : fallback; },
        async setMeta(key, value) { meta.set(key, structuredClone(value)); },
    };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function recordingCtx() {
    const rects = [];
    const texts = [];
    let fillStyle = '#000000';
    return {
        rects, texts,
        globalAlpha: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic',
        shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
        get fillStyle() { return fillStyle; },
        set fillStyle(value) { fillStyle = value; },
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        save() {}, restore() {}, translate() {}, scale() {}, drawImage() {},
        measureText: text => ({ width: String(text).length * 6 }),
        fillRect(x, y, w, h) { rects.push({ x, y, w, h, fill: fillStyle }); },
        fillText(text) { texts.push(String(text)); },
    };
}

function agentAt(projectPath, gitEvents = [], extra = {}) {
    return { id: `agent:${projectPath}`, name: 'A', provider: 'claude', sessionId: `s:${projectPath}`, projectPath, gitEvents, ...extra };
}

// ─── 3.3 — hull-local mask hit-testing ──────────────────────────────────────

test('3.3: a tall sail texel hits where the old ellipse missed; a transparent corner misses', () => {
    const { harbor, ship } = hitHarbor();
    // The masthead column, 1 row under the frame top.
    assert.equal(harbor.hitTestShip(200, 272), ship, 'the sail pixel hits');
    assert.equal(harbor._ellipseHit(ship, 200, 272), false, 'the old ellipse never reached the sail top');
    // The frame's bottom-left corner beside the hull body: transparent.
    assert.equal(harbor.hitTestShip(190, 300), null, 'the transparent corner misses');
    assert.equal(harbor._ellipseHit(ship, 190, 300), true, 'where the old ellipse took the click');
    // Outside the frame altogether.
    assert.equal(harbor.hitTestShip(240, 300), null);
    harbor.dispose();
});

test('3.3: a stale pool entry and a hull dissolved below step 2 never take the click', () => {
    const stale = hitHarbor({ item: { frame: 6 } });
    assert.equal(stale.harbor.hitTestShip(200, 290), null, 'a pooled item the latest hull pass did not refresh');
    stale.harbor.dispose();
    for (const revealStep of [0, 1]) {
        const { harbor } = hitHarbor({ revealStep });
        assert.equal(harbor.hitTestShip(200, 290), null, `revealStep ${revealStep}`);
        harbor.dispose();
    }
    const half = hitHarbor({ revealStep: 2 });
    assert.equal(half.harbor.hitTestShip(200, 290), half.ship, 'half revealed hits on its whole silhouette');
    half.harbor.dispose();
});

test('3.3: the mask is the undissolved base strip even while the hull draws a dissolve step', () => {
    const base = strip();
    // The drawn (dissolved) strip has no readable pixels at all.
    const dissolved = { ...strip(stripImage({ readable: false })), reveal: 0.5, revealStep: 2 };
    const { harbor, ship, pose } = hitHarbor();
    pose.strip = dissolved;
    pose.baseStrip = base;
    pose.revealStep = 2;
    assert.equal(harbor.hitTestShip(200, 272), ship);
    assert.equal(harbor.hitTestShip(190, 300), null);
    harbor.dispose();
});

test('3.3: a finger\'s slop dilates the mask; a mouse keeps one texel', () => {
    const { harbor, ship } = hitHarbor();
    // 5 px right of the mast, above the hull body: transparent.
    assert.equal(harbor.hitTestShip(205, 280), null, 'mouse (slop 1) misses');
    assert.equal(harbor.hitTestShip(205, 280, { slop: 1 }), null);
    assert.equal(harbor.hitTestShip(205, 280, { slop: Math.ceil(22 / 4) }), ship, 'touch at z4 (slop 6) hits');
    // One texel off the mast is still a mouse hit.
    assert.equal(harbor.hitTestShip(201, 272), ship);
    // The slop also widens the frame bounds a finger may start from.
    assert.equal(harbor.hitTestShip(188, 295), null);
    assert.equal(harbor.hitTestShip(188, 295, { slop: 5 }), ship, 'a finger just left of the frame reaches the hull');
    harbor.dispose();
});

test('3.3: a hull behind a building never takes a click through the building\'s drawn pixels', () => {
    const sprites = {
        // The Lighthouse covers everything left of x 205.
        hitTest: (id, x) => id === 'building.lighthouse' && x < 205,
        assets: { getMask: () => ({}), getAnchor: () => [0, 0], get: () => null },
    };
    const building = { entry: { id: 'building.lighthouse' }, wx: 0, wy: 0 };
    const behind = hitHarbor({ sprites, item: { behindBuilding: true, behindBuildingDrawable: building } });
    assert.equal(behind.harbor.hitTestShip(200, 272), null, 'the tower covers the mast');
    assert.equal(behind.harbor.hitTestShip(206, 295), behind.ship, 'the uncovered hull still hits');
    behind.harbor.dispose();
    const clear = hitHarbor({ sprites, item: { behindBuilding: false } });
    assert.equal(clear.harbor.hitTestShip(200, 272), clear.ship);
    clear.harbor.dispose();
});

test('3.3: without a readable strip (or before any hull pass) the ship keeps the ellipse', () => {
    const unreadable = hitHarbor({ image: stripImage({ readable: false }) });
    assert.equal(hullAlphaMask(unreadable.pose.strip.image), null, 'no canvas in node: no mask');
    assert.equal(unreadable.harbor.hitTestShip(190, 300), unreadable.ship, 'ellipse fallback');
    assert.equal(unreadable.harbor.hitTestShip(200, 272), null);
    unreadable.harbor.dispose();
    const harbor = new HarborTraffic({});
    const ship = { type: 'ship', id: 'p1', project: '/w/p', branch: 'main', status: 'docked', x: 100, y: 100 };
    harbor._shipHitEntries = [ship];
    assert.equal(harbor.hitTestShip(100, 98), ship, 'a procedural stand-in (no hull pass) hits its ellipse');
    harbor.dispose();
});

test('3.3: shipWorldBounds is the hull\'s drawn frame (hullGeometry) when it has a pose', () => {
    const { harbor, ship, pose } = hitHarbor();
    const g = hullGeometry(pose);
    assert.deepEqual(harbor.shipWorldBounds(ship), { left: g.x, top: g.y, right: g.x + g.width, bottom: g.y + g.height });
    assert.deepEqual(harbor.shipWorldBounds(ship), { left: 190, top: 271, right: 210, bottom: 301 });
    harbor._hullItemPool.clear();
    const box = harbor.shipWorldBounds(ship);
    assert.ok(box.left < 200 && box.right > 200 && box.bottom === 308, 'the old box without a pose');
    harbor.dispose();
});

test('3.3: a real hull pass stamps every pooled item and the base strip on its pose', () => {
    const sprites = hullSprites();
    const harbor = new HarborTraffic({ sprites });
    const T = SIM_T0;
    harbor.reconcile([agentAt('/w/pass', [{ ...commitEvent('pass-c1'), project: '/w/pass', timestamp: T, completedAt: T }])], T);
    harbor.advance(16);
    const items = harbor.enumerateHullDrawables(T);
    assert.ok(items.length >= 1);
    for (const item of items) {
        assert.equal(item.frame, harbor._hullFrameSerial);
        assert.ok(item.pose.baseStrip?.image, 'the undissolved strip rides the pose');
    }
    harbor.dispose();
});

test('3.3: the renderer passes a mouse slop of 1 and a finger slop of ceil(22 / zoom)', () => {
    const seen = [];
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        canvas: { parentElement: {} },
        camera: { zoom: 2, worldToScreen: (x, y) => ({ x, y }), stopFollow() {} },
        agentSprites: new Map(),
        buildingRenderer: { hitTest: () => null, setHovered() {} },
        harborTraffic: { hitTestShip: (x, y, opts) => { seen.push(opts); return null; }, setHoveredShip() {} },
        isleLandmarks: { hitTestQuotaPillar: () => null },
        _invalidateIdleFrame() {},
        _closeFleetCard() {},
        _closeQuotaLedgerCard() {},
    });
    assert.equal(renderer._shipHitSlop(false), 1);
    assert.equal(renderer._shipHitSlop(true), 11);
    renderer._worldHoverInfo(10, 10);
    renderer._worldHoverInfo(10, 10, { touch: true });
    assert.deepEqual(seen.map(opts => opts?.slop), [1, 11]);
});

// ─── 3.1 — the boomerang reach, late-join quiet ─────────────────────────────

test('3.1: the drawn boomerang apex is the reducer\'s clearance-verified reach', () => {
    const sprites = hullSprites();
    const harbor = new HarborTraffic({ sprites });
    const T = SIM_T0;
    const agent = agentAt('/w/boom', [{ ...commitEvent('boom-c1'), project: '/w/boom', timestamp: T, completedAt: T }]);
    harbor.reconcile([agent], T);
    agent.gitEvents = [...agent.gitEvents, { ...pushEvent('boom-p1', 'rejected'), project: '/w/boom', timestamp: T + 2000, completedAt: T + 2000 }];
    harbor.reconcile([agent], T + 2000);
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'rejecting');
    assert.ok(ship, 'a rejected push boomerangs');
    const reach = shipReturnReachTiles(ship, { rejecting: true });
    assert.ok(reach >= 3.5 - 1e-6, `rejected reach ${reach} >= 3.5 t`);
    assert.equal(Number(ship.boomerangReachTiles), reach, 'persisted on the hull');
    // At the apex (end of the outbound leg) the drawn hull and the reducer's
    // deterministic sample agree.
    const apexAt = Number(ship.boomerangStartedAt) + 16000 - 1;
    const drawn = harbor._shipDrawable({ ...ship }, apexAt).payload;
    const sampled = returnVoyageTile(ship, apexAt, { startTile: harbor._shipStartTile(ship) });
    const tile = toTile(drawn.x, drawn.y);
    assert.ok(Math.hypot(tile.tileX - sampled.tileX, tile.tileY - sampled.tileY) < 0.05, 'drawn apex = reducer apex');
    harbor.dispose();
});

test('3.1: a late joiner casts off without a mooring puff or the beacon pulse', () => {
    const harbor = new HarborTraffic({});
    const base = { id: 'late', status: 'departing', castingOff: true, castOffProgress: 0.3 };
    assert.ok(harbor._castOffPuff(base), 'an on-time hull puffs');
    assert.equal(harbor._castOffPuff({ ...base, lateJoin: true }), null, 'a late joiner slips quietly');
    harbor.dispose();
});

// ─── 3.2 — isotropic tile-space echelon ─────────────────────────────────────

const openField = { clearance: () => 5 };

test('3.2: the echelon is one isotropic ground offset, never stretched down the iso slope', () => {
    const pos = toWorld(30, 10);
    // Heading screen-east: tile (+1, -1); its perpendicular is screen-vertical.
    const tail = toWorld(29, 11);
    const offset = convoyEchelonOffset(pos, tail, 1, { field: openField });
    assert.ok(offset, 'open water takes the full echelon');
    assert.ok(Math.abs(offset.tiles - CONVOY_ECHELON_TILES) < 1e-9);
    assert.ok(Math.abs(Math.hypot(offset.tileDX, offset.tileDY) - CONVOY_ECHELON_TILES) < 1e-9, 'its ground length is the echelon');
    assert.ok(Math.abs(offset.dx) < 1e-6, 'screen-vertical');
    assert.ok(Math.abs(Math.abs(offset.dy) - CONVOY_ECHELON_TILES * 16 * Math.SQRT2) < 1e-6, 'one tile of ground per 16 √2 px down the screen');
    // Projected back, the offset is the same ground distance whatever the heading.
    for (const [hx, hy] of [[1, 0], [0, 1], [1, 1], [1, -1], [-1, 0.4]]) {
        const from = toWorld(30 - hx, 10 - hy);
        const result = convoyEchelonOffset(pos, from, -1, { field: openField });
        const back = toTile(pos.x + result.dx, pos.y + result.dy);
        assert.ok(Math.abs(Math.hypot(back.tileX - 30, back.tileY - 10) - CONVOY_ECHELON_TILES) < 1e-6, `heading ${hx},${hy}`);
        // Perpendicular to the heading in tile space.
        assert.ok(Math.abs((back.tileX - 30) * hx + (back.tileY - 10) * hy) < 1e-6);
    }
});

test('3.2: the echelon keeps the hull\'s clearance plus the 3 px sway budget, stepping down or standing in line', () => {
    assert.ok(Math.abs(CONVOY_SWAY_BUDGET_TILES - 0.1326) < 0.001, '±3 px of sway is 0.133 t of ground');
    const pos = toWorld(30, 10);
    const tail = toWorld(29, 10);
    // Clearance falls off with the distance from the track: 1 - 2 d.
    const sloped = { clearance: (x, y) => 1 - 2 * Math.hypot(x - 30, y - 10) };
    const hullClearance = 0.3;
    const offset = convoyEchelonOffset(pos, tail, 1, { field: sloped, hullClearance });
    assert.ok(offset && offset.tiles < CONVOY_ECHELON_TILES, 'steps down from the full offset');
    const at = toTile(pos.x + offset.dx, pos.y + offset.dy);
    assert.ok(sloped.clearance(at.tileX, at.tileY) >= hullClearance + CONVOY_SWAY_BUDGET_TILES, 'displaced hull keeps clearance + sway');
    // Water exactly wide enough for the hull but not its weave: in line.
    const tight = { clearance: () => hullClearance + CONVOY_SWAY_BUDGET_TILES - 0.01 };
    assert.equal(convoyEchelonOffset(pos, tail, 1, { field: tight, hullClearance }), null);
    // The convoy lead (side 0) never steps aside.
    assert.equal(convoyEchelonOffset(pos, tail, 0, { field: openField }), null);
});

test('3.2: on the real water field every echelon stays clear of land and buoys', () => {
    const field = harborWaterField();
    let checked = 0;
    for (let tx = 20; tx <= 60; tx += 1.5) {
        for (let ty = -10; ty <= 30; ty += 1.5) {
            if (field.clearance(tx, ty) < 0.6) continue;
            const pos = toWorld(tx, ty);
            const tail = toWorld(tx - 0.7, ty + 0.3);
            for (const side of [1, -1]) {
                const offset = convoyEchelonOffset(pos, tail, side, { field, hullClearance: 0.45 });
                if (!offset) continue;
                const at = toTile(pos.x + offset.dx, pos.y + offset.dy);
                assert.ok(field.clearance(at.tileX, at.tileY) >= 0.45 + CONVOY_SWAY_BUDGET_TILES - 1e-9);
                checked++;
            }
        }
    }
    assert.ok(checked > 20, `sampled ${checked} echelons`);
});

// ─── 3.3 — fleet card wiring ────────────────────────────────────────────────

test('3.3: fleetCardModel passes the push batches and the checks into the card', () => {
    const harbor = new HarborTraffic({});
    const now = SIM_T0;
    harbor.state.batches.set('b1', { id: 'b1', project: '/w/card', branch: 'main', targetRef: 'release', remote: 'upstream', status: 'success' });
    harbor.state.ships.set('u1', { id: 'u1', project: '/w/card', branch: 'main', status: 'departing', batchId: 'b1', eventTime: now - 5000, departStartedAt: now - 1000 });
    harbor.state.ships.set('pr1', { id: 'pr1', project: '/w/card', branch: 'feat', status: 'anchored', prShip: true, isInbound: true, arrivingKind: 'pr', pr: 7, prUrl: 'https://github.com/o/r/pull/7', eventTime: now - 9000 });
    const underWay = harbor.fleetCardModel({ project: '/w/card', branch: 'main', shipId: 'u1' }, { now });
    assert.equal(underWay.mode, 'under-way');
    assert.match(underWay.underWay.target, /upstream\/release/, 'the batch\'s remote and ref reach the card');
    harbor._checksByShipId.set('pr1', { id: 'k1', project: '/w/card', pr: 7, outcome: 'fail', at: now - 100, source: 'run', counts: { failed: 2 } });
    const pr = harbor.fleetCardModel({ project: '/w/card', branch: 'feat', shipId: 'pr1' }, { now });
    assert.equal(pr.mode, 'pr-cutter');
    assert.equal(pr.pr.checks.outcome, 'fail');
    assert.equal(pr.pr.checks.source, 'run', 'the source survives');
    harbor._checksByShipId.set('pr1', { id: 'k2', project: '/w/card', pr: 7, outcome: 'pending', at: now - 50, source: 'pr' });
    assert.equal(harbor.fleetCardModel({ project: '/w/card', shipId: 'pr1' }, { now }).pr.checks.outcome, 'pending', 'a pending verdict reads too');
    harbor.dispose();
});

test('3.3: the checks version bumps on ingest, transfer and TTL expiry, never on a repeat', () => {
    const harbor = new HarborTraffic({});
    const now = SIM_T0;
    harbor.state.ships.set('pr1', { id: 'pr1', project: '/w/v', branch: 'feat', status: 'anchored', prShip: true, pr: 4, eventTime: now - 9000 });
    const v0 = harbor.getChecksVersion();
    const pass = { type: 'checks', id: 'c-pass', project: '/w/v', pr: 4, outcome: 'pass', completedAt: now };
    harbor.observeChecksEvents([pass], now);
    const v1 = harbor.getChecksVersion();
    assert.ok(v1 > v0, 'ingest bumps');
    assert.equal(harbor.checksStateForShip(harbor.state.ships.get('pr1'), now).outcome, 'pass');
    harbor.observeChecksEvents([pass], now + 10);
    assert.equal(harbor.getChecksVersion(), v1, 'the same verdict again: no bump');
    harbor._pruneChecksState(now + CHECKS_PENNANT_HOLD_MS + 1);
    assert.ok(harbor.getChecksVersion() > v1, 'TTL expiry bumps');
    assert.equal(harbor.checksStateForShip(harbor.state.ships.get('pr1'), now + CHECKS_PENNANT_HOLD_MS + 1), null);
    harbor.dispose();
});

function departingHarbor({ dockedAfter = false } = {}) {
    const harbor = new HarborTraffic({ sprites: hullSprites() });
    const T = SIM_T0;
    const agent = agentAt('/w/hand', [{ ...commitEvent('hand-c1'), project: '/w/hand', timestamp: T, completedAt: T }]);
    harbor.reconcile([agent], T);
    agent.gitEvents = [...agent.gitEvents, { ...pushEvent('hand-p1'), project: '/w/hand', timestamp: T + 2000, completedAt: T + 2000 }];
    harbor.reconcile([agent], T + 2000);
    if (dockedAfter) {
        agent.gitEvents = [...agent.gitEvents, { ...commitEvent('hand-c2'), project: '/w/hand', timestamp: T + 3000, completedAt: T + 3000 }];
        harbor.reconcile([agent], T + 3000);
    }
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'departing');
    assert.ok(ship, 'the push sails');
    return { harbor, ship, timeline: departureTimeline(ship) };
}

test('3.3: a card pinned to a departing hull follows it, then hands off at its dissolve', () => {
    const { harbor, ship, timeline } = departingHarbor({ dockedAfter: true });
    const query = { project: ship.project, branch: 'main', shipId: ship.id };
    assert.equal(harbor.fleetCardHandoff(query, timeline.dissolveStartAt - 1), query, 'follows the hull until its dissolve');
    assert.deepEqual(harbor.fleetCardHandoff(query, timeline.dissolveStartAt + 1), { project: ship.project, branch: 'main', shipId: null }, 'then its lane card');
    // Retired outright: the same hand-off.
    harbor.state.ships.delete(ship.id);
    assert.deepEqual(harbor.fleetCardHandoff(query, timeline.dissolveStartAt - 1), { project: ship.project, branch: 'main', shipId: null });
    harbor.dispose();
});

test('3.3: with nothing left docked in its lane the pinned card closes at the dissolve', () => {
    const { harbor, ship, timeline } = departingHarbor();
    const query = { project: ship.project, branch: 'main', shipId: ship.id };
    assert.equal(harbor.fleetCardHandoff(query, timeline.dissolveStartAt + 1), null);
    const lane = { project: ship.project, branch: 'main', shipId: null };
    assert.equal(harbor.fleetCardHandoff(lane, timeline.dissolveStartAt + 1), lane, 'a lane card is never re-targeted');
    harbor.dispose();
});

test('3.3: the renderer refreshes a pinned card on checks-only changes and once a second under way', () => {
    let checksVersion = 1;
    let models = 0;
    let mode = 'pr-cutter';
    let handoff = null;
    const refreshed = [];
    let closed = 0;
    const harbor = {
        _stateVersion: 3,
        getChecksVersion: () => checksVersion,
        fleetCardHandoff: (query) => (handoff === undefined ? null : handoff || query),
        fleetCardModel: () => { models++; return { mode, key: `k${models}` }; },
        fleetAnchor: () => null,
    };
    const card = { isOpen: true, query: null, refresh: model => refreshed.push(model), close: () => { closed++; card.isOpen = false; } };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        harborTraffic: harbor,
        _fleetCard: card,
        _fleetCardQuery: { project: '/w/r', branch: 'feat', shipId: 'pr1' },
        _fleetCardVersion: 3,
        _fleetCardChecksVersion: 1,
        _fleetCardMode: 'pr-cutter',
        _fleetCardRefreshedAt: Date.now(),
        camera: { worldToScreen: (x, y) => ({ x, y }) },
        _agentNameFor: () => '',
    });
    renderer._updateFleetCard();
    assert.equal(refreshed.length, 0, 'nothing changed');
    checksVersion = 2;
    renderer._updateFleetCard();
    assert.equal(refreshed.length, 1, 'a checks-only change refreshes the PR card');
    // Under way: a refresh once a second.
    mode = 'under-way';
    renderer._fleetCardMode = 'under-way';
    renderer._fleetCardRefreshedAt = Date.now() - 1001;
    renderer._updateFleetCard();
    assert.equal(refreshed.length, 2, 'the voyage progress ticks');
    renderer._updateFleetCard();
    assert.equal(refreshed.length, 2, 'not twice within the second');
    // Hand-off to the lane card, then auto-close.
    handoff = { project: '/w/r', branch: 'feat', shipId: null };
    renderer._updateFleetCard();
    assert.equal(refreshed.length, 3);
    assert.equal(renderer._fleetCardQuery, handoff);
    assert.equal(card.query, handoff);
    handoff = undefined;
    renderer._updateFleetCard();
    assert.equal(closed, 1, 'an empty lane closes the card');
});

// ─── 3.3 — linked-worktree PR repos and the orphan checks jetty ─────────────

const WT = '/w/repo-wt';
const ROOT = '/w/repo';

test('3.3: a PR opened from a linked worktree keeps its canonical repoRoot', () => {
    const agent = { projectPath: WT, repoRoot: ROOT };
    const pr = normalizeHarborPullRequestEvent({ type: 'pr', action: 'create', project: WT, number: 9, success: true, ts: 5 }, agent);
    assert.equal(pr.repoRoot, ROOT);
    assert.equal(pr.project, WT, 'the checkout is kept beside it');
    assert.equal(harborCanonicalRepoRoot({ project: '/w/other' }, agent), '', 'another checkout never borrows the session\'s repo');
    assert.equal(harborCanonicalRepoRoot({ project: WT, repoRoot: '/w/explicit' }, agent), '/w/explicit');
});

test('3.3: gh pr checks from a linked worktree reaches the PR cutter moored under its repo', () => {
    const harbor = new HarborTraffic({});
    const T = SIM_T0;
    const pr = { id: 'wt-pr', type: 'pr', action: 'create', project: WT, branch: 'feat', ts: T, url: 'https://github.com/o/r/pull/9', number: 9, status: 'success' };
    const checks = { id: 'wt-checks', type: 'checks', project: WT, pr: 9, outcome: 'pass', completedAt: T + 1000, source: 'pr' };
    const agent = agentAt(WT, [pr], { repoRoot: ROOT });
    harbor.reconcile([agent], T + 500);
    const cutter = [...harbor.state.ships.values()].find(ship => ship.prShip);
    assert.ok(cutter, 'the cutter moors');
    assert.equal(cutter.project, ROOT, 'under its canonical repo');
    agent.gitEvents = [pr, checks];
    harbor.reconcile([agent], T + 1500);
    assert.equal(harbor.checksStateForShip(cutter, T + 1500)?.outcome, 'pass', 'the worktree\'s checks match the cutter');
    assert.equal(harbor.jettyChecksMarks(T + 1500).length, 0, 'nothing orphaned');
    harbor.dispose();
});

test('3.3: orphan gh pr checks stand on the repo\'s jetty slip, keep their source, and clear or transfer', () => {
    const harbor = new HarborTraffic({});
    const now = SIM_T0;
    const fail = { type: 'checks', id: 'j-fail', project: '/w/jetty', pr: 3, outcome: 'fail', completedAt: now, source: 'pr' };
    harbor.observeChecksEvents([fail], now);
    let marks = harbor.jettyChecksMarks(now);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].outcome, 'fail');
    assert.equal(marks[0].source, 'pr');
    assert.deepEqual(marks[0].tile, harbor._repoSlipTile('/w/jetty'), 'on the repo\'s jetty slip');
    const brackets = harbor._failureBracketMarks(now);
    assert.ok(brackets.some(mark => mark.key === 'checks-jetty:/w/jetty' && mark.onShip === false && mark.status === 'failed'), 'the standing failure bracket');
    // A newer pass replaces it: the gold pennant drawable on the jetty.
    const pass = { ...fail, id: 'j-pass', outcome: 'pass', completedAt: now + 100 };
    harbor.observeChecksEvents([fail, pass], now + 100);
    marks = harbor.jettyChecksMarks(now + 100);
    assert.equal(marks[0].outcome, 'pass');
    assert.equal(harbor._failureBracketMarks(now + 100).some(mark => mark.key === 'checks-jetty:/w/jetty'), false);
    harbor._enumeratedFrame = -1;
    const pennant = harbor.enumerateDrawables(now + 100).find(d => d.payload?.type === 'checks-jetty');
    assert.ok(pennant, 'the gold checks pennant flies on the jetty');
    const slip = toWorld(marks[0].tile.tileX, marks[0].tile.tileY);
    assert.deepEqual([pennant.payload.x, pennant.payload.y], [slip.x, slip.y]);
    // The Lighthouse flash stays one-shot.
    assert.equal(harbor.consumeChecksPassFlash(), true);
    harbor.observeChecksEvents([fail, pass], now + 200);
    assert.equal(harbor.consumeChecksPassFlash(), false, 'a re-read pass never flashes twice');
    // A newer pending clears it.
    const pending = { ...fail, id: 'j-pending', outcome: 'pending', completedAt: now + 300 };
    harbor.observeChecksEvents([fail, pass, pending], now + 300);
    assert.equal(harbor.jettyChecksMarks(now + 300).length, 0, 'pending clears the jetty mark');
    // Expiry clears a standing one.
    harbor.observeChecksEvents([{ ...fail, id: 'j-fail-2', completedAt: now + 400 }], now + 400);
    assert.equal(harbor.jettyChecksMarks(now + 400).length, 1);
    const v = harbor.getChecksVersion();
    harbor._pruneChecksState(now + 400 + CHECKS_PENNANT_HOLD_MS + 1);
    assert.equal(harbor._jettyChecks.size, 0, 'expired');
    assert.ok(harbor.getChecksVersion() > v);
    harbor.dispose();
});

test('3.3: a jetty verdict transfers to the matching PR cutter once it moors', () => {
    const harbor = new HarborTraffic({});
    const now = SIM_T0;
    harbor.observeChecksEvents([{ type: 'checks', id: 't-pass', project: '/w/xfer', pr: 5, outcome: 'pass', completedAt: now, source: 'run' }], now);
    assert.equal(harbor.jettyChecksMarks(now).length, 1);
    harbor.state.ships.set('pr5', { id: 'pr5', project: '/w/xfer', branch: 'feat', status: 'anchored', prShip: true, pr: 5, eventTime: now + 10 });
    harbor._pruneChecksState(now + 20);
    assert.equal(harbor.jettyChecksMarks(now + 20).length, 0, 'the jetty mark is gone');
    const state = harbor.checksStateForShip(harbor.state.ships.get('pr5'), now + 20);
    assert.equal(state?.outcome, 'pass', 'the cutter carries it');
    assert.equal(state.source, 'run', 'with its source');
    // A cutter for another PR never takes it.
    harbor.observeChecksEvents([{ type: 'checks', id: 't-other', project: '/w/xfer', pr: 6, outcome: 'fail', completedAt: now + 30, source: 'pr' }], now + 30);
    assert.equal(harbor.jettyChecksMarks(now + 30)[0]?.pr, 6, 'PR #6 stays on the jetty');
    harbor.dispose();
});

// ─── 3.4 — the reserved convoy lead plate ───────────────────────────────────

test('3.4: the convoy lead plate reads repo → remote/ref · N', () => {
    assert.equal(convoyPlateLabel({ project: '/w/claude-ville', branch: 'main' }, { targetRef: 'main' }, 4), 'claude-ville → origin/main · 4');
    assert.equal(convoyPlateLabel({ project: '/w/claude-ville', branch: 'feat', pushRemote: 'upstream', pushRef: 'HEAD:refs/heads/release' }, null, 3), 'claude-ville → upstream/release · 3');
    assert.equal(convoyPlateLabel({ project: '/w/x', branch: 'main' }, { targetRef: 'origin/main' }, 2), 'x → origin/main · 2', 'never origin/origin/main');
    const long = convoyPlateLabel({ project: '/w/an-extremely-long-repository-name', branch: 'feature/a-very-long-branch-name-indeed' }, null, 12);
    assert.match(long, /→ .* · 12$/, 'the count never shrinks');
    assert.ok(long.length <= 16 + 3 + 24 + 5, 'the repo and target shrink from the middle');
});

function convoyHarbor() {
    const harbor = new HarborTraffic({});
    const leader = { type: 'ship', id: 'cvy-1', project: '/w/convoy', branch: 'main', status: 'departing', pushStatus: 'success', x: 900, y: 120, tailX: 890, tailY: 120, convoyLeader: true, convoy: { id: 'c', index: 0, visibleCount: 3, count: 3 }, batchId: 'cb' };
    const members = [leader, { ...leader, id: 'cvy-2', convoyLeader: false }, { ...leader, id: 'cvy-3', convoyLeader: false }];
    harbor.state.batches.set('cb', { id: 'cb', project: '/w/convoy', branch: 'main', targetRef: 'main', status: 'success' });
    harbor._convoyGroups.set('c', members.map(payload => ({ payload })));
    return { harbor, leader };
}

test('3.4: the convoy lead plate is reserved through _claimPlate and draws on its claim', () => {
    const { harbor, leader } = convoyHarbor();
    const claims = [];
    const claim = harbor._claimPlate.bind(harbor);
    harbor._claimPlate = (...args) => { claims.push(args); return claim(...args); };
    harbor.beginPlateFrame(1);
    assert.equal(claims.length, 1, 'one reservation, for the leader');
    assert.equal(claims[0][0].id, 'cvy-1');
    assert.equal(claims[0][6].forced, true, 'a convoy always names itself');
    assert.ok(harbor._convoyPlates.has('cvy-1'));
    assert.equal(harbor._plateBoxes.length, 1, 'its box blocks other plates');
    const ctx = recordingCtx();
    harbor._drawReleaseConvoyPlate(ctx, leader, 1, 1, { accent: '#4aa0d0' });
    assert.deepEqual(ctx.texts, ['convoy → origin/main · 3']);
    assert.equal(claims.length, 1, 'drawing claims nothing twice');
    assert.ok(!ctx.texts.some(text => /CVY/.test(text)), 'no unreserved CVY N plate');
    harbor.dispose();
});

test('3.4: the convoy plate stands down in postcards and Theatre, and replays its claim after the Canvas grade', () => {
    const postcard = convoyHarbor();
    withPostcardFrame(() => postcard.harbor.beginPlateFrame(1));
    assert.equal(postcard.harbor._convoyPlates.size, 0, 'postcard: nothing reserved');
    const card = recordingCtx();
    withPostcardFrame(() => postcard.harbor._drawReleaseConvoyPlate(card, postcard.leader, 1));
    assert.equal(card.rects.length, 0, 'postcard: nothing drawn');
    postcard.harbor.dispose();

    const stage = convoyHarbor();
    stage.harbor.setTheatreMode(true);
    stage.harbor.beginPlateFrame(1);
    assert.equal(stage.harbor._convoyPlates.size, 0, 'Theatre: nothing reserved');
    const staged = recordingCtx();
    stage.harbor._drawReleaseConvoyPlate(staged, stage.leader, 1);
    assert.equal(staged.rects.length + staged.texts.length, 0, 'Theatre: nothing drawn');
    stage.harbor.dispose();

    const canvas = convoyHarbor();
    canvas.harbor.beginPlateFrame(1);
    canvas.harbor._deferPlates = true;
    const depth = recordingCtx();
    canvas.harbor._drawReleaseConvoyPlate(depth, canvas.leader, 1, 1, { accent: '#4aa0d0' });
    canvas.harbor._deferPlates = false;
    assert.equal(depth.texts.length, 0, 'held back from the graded depth pass');
    const boxes = canvas.harbor._plateBoxes.length;
    const post = recordingCtx();
    assert.equal(canvas.harbor.drawPostGradePlates(post, 1), 1);
    assert.deepEqual(post.texts, ['convoy → origin/main · 3'], 'replayed after the grade');
    assert.equal(canvas.harbor._plateBoxes.length, boxes, 'the replay claims nothing');
    canvas.harbor.dispose();
});

// ─── 3.4 — Home Waters dedupe and the Maiden Voyage title ───────────────────

test('3.4: a live Keel Laid (maiden) banner never swallows a Home Waters christening', () => {
    const emitted = [];
    const off = eventBus.on('harbor:repo-christened', payload => emitted.push(payload));
    try {
        const now = SIM_T0;
        const harbor = new HarborTraffic({});
        harbor.setActiveBannerProbe(() => [{ tier: 'maiden', project: '/w/home', text: 'Keel Laid - home', expiresAt: now + 5000 }]);
        harbor._enqueueChristening({ project: '/w/home', repoName: 'home', tileX: 30, tileY: 10 }, now);
        assert.equal(emitted.length, 1, 'christened despite the Keel Laid banner');
        harbor.dispose();

        const dup = new HarborTraffic({});
        dup.setActiveBannerProbe(() => [{ tier: 'homeWaters', project: '/w/other', text: christeningText('home'), expiresAt: now + 5000 }]);
        dup._enqueueChristening({ project: '/w/home', repoName: 'home', tileX: 30, tileY: 10 }, now);
        assert.equal(emitted.length, 1, 'a live Home Waters banner for the repo dedupes it');
        dup.dispose();
    } finally {
        off?.();
    }
});

function landedBatch(id, project, extra = {}) {
    return { id, project, branch: 'main', status: 'success', startedAt: SIM_T0, sequence: 1, cargoCount: 2, shipIds: [], ...extra };
}

test('3.4: a repo\'s first live landed push folds "Maiden Voyage" into its summary card title, once', async () => {
    const store = memoryStore();
    const harbor = new HarborTraffic({});
    harbor.setMetaStore(store);
    await settle();
    harbor.state.batches.set('m1', landedBatch('m1', '/w/maiden'));
    harbor._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('m1'), true);
    assert.deepEqual(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY), ['/w/maiden'], 'persisted');
    const ctx = recordingCtx();
    harbor._drawSummaryCard(ctx, { width: 1280, height: 720 }, null, harbor.state.batches.get('m1'), SIM_T0 + 1000, {});
    assert.ok(ctx.texts.some(text => text.startsWith('Maiden Voyage · maiden · 2 commits')), ctx.texts.join(' | '));
    // The second push of the same repo is an ordinary card.
    harbor.state.batches.set('m2', landedBatch('m2', '/w/maiden', { startedAt: SIM_T0 + 5000, sequence: 2 }));
    harbor._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('m2'), false);
    const second = recordingCtx();
    harbor._drawSummaryCard(second, { width: 1280, height: 720 }, null, harbor.state.batches.get('m2'), SIM_T0 + 6000, {});
    assert.ok(second.texts.includes('2 commits pushed'));
    // A replayed push only records its repo; a failed one is not a landing.
    harbor.state.batches.set('r1', landedBatch('r1', '/w/replayed', { replayed: true }));
    harbor.state.batches.set('f1', landedBatch('f1', '/w/failed', { status: 'failed' }));
    harbor._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('r1'), false, 'a replay never earns the title');
    assert.equal(harbor.isMaidenVoyage('f1'), false);
    assert.ok(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY).includes('/w/replayed'), 'the replayed repo is remembered');
    assert.equal(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY).includes('/w/failed'), false);
    harbor.dispose();

    // A reload over the same store never titles the repo again.
    const reloaded = new HarborTraffic({});
    reloaded.setMetaStore(store);
    await settle();
    reloaded.state.batches.set('m3', landedBatch('m3', '/w/maiden'));
    reloaded.state.batches.set('m4', landedBatch('m4', '/w/replayed'));
    reloaded._observeMaidenVoyages();
    assert.equal(reloaded.isMaidenVoyage('m3'), false);
    assert.equal(reloaded.isMaidenVoyage('m4'), false, 'replayed history counted as its first voyage');
    reloaded.dispose();
});

test('3.4: before the history loads (or without a store) no card is titled', async () => {
    const harbor = new HarborTraffic({});
    harbor.state.batches.set('n1', landedBatch('n1', '/w/nostore'));
    harbor._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('n1'), false, 'no store: never');
    const store = memoryStore();
    harbor.setMetaStore(store);
    harbor._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('n1'), false, 'still loading');
    await settle();
    assert.equal(harbor.isMaidenVoyage('n1'), true, 'decided once loaded');
    harbor.dispose();
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CONVOY_ECHELON_TILES,
    CONVOY_SWAY_BUDGET_TILES,
    CHECKS_PENNANT_HOLD_MS,
    HARBOR_MAIDEN_VOYAGES_META_KEY,
    HarborTraffic,
    convoyEchelonOffset,
    convoyLateralOffset,
    harborShipClass,
    convoyPlateLabel,
    harborCanonicalRepoRoot,
    hullAlphaMask,
    normalizeHarborPullRequestEvent,
    reduceHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { hullGeometry } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { HARBOR_OPEN_SEA_CORRIDORS, harborHullClearance, harborWaterField, roadsteadMooringUnoccupied, toTile, toWorld } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { PR_QUAY_HOLD_MS, departureTimeline, returnVoyageTile, shipReturnReachTiles } from '../../claudeville/src/presentation/character-mode/HarborState.js';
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
    harbor._hullItemPool.set('s1', { id: 's1', pose, frameSerial: 7, ...itemExtra });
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
    const stale = hitHarbor({ item: { frameSerial: 6 } });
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
        assert.equal(item.frameSerial, harbor._hullFrameSerial);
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
    const sampled = returnVoyageTile(ship, apexAt, { startTile: harbor._motion._shipStartTile(ship) });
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
    harbor._ingest._checksByShipId.set('pr1', { id: 'k1', project: '/w/card', pr: 7, outcome: 'fail', at: now - 100, source: 'run', counts: { failed: 2 } });
    const pr = harbor.fleetCardModel({ project: '/w/card', branch: 'feat', shipId: 'pr1' }, { now });
    assert.equal(pr.mode, 'pr-cutter');
    assert.equal(pr.pr.checks.outcome, 'fail');
    assert.equal(pr.pr.checks.source, 'run', 'the source survives');
    harbor._ingest._checksByShipId.set('pr1', { id: 'k2', project: '/w/card', pr: 7, outcome: 'pending', at: now - 50, source: 'pr' });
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
    harbor._ingest._pruneChecksState(now + CHECKS_PENNANT_HOLD_MS + 1);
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

test('rewind drops the cast-off pose before the same ship reappears docked', t => {
    const { harbor, ship, timeline } = departingHarbor();
    t.after(() => harbor.dispose());
    const departing = harbor._shipDrawable(ship, timeline.castOffEndAt - 1).payload;
    assert.equal(departing.phase, 'casting-off');

    harbor.reset();
    const commit = { ...commitEvent(ship.id), project: ship.project, timestamp: SIM_T0, completedAt: SIM_T0 };
    harbor.reconcile([agentAt(ship.project, [commit])], SIM_T0);
    const docked = harbor.state.ships.get(ship.id);
    assert.equal(docked.status, 'docked');
    const pose = harbor._shipDrawable(docked, SIM_T0).payload;
    assert.equal(pose.phase, docked.phase);
    assert.equal(pose.tailX, docked.tailX);
    assert.equal(pose.tailY, docked.tailY);
});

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

test('18 matched merges draw distinct reserved berths and wait at their original moorings', t => {
    const harbor = new HarborTraffic({});
    t.after(() => harbor.dispose());
    harbor.setMotionScale(0);
    const reports = (action, ts) => Array.from({ length: 18 }, (_, i) => ({
        id: `${action}-${String(i + 1).padStart(2, '0')}`, project: ROOT, type: 'pr',
        action, number: i + 1, ts, success: true,
    }));
    const agent = agentAt(ROOT, reports('create', SIM_T0));
    harbor.reconcile([agent], SIM_T0);
    const original = harbor.state.ships;
    const mergedAt = SIM_T0 + 100;
    agent.gitEvents = [...agent.gitEvents, ...reports('merge', mergedAt)];
    for (const [now, count] of [[mergedAt, 18], [mergedAt + PR_QUAY_HOLD_MS + 1, 6]]) {
        harbor.reconcile([agent], now);
        assert.equal(harbor.state.ships.size, count);
        const drawn = [];
        for (const ship of harbor.state.ships.values()) {
            const mooring = original.get(ship.id).inboundRoadsteadTile;
            if (ship.arrivingKind === 'pr') {
                assert.deepEqual(ship.inboundRoadsteadTile, mooring);
                assert.equal(harbor._ingest._isPrShipMergedOrGone(ship), true);
            } else {
                assert.deepEqual(ship.prFromTile, mooring);
            }
            const { x, y } = harbor._shipDrawable(ship, now).payload;
            const tile = toTile(x, y);
            const target = ship.arrivingToTile || mooring;
            assert.ok(Math.hypot(tile.tileX - target.tileX, tile.tileY - target.tileY) < 1e-6);
            assert.ok(roadsteadMooringUnoccupied(tile, drawn), `overlap at ${ship.id}`);
            drawn.push(tile);
        }
    }
    harbor.reconcile([agent], mergedAt + 2 * (PR_QUAY_HOLD_MS + 1));
    assert.equal(harbor.state.ships.size, 0);
});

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
    assert.deepEqual(marks[0].tile, harbor._ingest._repoSlipTile('/w/jetty'), 'on the repo\'s jetty slip');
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
    harbor._ingest._pruneChecksState(now + 400 + CHECKS_PENNANT_HOLD_MS + 1);
    assert.equal(harbor._ingest._jettyChecks.size, 0, 'expired');
    assert.ok(harbor.getChecksVersion() > v);
    harbor.dispose();
});

test('3.3: a jetty verdict transfers to the matching PR cutter once it moors', () => {
    const harbor = new HarborTraffic({});
    const now = SIM_T0;
    harbor.observeChecksEvents([{ type: 'checks', id: 't-pass', project: '/w/xfer', pr: 5, outcome: 'pass', completedAt: now, source: 'run' }], now);
    assert.equal(harbor.jettyChecksMarks(now).length, 1);
    harbor.state.ships.set('pr5', { id: 'pr5', project: '/w/xfer', branch: 'feat', status: 'anchored', prShip: true, pr: 5, eventTime: now + 10 });
    harbor._ingest._pruneChecksState(now + 20);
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
        harbor._cards._enqueueChristening({ project: '/w/home', repoName: 'home', tileX: 30, tileY: 10 }, now);
        assert.equal(emitted.length, 1, 'christened despite the Keel Laid banner');
        harbor.dispose();

        const dup = new HarborTraffic({});
        dup.setActiveBannerProbe(() => [{ tier: 'homeWaters', project: '/w/other', text: christeningText('home'), expiresAt: now + 5000 }]);
        dup._cards._enqueueChristening({ project: '/w/home', repoName: 'home', tileX: 30, tileY: 10 }, now);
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
    harbor._cards._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('m1'), true);
    assert.deepEqual(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY), ['/w/maiden'], 'persisted');
    const ctx = recordingCtx();
    harbor._drawSummaryCard(ctx, { width: 1280, height: 720 }, null, harbor.state.batches.get('m1'), SIM_T0 + 1000, {});
    assert.ok(ctx.texts.some(text => text.startsWith('Maiden Voyage · maiden · 2 commits')), ctx.texts.join(' | '));
    // The second push of the same repo is an ordinary card.
    harbor.state.batches.set('m2', landedBatch('m2', '/w/maiden', { startedAt: SIM_T0 + 5000, sequence: 2 }));
    harbor._cards._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('m2'), false);
    const second = recordingCtx();
    harbor._drawSummaryCard(second, { width: 1280, height: 720 }, null, harbor.state.batches.get('m2'), SIM_T0 + 6000, {});
    assert.ok(second.texts.includes('2 commits pushed'));
    // A replayed push only records its repo; a failed one is not a landing.
    harbor.state.batches.set('r1', landedBatch('r1', '/w/replayed', { replayed: true }));
    harbor.state.batches.set('f1', landedBatch('f1', '/w/failed', { status: 'failed' }));
    harbor._cards._observeMaidenVoyages();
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
    reloaded._cards._observeMaidenVoyages();
    assert.equal(reloaded.isMaidenVoyage('m3'), false);
    assert.equal(reloaded.isMaidenVoyage('m4'), false, 'replayed history counted as its first voyage');
    reloaded.dispose();
});

test('3.4: before the history loads (or without a store) no card is titled', async () => {
    const harbor = new HarborTraffic({});
    harbor.state.batches.set('n1', landedBatch('n1', '/w/nostore'));
    harbor._cards._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('n1'), false, 'no store: never');
    const store = memoryStore();
    harbor.setMetaStore(store);
    harbor._cards._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('n1'), false, 'still loading');
    await settle();
    assert.equal(harbor.isMaidenVoyage('n1'), true, 'decided once loaded');
    harbor.dispose();
});

// ─── Phase 3 review fixes ───────────────────────────────────────────────────

test('3.4 fix: a repo whose push landed an hour ago (replayed, pruned in the same reduce) never titles its next live push "Maiden Voyage"', async () => {
    const run = async (store) => {
        const harbor = new HarborTraffic({ sprites: hullSprites() });
        harbor.setMetaStore(store);
        await settle();
        const T = SIM_T0;
        const P = '/w/old-hand';
        const agent = agentAt(P, [
            { ...commitEvent('oh-c0'), project: P, timestamp: T - 2 * 3600e3, completedAt: T - 2 * 3600e3 },
            { ...pushEvent('oh-p0'), project: P, timestamp: T - 3600e3, completedAt: T - 3600e3 },
        ]);
        harbor.reconcile([agent], T);
        assert.equal(harbor.state.batches.size, 0, 'the replayed batch is pruned in the reduce that saw it');
        agent.gitEvents = [...agent.gitEvents, { ...commitEvent('oh-c1'), project: P, timestamp: T + 1000, completedAt: T + 1000 }];
        harbor.reconcile([agent], T + 1000);
        agent.gitEvents = [...agent.gitEvents, { ...pushEvent('oh-p1'), project: P, timestamp: T + 2000, completedAt: T + 2000 }];
        harbor.reconcile([agent], T + 2000);
        const live = harbor.state.batches.get('push-batch:oh-p1');
        assert.ok(live && !live.replayed, 'the live push sails');
        assert.equal(harbor.isMaidenVoyage(live), false, 'history already holds a landing');
        const ctx = recordingCtx();
        harbor._drawSummaryCard(ctx, { width: 1280, height: 720 }, null, live, T + 3000, {});
        assert.ok(!ctx.texts.some(text => /Maiden Voyage/.test(text)), ctx.texts.join(' | '));
        assert.ok(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY).includes(P), 'the repo is recorded');
        harbor.dispose();
    };
    // A written (empty) history: the reducer's landing record alone decides.
    await run(memoryStore({ [HARBOR_MAIDEN_VOYAGES_META_KEY]: [] }));
    // First deploy (never written): the same.
    await run(memoryStore());
});

test('3.4 fix: history and the live push in one reduce still read as an old hand; a new repo still earns the title', async () => {
    const store = memoryStore({ [HARBOR_MAIDEN_VOYAGES_META_KEY]: [] });
    const harbor = new HarborTraffic({ sprites: hullSprites() });
    harbor.setMetaStore(store);
    await settle();
    const T = SIM_T0;
    const old = agentAt('/w/same-reduce', [
        { ...commitEvent('sr-c0'), project: '/w/same-reduce', timestamp: T - 2 * 3600e3, completedAt: T - 2 * 3600e3 },
        { ...pushEvent('sr-p0'), project: '/w/same-reduce', timestamp: T - 3600e3, completedAt: T - 3600e3 },
        { ...commitEvent('sr-c1'), project: '/w/same-reduce', timestamp: T - 1000, completedAt: T - 1000 },
    ]);
    const fresh = agentAt('/w/fresh', [{ ...commitEvent('fr-c1'), project: '/w/fresh', timestamp: T - 1000, completedAt: T - 1000 }]);
    harbor.reconcile([old, fresh], T - 500);
    old.gitEvents = [...old.gitEvents, { ...pushEvent('sr-p1'), project: '/w/same-reduce', timestamp: T, completedAt: T }];
    fresh.gitEvents = [...fresh.gitEvents, { ...pushEvent('fr-p1'), project: '/w/fresh', timestamp: T, completedAt: T }];
    harbor.reconcile([old, fresh], T);
    assert.equal(harbor.isMaidenVoyage('push-batch:sr-p1'), false);
    assert.equal(harbor.isMaidenVoyage('push-batch:fr-p1'), true, 'a repo with no landing on record sails its Maiden Voyage');
    harbor.dispose();
});

test('3.4 fix: on first deploy the repos already christened are presumed to have sailed', async () => {
    const store = memoryStore({ 'harbor.christenedRepos': ['/w/christened'] });
    const harbor = new HarborTraffic({});
    harbor.setMetaStore(store);
    await settle();
    assert.ok(store.meta.get(HARBOR_MAIDEN_VOYAGES_META_KEY).includes('/w/christened'), 'the seeded history is written at once');
    harbor.state.batches.set('k1', landedBatch('k1', '/w/christened'));
    harbor.state.batches.set('k2', landedBatch('k2', '/w/brand-new'));
    harbor._cards._observeMaidenVoyages();
    assert.equal(harbor.isMaidenVoyage('k1'), false);
    assert.equal(harbor.isMaidenVoyage('k2'), true);
    harbor.dispose();
    // A written history (even one missing the repo) is never re-seeded.
    const later = new HarborTraffic({});
    const written = memoryStore({ [HARBOR_MAIDEN_VOYAGES_META_KEY]: [], 'harbor.christenedRepos': ['/w/christened'] });
    later.setMetaStore(written);
    await settle();
    later.state.batches.set('k3', landedBatch('k3', '/w/christened'));
    later._cards._observeMaidenVoyages();
    assert.equal(later.isMaidenVoyage('k3'), true);
    later.dispose();
});

test('3.3 fix: a PR-less `run` pass never lands on a PR cutter opened after it; the jetty keeps it', () => {
    const harbor = new HarborTraffic({});
    const T = SIM_T0;
    harbor.observeChecksEvents([{ type: 'checks', id: 'run-pass', project: '/w/run', outcome: 'pass', completedAt: T, source: 'run' }], T);
    assert.equal(harbor.jettyChecksMarks(T)[0]?.source, 'run');
    const cutter = { id: 'pr7', project: '/w/run', branch: 'feat', status: 'anchored', prShip: true, pr: 7, prCreatedAt: T + 10 * 60e3, eventTime: T + 10 * 60e3 };
    harbor.state.ships.set('pr7', cutter);
    const at = T + 10 * 60e3 + 50;
    harbor._ingest._pruneChecksState(at);
    harbor.observeChecksEvents([{ type: 'checks', id: 'run-pass', project: '/w/run', outcome: 'pass', completedAt: T, source: 'run' }], at);
    assert.equal(harbor.checksStateForShip(cutter, at), null, 'no checks pennant on PR #7');
    assert.equal(harbor.checksForFleetCard(cutter, at), null, 'nor on its card');
    const marks = harbor.jettyChecksMarks(at);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].outcome, 'pass');
    assert.equal(marks[0].source, 'run', 'the jetty keeps the run pass');
    // A PR-less `gh pr checks` read before the cutter opened stays too ...
    harbor.observeChecksEvents([{ type: 'checks', id: 'pr-early', project: '/w/run', outcome: 'fail', completedAt: T + 60e3, source: 'pr' }], at);
    assert.equal(harbor.checksStateForShip(cutter, at), null);
    // ... one read after it opened reaches the cutter.
    harbor.observeChecksEvents([{ type: 'checks', id: 'pr-late', project: '/w/run', outcome: 'fail', completedAt: T + 11 * 60e3, source: 'pr' }], T + 11 * 60e3);
    assert.equal(harbor.checksStateForShip(cutter, T + 11 * 60e3)?.outcome, 'fail');
    // A numbered result for another PR never does.
    const other = new HarborTraffic({});
    other.state.ships.set('pr8', { ...cutter, id: 'pr8', pr: 8 });
    other.observeChecksEvents([{ type: 'checks', id: 'p9', project: '/w/run', pr: 9, outcome: 'pass', completedAt: at, source: 'pr' }], at);
    assert.equal(other.checksStateForShip(other.state.ships.get('pr8'), at), null);
    assert.equal(other.jettyChecksMarks(at)[0]?.pr, 9);
    other.dispose();
    harbor.dispose();
});

test('3.3 fix: PR #12 going pending never clears PR #11\'s failure on the jetty; a failure shows ahead of a pass', () => {
    const harbor = new HarborTraffic({});
    const T = SIM_T0;
    const fail11 = { type: 'checks', id: 'f11', project: '/w/multi', pr: 11, outcome: 'fail', completedAt: T, source: 'pr' };
    const pending12 = { type: 'checks', id: 'p12', project: '/w/multi', pr: 12, outcome: 'pending', completedAt: T + 100, source: 'pr' };
    harbor.observeChecksEvents([fail11], T);
    harbor.observeChecksEvents([fail11, pending12], T + 100);
    let marks = harbor.jettyChecksMarks(T + 100);
    assert.equal(marks.length, 1, 'one indicator per slip');
    assert.equal(marks[0].pr, 11);
    assert.equal(marks[0].outcome, 'fail', 'PR #11\'s failure stays visible');
    assert.ok(harbor._failureBracketMarks(T + 100).some(mark => mark.key === 'checks-jetty:/w/multi'));
    // A newer pass for PR #12: the failure still leads.
    const pass12 = { ...pending12, id: 'ok12', outcome: 'pass', completedAt: T + 200 };
    harbor.observeChecksEvents([fail11, pending12, pass12], T + 200);
    marks = harbor.jettyChecksMarks(T + 200);
    assert.equal(marks[0].pr, 11);
    assert.equal(marks[0].outcome, 'fail');
    // PR #11 going pending clears its own slot only: PR #12's pass shows.
    const pending11 = { ...fail11, id: 'p11', outcome: 'pending', completedAt: T + 300 };
    harbor.observeChecksEvents([fail11, pending11, pass12], T + 300);
    marks = harbor.jettyChecksMarks(T + 300);
    assert.equal(marks[0].pr, 12);
    assert.equal(marks[0].outcome, 'pass');
    assert.equal(harbor._failureBracketMarks(T + 300).some(mark => mark.key === 'checks-jetty:/w/multi'), false);
    harbor.dispose();
});

test('3.3 fix: a push-failure bracket and a checks-failure bracket never stack on one jetty slip', () => {
    const harbor = new HarborTraffic({});
    const T = SIM_T0;
    harbor.state.pushEvents.set('slip-push', { id: 'slip-push', project: '/w/slip', status: 'failed', batchId: null, eventTime: T - 1000 });
    harbor.observeChecksEvents([{ type: 'checks', id: 'slip-checks', project: '/w/slip', pr: 4, outcome: 'fail', completedAt: T, source: 'pr' }], T);
    const marks = harbor._failureBracketMarks(T).filter(mark => !mark.onShip);
    assert.equal(marks.length, 1, marks.map(mark => mark.key).join(', '));
    const tiles = new Set(marks.map(mark => `${mark.tile.tileX},${mark.tile.tileY}`));
    assert.equal(tiles.size, marks.length, 'one bracket per slip');
    // The push failure resolved: the checks bracket takes the slip.
    harbor.state.pushEvents.delete('slip-push');
    assert.ok(harbor._failureBracketMarks(T).some(mark => mark.key === 'checks-jetty:/w/slip'));
    harbor.dispose();
});

test('3.1 fix: a departing hull frozen at stack10 keeps the stack10 strip with a 1-commit badge', () => {
    const ship = { id: 'lead', project: '/w/tier', branch: 'main', status: 'departing', departTierKey: 'stack10', departCargoCount: 1, visualPackSize: 12 };
    const shipClass = harborShipClass(ship);
    assert.equal(shipClass.key, 'stack10', 'the dock tier\'s hull art');
    assert.equal(shipClass.spriteId, 'prop.harborShip.stack10');
    assert.equal(shipClass.badge, '1x', 'the badge carries the departing count');
    assert.equal(shipClass.packSize, 1);
    // Without a frozen key a 1-hull pack keeps the count-derived stack.
    assert.equal(harborShipClass({ ...ship, status: 'docked', departTierKey: null, visualPackSize: 7 }).key, 'stack5');
});

test('3.1 fix: a return reads the reducer-bound origin, home and corridor (boomerangFromTile / HomeTile / ExitId)', () => {
    const sprites = hullSprites();
    const harbor = new HarborTraffic({ sprites });
    const T = SIM_T0;
    const agent = agentAt('/w/bound', [{ ...commitEvent('bound-c1'), project: '/w/bound', timestamp: T, completedAt: T }]);
    harbor.reconcile([agent], T);
    agent.gitEvents = [...agent.gitEvents, { ...pushEvent('bound-p1', 'rejected'), project: '/w/bound', timestamp: T + 2000, completedAt: T + 2000 }];
    harbor.reconcile([agent], T + 2000);
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'rejecting');
    assert.ok(ship);
    const field = harborWaterField();
    const slip = harbor._motion._shipStartTile(ship);
    const from = field.nearestClear({ tileX: slip.tileX + 1.5, tileY: slip.tileY - 1 }, harborHullClearance(ship));
    const home = field.nearestClear({ tileX: slip.tileX - 0.8, tileY: slip.tileY + 0.6 }, harborHullClearance(ship));
    const exitId = Object.keys(HARBOR_OPEN_SEA_CORRIDORS).find(id => id === 'open-sea.ne') || Object.keys(HARBOR_OPEN_SEA_CORRIDORS)[0];
    const bound = { ...ship, boomerangFromTile: from, boomerangHomeTile: home, boomerangExitId: exitId };
    const reducerShip = { ...bound, departExitId: exitId };
    const startedAt = Number(ship.boomerangStartedAt);
    for (const dt of [4000, 15999, 20000, 26000]) {
        const drawn = harbor._shipDrawable({ ...bound }, startedAt + dt).payload;
        const sampled = returnVoyageTile(reducerShip, startedAt + dt, { startTile: from, homeTile: home });
        const tile = toTile(drawn.x, drawn.y);
        assert.ok(Math.hypot(tile.tileX - sampled.tileX, tile.tileY - sampled.tileY) < 0.05, `t+${dt}: drawn (${tile.tileX.toFixed(2)}, ${tile.tileY.toFixed(2)}) = reducer (${sampled.tileX.toFixed(2)}, ${sampled.tileY.toFixed(2)})`);
    }
    harbor.dispose();
});

test('3.2 fix: echelon + sway are validated together; the weave scales down even where the echelon stepped to 0', () => {
    const pos = toWorld(30, 10);
    const tail = toWorld(29, 11);
    const hullClearance = 0.45;
    // Steep shores: no echelon fits, and the full 3 px weave would beach the hull.
    const steep = { clearance: (x, y) => 1 - 5 * Math.hypot(x - 30, y - 10) };
    assert.equal(convoyEchelonOffset(pos, tail, 1, { field: steep, hullClearance }), null, 'the echelon steps down to 0');
    for (const side of [0, 1, -1]) {
        const lateral = convoyLateralOffset(pos, tail, { sway: 3, side, field: steep, hullClearance });
        assert.equal(lateral.echelon, null);
        assert.ok(lateral.swayScale < 1, `side ${side}: the weave scales down`);
        const at = toTile(pos.x + lateral.dx, pos.y + lateral.dy);
        assert.ok(steep.clearance(at.tileX, at.tileY) >= hullClearance, `side ${side}: drawn clearance >= hull clearance`);
    }
    // Open water keeps the whole weave and the echelon.
    const open = convoyLateralOffset(pos, tail, { sway: 3, side: 1, field: openField, hullClearance });
    assert.equal(open.swayScale, 1);
    assert.ok(open.echelon);
});

test('3.2 fix: on the real water field the drawn convoy position (echelon + weave) keeps the hull clearance', () => {
    const field = harborWaterField();
    const hullClearance = 0.45;
    let checked = 0;
    for (let tx = 20; tx <= 60; tx += 0.75) {
        for (let ty = -10; ty <= 30; ty += 0.75) {
            if (field.clearance(tx, ty) < hullClearance) continue;
            const pos = toWorld(tx, ty);
            const tail = toWorld(tx - 0.7, ty + 0.3);
            for (const side of [0, 1, -1]) {
                for (const sway of [3, -3]) {
                    const lateral = convoyLateralOffset(pos, tail, { sway, side, field, hullClearance });
                    const at = toTile(pos.x + lateral.dx, pos.y + lateral.dy);
                    assert.ok(field.clearance(at.tileX, at.tileY) >= hullClearance, `(${tx}, ${ty}) side ${side} sway ${sway}`);
                    checked++;
                }
            }
        }
    }
    assert.ok(checked > 100, `sampled ${checked}`);
});

test('3.4 fix: convoy plate claims clear every frame, stay above the chevrons and claim the measured width', () => {
    const { harbor, leader } = convoyHarbor();
    harbor._convoyPlates.set('stale-convoy', { label: 'x', width: 48, place: { lift: 0, dx: 0 } });
    harbor.beginPlateFrame(1);
    assert.equal(harbor._convoyPlates.has('stale-convoy'), false, 'last frame\'s claims are gone');
    assert.equal(harbor._convoyPlates.size, 1);
    harbor._convoyGroups.clear();
    harbor.beginPlateFrame(1);
    assert.equal(harbor._convoyPlates.size, 0, 'nothing accumulates');
    // Every slot taken: the forced plate still never drops under its chevrons.
    harbor._convoyGroups.set('c', [{ payload: leader }, { payload: { ...leader, id: 'cvy-2', convoyLeader: false } }, { payload: { ...leader, id: 'cvy-3', convoyLeader: false } }]);
    const claims = [];
    const claim = harbor._claimPlate.bind(harbor);
    harbor._claimPlate = (...args) => { claims.push(args); return claim(...args); };
    harbor._cards._plateMeasure = { get font() { return 'test-wide-font'; }, set font(_) {}, measureText: text => ({ width: String(text).length * 9 }) };
    harbor._plateBoxes.push({ x0: -1e6, x1: 1e6, y0: -1e6, y1: 1e6 });
    const reserved = harbor._reserveConvoyPlate(leader, 1);
    assert.equal(claims.at(-1)[6].above, true);
    assert.ok(reserved.place.lift >= 0, `lift ${reserved.place.lift} stays above`);
    const label = 'convoy → origin/main · 3';
    assert.equal(reserved.width, label.length * 9 + 12, 'the measured width, not a 6 px/char estimate');
    assert.equal(claims.at(-1)[3], reserved.width, 'the claimed box is that width');
    harbor.dispose();
});

test('3.3 fix: a hull behind a building whose mask has not loaded never takes the click', () => {
    const sprites = {
        hitTest: () => false,
        assets: { getMask: () => null, getAnchor: () => [0, 0], get: () => null },
    };
    const building = { entry: { id: 'building.lighthouse' }, wx: 0, wy: 0 };
    const behind = hitHarbor({ sprites, item: { behindBuilding: true, behindBuildingDrawable: building } });
    assert.equal(behind.harbor._marks._buildingMaskTest(building), true, 'no mask yet: covers all');
    assert.equal(behind.harbor.hitTestShip(206, 295), null);
    behind.harbor.dispose();
});

test('3.3 fix: hover agrees with click — a ship in front of a building takes the hover', () => {
    let shipHit = { id: 'front', project: '/w/h', branch: 'main' };
    const hovered = [];
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        canvas: { parentElement: {} },
        camera: { zoom: 2, worldToScreen: (x, y) => ({ x, y }), stopFollow() {} },
        agentSprites: new Map(),
        buildingRenderer: { hitTest: () => ({ type: 'harbor' }), setHovered: b => hovered.push(b), worldBounds: () => null },
        harborTraffic: {
            hitTestShip: () => shipHit,
            setHoveredShip() {},
            shipTooltip: ship => `ship ${ship.id}`,
            shipWorldBounds: () => ({ left: 0, top: 0, right: 10, bottom: 10 }),
        },
        isleLandmarks: { hitTestQuotaPillar: () => null },
        _buildingVisitorTooltip: () => 'the harbor',
        _invalidateIdleFrame() {},
    });
    assert.equal(renderer._worldHoverInfo(5, 5).key, 'ship:front', 'the ship wins over the building behind it');
    assert.equal(hovered.at(-1), null, 'the building is not hovered');
    shipHit = null;
    assert.equal(renderer._worldHoverInfo(5, 5).key, 'building:harbor', 'a miss falls through to the building');
});

test('09-02: harbor ingest prefers settled commits, _shipPrNumber checks prNumber first, inbound ships skip commit index, overflow reconciles, and _shipDrawable never mutates ships', () => {
    const T = SIM_T0;
    const harbor = new HarborTraffic({});

    // 1. Settled commit beats pending copy with same normalized id even when pending appeared first.
    harbor.reconcile([
        { id: 'a1', project: '/w/settled', gitEvents: [{ id: 'c-same', type: 'commit', project: '/w/settled', timestamp: T }] },
        { id: 'a2', project: '/w/settled', gitEvents: [{ id: 'c-same', type: 'commit', project: '/w/settled', sha: 'abc1234', success: true, timestamp: T + 10 }] },
    ], T + 20);
    const settledShip = [...harbor.state.ships.values()].find(s => s.project === '/w/settled');
    assert.equal(settledShip?.sha, 'abc1234');

    // 2. _shipPrNumber reads ship.prNumber first and ignores free-text `#N` in titles.
    assert.equal(harbor._ingest._shipPrNumber({ prNumber: 17, label: 'PR fixes #99' }), 17);
    assert.equal(harbor._ingest._shipPrNumber({ prNumber: null, label: 'PR fixes #99' }), null);
    assert.equal(harbor._ingest._shipPrNumber({ label: 'PR #42' }), 42);

    // 3. Inbound pull/fetch ships never swallow a commit sharing the same project/label.
    let state = reduceHarborTrafficState(null, [
        { id: 'pull-1', type: 'pull', project: '/w/inb', branch: 'main', sha: 'feedface1234', success: true, timestamp: T },
        { id: 'commit-1', type: 'commit', project: '/w/inb', branch: 'main', sha: 'feedface1234', success: true, timestamp: T + 100 },
    ], { now: T + 200 });
    const inbShips = [...state.ships.values()].filter(s => s.project === '/w/inb');
    assert.equal(inbShips.filter(s => s.isInbound).length, 1);
    assert.equal(inbShips.filter(s => !s.isInbound && s.gitKind === 'commit').length, 1);

    // 4. Overflow counts (including aggregate and containment-only pushes) clear on complete snapshots & containment pushes.
    state.overflowDockCounts.set('/w/ov\x1fmain\x1fharbor', {
        project: '/w/ov', branch: 'main', waitingZone: 'harbor', quayIndex: 0,
        count: 3, failedCount: 0, earliestEventTime: T, latestEventTime: T + 50, aggregate: false,
    });
    state.overflowDockCounts.set('\x00other-repositories', {
        project: 'Additional repositories', branch: '', waitingZone: 'harbor', quayIndex: 0,
        count: 2, failedCount: 0, earliestEventTime: T, latestEventTime: T + 50, aggregate: true,
    });
    const afterContainment = reduceHarborTrafficState(state, [
        { id: 'push-ov', type: 'push', project: '/w/ov', status: 'success', landedShas: ['aaaa1111'], timestamp: T + 100, completedAt: T + 100 },
    ], { now: T + 200 });
    assert.equal(afterContainment.overflowDockCounts.has('/w/ov\x1fmain\x1fharbor'), false);
    const afterCompleteEmpty = reduceHarborTrafficState(afterContainment, [], { now: T + 300, complete: true });
    assert.equal(afterCompleteEmpty.overflowDockCounts.size, 0);

    // 5. Partial-pack return split reassigns visualPackLeadId so the split ship renders visibly.
    let packState = reduceHarborTrafficState(null, [
        { id: 'p-c1', type: 'commit', project: '/w/pack', branch: 'main', sha: '1111aaaa', success: true, timestamp: T },
        { id: 'p-c2', type: 'commit', project: '/w/pack', branch: 'main', sha: '2222bbbb', success: true, timestamp: T + 10 },
        { id: 'p-fail', type: 'push', project: '/w/pack', branch: 'main', status: 'rejected', timestamp: T + 20 },
    ], { now: T + 30 });
    const packShips = [...packState.ships.values()];
    assert.equal(packShips.length, 2);
    packShips[0].visualPackLeadId = packShips[0].id;
    packShips[0].visualPackSize = 2;
    packShips[0].departCargoCount = 2;
    packShips[1].visualPackLeadId = packShips[0].id;
    packShips[1].visualPackSize = 1;
    packState = reduceHarborTrafficState(packState, [
        { id: 'p-retry', type: 'push', project: '/w/pack', branch: 'main', status: 'success', landedShas: ['2222bbbb'], timestamp: T + 100, completedAt: T + 100 },
    ], { now: T + 120 });
    const survivingLead = packState.ships.get('p-c1');
    assert.equal(survivingLead.status, 'rejecting');
    assert.equal(survivingLead.visualPackLeadId, survivingLead.id);
    assert.equal(survivingLead.visualPackSize, 1);
    assert.equal(survivingLead.departCargoCount, 1);
    const splitFollower = packState.ships.get(packShips[1].id);
    assert.equal(splitFollower.status, 'departing');
    assert.equal(splitFollower.visualPackLeadId, splitFollower.id, 'split returning member becomes its own visible leader');

    // 6. _shipDrawable never mutates tailX, tailY or phase onto reducer-owned state.ships.
    harbor.state = packState;
    harbor.invalidateStateCache(T + 150);
    const beforeTailX = splitFollower.tailX;
    const beforePhase = splitFollower.phase;
    const drawable = harbor._shipDrawable(splitFollower, T + 150);
    assert.ok(Number.isFinite(drawable.payload.tailX));
    assert.equal(splitFollower.tailX, beforeTailX, 'reducer ship.tailX is untouched');
    assert.equal(splitFollower.phase, beforePhase, 'reducer ship.phase is untouched');
    harbor.dispose();
});

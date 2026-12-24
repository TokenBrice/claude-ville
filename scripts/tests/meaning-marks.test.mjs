// W7.2 outcome chits, W7.4 squad standards + repo ground course, W7.6 ambient
// shared-file knots (The Living Isle, batch 2).
import test from 'node:test';
import assert from 'node:assert/strict';

import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';
import { FAILURE } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import {
    CHEVRON_ROWS,
    drawSelectionChevron,
    groundMarkDepth,
    groundRingPlan,
    SELECTED_RING_GOLD,
    selectedRingStamp,
    selectionChevronClearance,
    statusArcStamp,
} from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { drawFamilyTethers, resolveSquads, squadCordChildIds, squadPennonSide, SQUAD_MIN_CHILDREN, SQUAD_TETHER_PATTERNS } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';
import { MarkGovernor, MarkTier, PRESSURE_LEVELS, setActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { drawSquadPennon } from '../../claudeville/src/presentation/character-mode/PixelPennant.js';
import { tileToWorld, worldToTile } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { AMBIENT_KNOT_LIMIT, RelationshipState, ambientFileKnots } from '../../claudeville/src/presentation/character-mode/RelationshipState.js';
import { drawSharedFileOverlapLabel } from '../../claudeville/src/presentation/character-mode/SharedFileKnot.js';

const NOW = 1_000_000;

function building(tileX, tileY) {
    return { position: { tileX, tileY }, width: 4, height: 4, entrance: { tileX: tileX + 2, tileY: tileY + 3 } };
}

function activityWithWorld() {
    const world = {
        buildings: new Map([
            ['taskboard', building(10, 10)],
            ['forge', building(20, 10)],
            ['archive', building(30, 10)],
            ['command', building(40, 10)],
        ]),
    };
    return new LandmarkActivity({ world });
}

function result(id, exitCode, building = 'taskboard', tool = 'bash') {
    return { id, agentId: 'agent-1', tool, exitCode, completedAt: NOW, building };
}

function outcomes(activity) {
    return [...activity.items.values()].filter(item => item.type === 'outcome');
}

test('W7.2: only a real exit code lands a chit, at the owning building', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    activity._observeToolResult(result('none', null), NOW);
    activity._observeToolResult(result('undef', undefined), NOW);
    activity._observeToolResult(result('nan', 'abc'), NOW);
    activity._observeToolResult(result('nobuilding', 1, null), NOW);
    activity._observeToolResult(result('unknownbuilding', 1, 'lighthouse'), NOW);
    assert.equal(outcomes(activity).length, 0, 'absence is never success; unknown homes land nothing');

    activity._observeToolResult(result('fail', 1), NOW);
    activity._observeToolResult(result('pass', 0, 'forge'), NOW);
    activity._observeToolResult(result('fail', 1), NOW + 5);
    const [fail, pass] = outcomes(activity);
    assert.equal(outcomes(activity).length, 2, 'a repeated result id stamps once');
    assert.equal(fail.building, 'taskboard');
    assert.equal(fail.failed, true);
    assert.equal(fail.detail, 'exit 1');
    assert.equal(pass.building, 'forge', 'the Forge gate is gone: every building, the Forge included');
    assert.equal(pass.failed, false);
    assert.equal(pass.detail, '');
});

// RG-2 — red is a real non-zero exit. A code derived from an error flag is a
// refusal, and a search that exited 1 printing nothing found no match: both
// land the hollow stone and never show an exit code.
test('RG-2: flag results and silent search misses are neutral chits, never a red exit', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    // At most two per door: a door keeps only its newest four chits.
    const shell = (id, exitCode, detail, door, extra = {}) => ({ ...result(id, exitCode, door, 'Bash'), detail, exitCodeSource: 'exit', ...extra });
    activity._observeToolResult({ ...result('refused', 1, 'forge', 'Edit'), detail: 'src/a.js', exitCodeSource: 'flag' }, NOW);
    activity._observeToolResult(shell('rg-miss', 1, 'rg -n "foo|bar" src', 'archive', { noOutput: true }), NOW);
    activity._observeToolResult(shell('pipe-miss', 1, 'cat notes.txt | grep TODO', 'taskboard', { noOutput: true }), NOW);
    activity._observeToolResult(shell('rg-said', 1, 'rg -n foo src', 'command', { noOutput: false }), NOW);
    activity._observeToolResult(shell('rg-unknown', 1, 'rg -n foo src', 'archive'), NOW);
    activity._observeToolResult(shell('rg-error', 2, 'rg -n foo missing/', 'taskboard', { noOutput: true }), NOW);
    activity._observeToolResult(shell('then-test', 1, 'npm test && rg foo', 'command', { noOutput: true }), NOW);
    const byId = new Map(outcomes(activity).map(item => [item.id.replace('outcome:', ''), item]));
    const read = id => [byId.get(id).failed, byId.get(id).neutral, byId.get(id).detail];
    assert.deepEqual(read('refused'), [false, true, 'refused'], 'a flag-only failure claims no exit code');
    assert.deepEqual(read('rg-miss'), [false, true, 'no match'], 'a quoted pipe is part of the pattern');
    assert.deepEqual(read('pipe-miss'), [false, true, 'no match'], 'the last stage sets the exit');
    assert.deepEqual(read('rg-said'), [true, false, 'exit 1'], 'output with exit 1: a real failure');
    assert.deepEqual(read('rg-unknown'), [true, false, 'exit 1'], 'unknown output stays a failure');
    assert.deepEqual(read('rg-error'), [true, false, 'exit 2'], 'exit 2 is a search error');
    assert.deepEqual(read('then-test'), [true, false, 'exit 1'], 'the first command is no search');
});

test('W7.2: the chit subscribes to tool:result on the bus', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    eventBus.emit('tool:result', result('bus-1', 2, 'archive'));
    assert.equal(outcomes(activity).length, 1);
    activity.dispose();
    eventBus.emit('tool:result', result('bus-2', 2, 'archive'));
    assert.equal(outcomes(activity).length, 0, 'disposed: unsubscribed and cleared');
});

test('W7.2: per-kind cap 10, newest four per door, TTL 18 s', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    for (let i = 0; i < 6; i++) activity._observeToolResult(result(`tb-${i}`, i % 2), NOW + i);
    const board = outcomes(activity).filter(item => item.building === 'taskboard');
    assert.equal(board.length, 4, 'a door holds its newest four');
    assert.deepEqual(board.map(item => item.id).sort(), ['outcome:tb-2', 'outcome:tb-3', 'outcome:tb-4', 'outcome:tb-5']);
    assert.equal(new Set(board.map(item => item.slot)).size, 4, 'the four never share a place');

    for (const type of ['forge', 'archive', 'command']) {
        for (let i = 0; i < 4; i++) activity._observeToolResult(result(`${type}-${i}`, 0, type), NOW + 10 + i);
    }
    assert.equal(outcomes(activity).length, 10, 'per-kind cap 10');
    assert.equal(outcomes(activity).filter(item => item.building === 'taskboard').length, 0, 'the oldest go first');

    activity._expireItems(NOW + 13 + 18_000 - 1);
    assert.equal(outcomes(activity).length > 0, true);
    activity._expireItems(NOW + 13 + 18_000 + 1);
    assert.equal(outcomes(activity).length, 0, 'gone after 18 s');
});

test('W7.2: failure paints the broken bracket, success the stone residue', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    const paints = [];
    const ctx = {
        globalAlpha: 1,
        fillStyle: '',
        save() {},
        restore() {},
        fillRect() { paints.push(this.fillStyle); },
    };
    activity.draw(ctx, { payload: { type: 'outcome', id: 'a', building: 'taskboard', failed: true, x: 100, y: 100, alpha: 1 } });
    assert.ok(paints.includes(FAILURE), 'failure stamp in the failure red');
    paints.length = 0;
    activity.draw(ctx, { payload: { type: 'outcome', id: 'b', building: 'taskboard', failed: false, x: 100, y: 100, alpha: 1 } });
    assert.ok(paints.length > 0);
    assert.ok(!paints.includes(FAILURE), 'success never borrows the failure red');
});

test('W7.2: chit rows stand on the door ground, stepped back where the door tile is hidden', t => {
    const activity = activityWithWorld();
    t.after(() => activity.dispose());
    // The forge's entrance tile (22, 13) is open ground: its centre is the anchor.
    assert.deepEqual(activity._entranceGround('forge'), tileToWorld(22.5, 13.5));
    // The Task board's door-front sits under the curtain wall: back 1.5 tiles.
    assert.deepEqual(activity._entranceGround('taskboard'), tileToWorld(12.5, 12));
    for (let i = 0; i < 4; i++) activity._observeToolResult(result(`row-${i}`, i % 2, 'archive'), NOW + i);
    const ground = activity._entranceGround('archive');
    for (const item of outcomes(activity)) {
        const at = activity._itemPosition(item, NOW + 1000);
        // One row in front of the chip rows (which end 5 texels below the
        // door ground), still within the door's own and the next tile.
        const dx = Math.abs(at.x - ground.x);
        const dy = at.y - ground.y;
        assert.ok(dy >= 16 && dy <= 17 && dx <= 20, `outcome ${item.id} stands in front of the chip rows`);
    }
});

function sprite(id, extra = {}) {
    return { agent: { id, ...extra.agent }, x: extra.x ?? 0, y: extra.y ?? 0, isArrivalPending: () => Boolean(extra.pending) };
}

test('W7.4: a squad is a live parent with >= 2 live children, each holding a distinct shape', () => {
    assert.equal(SQUAD_MIN_CHILDREN, 2);
    const sprites = new Map([
        ['p1', sprite('p1')], ['c1', sprite('c1')], ['c2', sprite('c2')],
        ['p2', sprite('p2')], ['c3', sprite('c3')],
        ['p3', sprite('p3')], ['c4', sprite('c4')], ['c5', sprite('c5', { pending: true })],
        ['p4', sprite('p4')], ['c6', sprite('c6')], ['c7', sprite('c7', { agent: { isDeparted: true } })],
        ['p5', sprite('p5')], ['c8', sprite('c8')], ['c9', sprite('c9')],
    ]);
    const families = new Map([
        ['p1', new Set(['c1', 'c2'])],
        ['p2', new Set(['c3'])],
        ['p3', new Set(['c4', 'c5'])],
        ['p4', new Set(['c6', 'c7'])],
        ['p5', new Set(['c8', 'c9'])],
        ['gone', new Set(['c1', 'c2'])],
    ]);
    const registry = new Map();
    const squads = resolveSquads(families, sprites, { registry });
    assert.deepEqual(squads.map(squad => squad.parentId), ['p1', 'p5']);
    assert.notEqual(squads[0].shape, squads[1].shape, 'two live squads never share a shape');
    for (const squad of squads) assert.ok(squad.shape >= 0 && squad.shape < SQUAD_TETHER_PATTERNS.length);

    // Sticky: a new squad never moves an existing one off its shape.
    const before = new Map(squads.map(squad => [squad.parentId, squad.shape]));
    sprites.set('c10', sprite('c10'));
    families.set('p2', new Set(['c3', 'c10']));
    const again = resolveSquads(families, sprites, { registry });
    assert.equal(again.length, 3);
    for (const squad of again) {
        if (before.has(squad.parentId)) assert.equal(squad.shape, before.get(squad.parentId));
    }
    assert.equal(new Set(again.map(squad => squad.shape)).size, 3);

    // A squad that falls below two children leaves the registry.
    families.set('p5', new Set(['c8']));
    resolveSquads(families, sprites, { registry });
    assert.equal(registry.has('p5'), false);
});

function recordingCtx() {
    const fills = [];
    return {
        fills,
        globalAlpha: 1,
        fillStyle: '',
        save() {},
        restore() {},
        fillRect(x, y, w, h) { fills.push({ x, y, w, h, alpha: this.globalAlpha, color: this.fillStyle }); },
    };
}

function squadSprite(id, x, y) {
    return { ...sprite(id, { x, y }), thoughtRepoAccent: () => '#5aa0d8', _stableContentWidth: () => 28 };
}

test('W7.4: squad cords lie on the ground, feet to feet, and drop out between close bodies', () => {
    const leader = squadSprite('lead', 0, 0);
    const far = squadSprite('far', 160, 80); // 5 tiles off
    const near = squadSprite('near', 32, 16); // one tile off
    const sprites = new Map([['lead', leader], ['far', far], ['near', near]]);
    const relationship = { parentToChildren: new Map([['lead', new Set(['far', 'near'])]]) };
    const ctx = recordingCtx();
    drawFamilyTethers(ctx, { relationship, agentSprites: sprites, motionScale: 0 });
    const cord = ctx.fills.filter(fill => fill.alpha < 1);
    assert.ok(cord.length > 0, 'the far child is tethered');
    for (const fill of cord) {
        // On the straight ground run from the leader's feet to the far child's
        // (a lit texel), or its keyline one texel under it.
        const along = (fill.x * 160 + fill.y * 80) / (160 * 160 + 80 * 80);
        assert.ok(Math.abs(fill.y - 1 - along * 80) <= 2, `cord texel (${fill.x}, ${fill.y}) on the ground line`);
        assert.ok(fill.y >= 0, 'never lifted above the feet');
        for (const body of [leader, far]) {
            const inside = ((fill.x - body.x) / 12) ** 2 + ((fill.y - body.y - 1) / 5) ** 2 <= 1;
            assert.ok(!inside, 'broken under every member footprint');
        }
    }
    assert.ok(cord.every(fill => Math.abs(fill.y - fill.x / 2) <= 3), 'no cord toward the one-tile neighbour');
});

// FK-3 — a squad grammar past seven: every member carries the notch, cords
// are admitted per squad (all of them up to four children, one per building
// cluster above that, every one while the leader is selected or hovered),
// and reduced motion admits exactly what motion does.
function fleet(n, { buildings = 1, selected = false } = {}) {
    const lead = { ...squadSprite('lead', 0, 0), selected };
    const sprites = new Map([['lead', lead]]);
    const kids = new Set();
    for (let i = 0; i < n; i++) {
        const angle = (i / n) * Math.PI * 2;
        const child = squadSprite(`c${String(i).padStart(2, '0')}`, Math.round(Math.cos(angle) * 400), Math.round(Math.sin(angle) * 200));
        child._lastBuildingType = `building-${i % buildings}`;
        child.behavior = { building: child._lastBuildingType, arrivedAt: 1 }; // arrived at its slot
        sprites.set(child.agent.id, child);
        kids.add(child.agent.id);
    }
    return { lead, sprites, kids, relationship: { parentToChildren: new Map([['lead', kids]]) } };
}

function notchTips(ctx, color = '#5aa0d8') {
    // The notch's one-texel tip, lit in the squad accent at full alpha.
    return ctx.fills.filter(fill => fill.w === 1 && fill.h === 1 && fill.alpha === 1 && fill.color === color);
}

for (const n of [8, 23]) {
    test(`FK-3: a squad of ${n} notches every member and cords one member per building cluster`, () => {
        const { lead, sprites, kids, relationship } = fleet(n, { buildings: 3 });
        const corded = squadCordChildIds(lead, [...kids], sprites);
        assert.equal(corded.size, 3, 'one cord per building cluster');
        const selected = fleet(n, { buildings: 3, selected: true });
        assert.equal(squadCordChildIds(selected.lead, [...selected.kids], selected.sprites).size, n, 'the selected leader shows the whole squad');

        for (const motionScale of [1, 0]) {
            const governor = new MarkGovernor();
            governor.beginFrame({ pressureLevel: PRESSURE_LEVELS.GLYPHS, motionScale });
            let admits = 0;
            const admit = governor.admit.bind(governor);
            governor.admit = (...args) => { admits++; return admit(...args); };
            setActiveMarkGovernor(governor);
            const ctx = recordingCtx();
            try {
                drawFamilyTethers(ctx, { relationship, agentSprites: sprites, motionScale });
            } finally {
                setActiveMarkGovernor(null);
            }
            assert.equal(admits, 1, 'the squad is admitted once, not once per cord');
            assert.equal(notchTips(ctx).length, n + 1, 'a notch under the leader and every member');
        }
    });
}

test('FK-3: the focused squad keeps its cords at the secondary cap in a saturated region', () => {
    for (const focus of ['selected', 'hovered']) {
        const { lead, sprites, relationship } = fleet(8, { buildings: 3 });
        lead[focus] = true;
        const governor = new MarkGovernor();
        governor.beginFrame({ pressureLevel: PRESSURE_LEVELS.GLYPHS, motionScale: 1 });
        for (let i = 0; i < 10; i++) governor.admit(MarkTier.SECONDARY, 0, 1);
        setActiveMarkGovernor(governor);
        const ctx = recordingCtx();
        try {
            drawFamilyTethers(ctx, { relationship, agentSprites: sprites, motionScale: 1 });
        } finally {
            setActiveMarkGovernor(null);
        }
        const cord = ctx.fills.filter(fill => fill.alpha < 1);
        assert.ok(cord.length > 0, `${focus}: the focused squad draws its cords`);
        // SQUAD_TETHER_ALPHA 0.88 × the 0.78 cap, in 1/16 steps (neutral lighting).
        const expected = Math.round(0.88 * 0.78 * 16) / 16;
        assert.ok(cord.every(fill => Math.abs(fill.alpha - expected) < 1e-9), `${focus}: at the cap`);
    }
    // Unfocused, the same saturated region refuses the squad.
    const { sprites, relationship } = fleet(8, { buildings: 3 });
    const governor = new MarkGovernor();
    governor.beginFrame({ pressureLevel: PRESSURE_LEVELS.GLYPHS, motionScale: 1 });
    for (let i = 0; i < 10; i++) governor.admit(MarkTier.SECONDARY, 0, 1);
    setActiveMarkGovernor(governor);
    const ctx = recordingCtx();
    try {
        drawFamilyTethers(ctx, { relationship, agentSprites: sprites, motionScale: 1 });
    } finally {
        setActiveMarkGovernor(null);
    }
    assert.equal(ctx.fills.filter(fill => fill.alpha < 1).length, 0);
});

test('FK-3: walkers and stranded members cluster where they are, recorded arrivals by their building', () => {
    const lead = squadSprite('lead', 0, 0);
    const sprites = new Map([['lead', lead]]);
    const ids = [];
    const add = (id, x, y, extra) => { sprites.set(id, Object.assign(squadSprite(id, x, y), extra)); ids.push(id); };
    const enRoute = { building: 'forge', arrivedAt: null };
    // Two walkers in different districts, both bound for the forge.
    add('w1', 400, 200, { moving: true, _lastBuildingType: 'forge', behavior: enRoute });
    add('w2', -400, 200, { moving: true, _lastBuildingType: 'forge', behavior: enRoute });
    // Two whose route failed far apart: standing still, no arrival recorded.
    add('f1', 600, -100, { moving: false, _lastBuildingType: 'forge', behavior: enRoute });
    add('f2', -600, -100, { moving: false, _lastBuildingType: 'forge', behavior: enRoute });
    // Three arrived at the archive, apart from one another.
    for (const [id, x, y] of [['s1', 300, -150], ['s2', 340, -130], ['s3', 380, -110]]) {
        add(id, x, y, { moving: false, _lastBuildingType: 'archive', behavior: { building: 'archive', arrivedAt: 5 } });
    }
    // An arrival recorded for an earlier building does not count for this one.
    add('old', -300, -300, { moving: false, _lastBuildingType: 'forge', behavior: { building: 'archive', arrivedAt: 5 } });
    assert.deepEqual([...squadCordChildIds(lead, ids, sprites)].sort(), ['f1', 'f2', 'old', 's1', 'w1', 'w2']);
});

test('FK-3: two routes failing diagonally just short of their Forge slots keep two cords', () => {
    // The reviewer's case: both within 1.5 tiles of their slots, in separate
    // tile clusters, neither recorded an arrival.
    const lead = squadSprite('lead', 0, 0);
    const sprites = new Map([['lead', lead]]);
    const ids = [];
    for (const [id, slot] of [['d1', { tileX: 10, tileY: 2 }], ['d2', { tileX: 2, tileY: 10 }], ['p1', { tileX: -6, tileY: -6 }], ['p2', { tileX: -9, tileY: 3 }], ['p3', { tileX: 3, tileY: -9 }]]) {
        const at = tileToWorld({ tileX: slot.tileX + 1, tileY: slot.tileY + 1 }); // one diagonal step short
        sprites.set(id, Object.assign(squadSprite(id, at.x, at.y), {
            moving: false,
            _lastBuildingType: 'forge',
            _lastTargetTile: slot,
            behavior: { building: 'forge', arrivedAt: null },
        }));
        ids.push(id);
    }
    const corded = squadCordChildIds(lead, ids, sprites);
    assert.ok(corded.has('d1') && corded.has('d2'), 'separate tile clusters, separate cords');
});

test('FK-3: a small squad cords every far member; reduced motion keeps region admission', () => {
    const { lead, sprites, kids } = fleet(4, { buildings: 1 });
    assert.equal(squadCordChildIds(lead, [...kids], sprites).size, 4);
    for (const motionScale of [1, 0]) {
        const governor = new MarkGovernor();
        governor.beginFrame({ pressureLevel: PRESSURE_LEVELS.FULL, motionScale });
        const drawn = Array.from({ length: 10 }, () => governor.admit(MarkTier.SECONDARY, 10, 10)).filter(gate => gate.draw);
        assert.equal(drawn.length, 7, `motionScale ${motionScale}: the region cap holds`);
    }
});

test('FK-3: a session- team whose members share one parent is that parent squad, not a ring', t => {
    const agents = new Map([
        ['lead', { id: 'lead', parentSessionId: null, teamName: null }],
        ['m1', { id: 'm1', parentSessionId: 'lead', teamName: 'session-lead' }],
        ['m2', { id: 'm2', parentSessionId: 'lead', teamName: 'session-lead' }],
        ['x1', { id: 'x1', parentSessionId: 'lead', teamName: 'session-mixed' }],
        ['x2', { id: 'x2', parentSessionId: 'other', teamName: 'session-mixed' }],
        ['b1', { id: 'b1', parentSessionId: 'lead', teamName: 'Gather Blue' }],
        ['b2', { id: 'b2', parentSessionId: 'lead', teamName: 'Gather Blue' }],
    ]);
    const state = new RelationshipState({ agents });
    t.after(() => state.dispose());
    state.reconcile({ agentSprites: new Map() });
    const snapshot = state.getSnapshot();
    assert.deepEqual([...snapshot.teamToMembers.keys()].sort(), ['Gather Blue', 'session-mixed']);
    assert.deepEqual([...snapshot.parentToChildren.get('lead')].sort(), ['b1', 'b2', 'm1', 'm2', 'x1']);
});

test('W7.4: the standard stands beside the leader feet, mirrored away from a covering neighbour', () => {
    const leader = squadSprite('lead', 0, 0);
    const sprites = new Map([['lead', leader]]);
    assert.equal(squadPennonSide(leader, sprites), 1, 'right by default');
    sprites.set('east', squadSprite('east', 24, 10));
    assert.equal(squadPennonSide(leader, sprites), -1, 'a body in front on the right sends it left');
    sprites.set('west', squadSprite('west', -24, 10));
    assert.equal(squadPennonSide(leader, sprites), 1, 'both sides covered: right');
    sprites.delete('east');
    sprites.delete('west');
    sprites.set('behind', squadSprite('behind', 24, -30));
    assert.equal(squadPennonSide(leader, sprites), 1, 'a body behind the pole never hides it');

    for (const facing of [1, -1]) {
        const ctx = recordingCtx();
        drawSquadPennon(ctx, 20, 0, { accent: '#5aa0d8', facing });
        const bottom = Math.max(...ctx.fills.map(fill => fill.y + fill.h - 1));
        const top = Math.min(...ctx.fills.map(fill => fill.y));
        assert.equal(bottom, 0, 'the pole foot stands on the given ground row');
        assert.ok(bottom - top <= 13, 'a short standard, knee to hip');
        const cloth = ctx.fills.filter(fill => fill.color === '#5aa0d8');
        assert.ok(cloth.length > 0);
        for (const fill of cloth) {
            assert.ok(facing > 0 ? fill.x > 20 : fill.x + fill.w - 1 < 20, `cloth flies to the ${facing > 0 ? 'right' : 'left'}`);
        }
    }
});

test('W7.4 + villager-look: action-needed rings win, WORKING/WAITING carry static arcs, IDLE is ring-free', () => {
    const repo = '#5aa0d8';
    assert.deepEqual(groundRingPlan({ status: AgentStatus.WORKING, repo }).map(ring => ring.kind), ['working']);
    assert.deepEqual(groundRingPlan({ status: AgentStatus.WAITING, repo }).map(ring => ring.kind), ['waiting']);
    assert.deepEqual(groundRingPlan({ status: AgentStatus.IDLE, repo }).map(ring => ring.kind), [], 'IDLE stands on shadow-only feet');
    assert.deepEqual(groundRingPlan({ status: AgentStatus.IDLE, repo: null }).map(ring => ring.kind), []);
    assert.deepEqual(groundRingPlan({ status: AgentStatus.WORKING, repo, routineStatus: false }).map(ring => ring.kind), ['repo'], 'shed routine arc falls back to repo course');
    for (const status of [AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED]) {
        const kinds = groundRingPlan({ status, repo }).map(ring => ring.kind);
        assert.deepEqual(kinds, ['status'], `${status}: no routine or repo course under an action-needed ring`);
    }
    const selected = groundRingPlan({ status: AgentStatus.WORKING, repo, selected: true });
    assert.deepEqual(selected.map(ring => ring.kind), ['working', 'selected']);
    assert.ok(selected[0].pad < selected[1].pad, 'the working arc sits inside the selection ring');
    const withStatus = groundRingPlan({ status: AgentStatus.WAITING_ON_USER, repo: null })[0];
    assert.ok(groundRingPlan({ repo })[0].pad < withStatus.pad, 'the repo course sits inside the status ring');
    // A teammate's Claude Code colour takes the repo course's place, whatever it does.
    const crew = '#5f86b8';
    for (const status of [AgentStatus.IDLE, AgentStatus.COMPLETED]) {
        assert.deepEqual(groundRingPlan({ status, repo, crew }), [{ kind: 'crew', pad: 2, color: crew }]);
    }
    assert.deepEqual(groundRingPlan({ status: AgentStatus.WORKING, repo, crew }).map(ring => ring.kind), ['crew', 'working']);
    assert.deepEqual(groundRingPlan({ status: AgentStatus.ERRORED, crew }).map(ring => ring.kind), ['crew', 'status']);
    // Labels under the feet clear the arcs and rings.
    assert.ok(groundMarkDepth({ contentWidth: 28, status: AgentStatus.WORKING }) > groundMarkDepth({ contentWidth: 28, status: AgentStatus.IDLE }));
    assert.ok(groundMarkDepth({ contentWidth: 28, repo }) > groundMarkDepth({ contentWidth: 28 }));

    // 9x6 selection chevron with dark halo below zoom 1.75.
    assert.equal(CHEVRON_ROWS.length, 6, 'selection chevron is 6 rows tall');
    assert.equal(CHEVRON_ROWS[0].length, 9, 'selection chevron is 9 cols wide');
    assert.equal(selectionChevronClearance(1), (6 + 2) * 2 + 1, 'z1 clearance accounts for 2x unit + halo');
    assert.equal(selectionChevronClearance(2), (6 + 2) * 1, 'z2 clearance uses 1x unit without halo');
    const z1Ctx = recordingCtx();
    drawSelectionChevron(z1Ctx, 40, 20, 1);
    assert.ok(z1Ctx.fills.some(f => f.color === '#140e0a' && f.w === 4 && f.h === 4), 'z1 chevron paints dark halo');
    assert.ok(z1Ctx.fills.some(f => f.color === SELECTED_RING_GOLD), 'chevron uses Tier-A palette gold');

    // Raster stamps for 2-texel gold selection ring and working/waiting arcs.
    const prevDoc = globalThis.document;
    globalThis.document = {
        createElement: () => {
            let width = 1;
            let height = 1;
            let data = new Uint8ClampedArray(4);
            const ctx2d = {
                createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
                putImageData: (img) => { data = new Uint8ClampedArray(img.data); },
            };
            return {
                get width() { return width; },
                set width(w) { width = w; data = new Uint8ClampedArray(width * height * 4); },
                get height() { return height; },
                set height(h) { height = h; data = new Uint8ClampedArray(width * height * 4); },
                get data() { return data; },
                getContext: () => ctx2d,
            };
        },
    };
    try {
        const sel = selectedRingStamp(36);
        assert.ok(sel && sel.width === 38, 'selectedRingStamp includes 1-texel keyline margin');
        let goldPx = 0;
        let keylinePx = 0;
        for (let i = 0; i < sel.data.length; i += 4) {
            if (sel.data[i + 3] === 0) continue;
            if (sel.data[i] === 20 && sel.data[i + 1] === 14 && sel.data[i + 2] === 10) keylinePx++;
            else if (sel.data[i] > 230 && sel.data[i + 1] > 180) goldPx++;
        }
        assert.ok(goldPx > 120 && keylinePx > 40, `selected ring draws 2-texel gold (${goldPx}) and #140e0a keyline (${keylinePx})`);

        const work = statusArcStamp('working', 32, '#79d975', 235);
        const wait = statusArcStamp('waiting', 32, '#df8c3f', 235);
        // Working split arc must leave top-center open.
        const midX = Math.floor(work.width / 2);
        let topMidLit = false;
        for (let y = 0; y < 3; y++) {
            const o = (y * work.width + midX) * 4;
            if (work.data[o + 3] > 0 && work.data[o + 1] > 180) topMidLit = true;
        }
        assert.equal(topMidLit, false, 'working split arc opens cleanly at top/bottom center');
        let waitAmber = 0;
        let waitInk = 0;
        for (let i = 0; i < wait.data.length; i += 4) {
            if (wait.data[i + 3] === 0) continue;
            if (wait.data[i] === 20 && wait.data[i + 1] === 14 && wait.data[i + 2] === 10) waitInk++;
            else if (wait.data[i] > 200) waitAmber++;
        }
        assert.ok(waitAmber > 20 && waitInk > waitAmber, `waiting dashed arc draws amber dashes (${waitAmber}) outlined in #140e0a (${waitInk})`);
    } finally {
        globalThis.document = prevDoc;
    }
});

function collider(id, collisions, extra = {}) {
    return sprite(id, { ...extra, agent: { collisions, ...(extra.agent || {}) } });
}

function collision(path, kind, overlapKind, observations) {
    return { path, kind, overlapKind, agents: observations.map(entry => entry.agentId), observations };
}

test('W7.6: write-write and concurrent read-write knots draw without selection, loudest N', () => {
    const ww = collision('/r/a.json', 'write-write', 'recent', [
        { agentId: 'a', op: 'write', at: 10 }, { agentId: 'b', op: 'write', at: 20 },
    ]);
    const rwRecent = collision('/r/b.js', 'read-write', 'recent', [
        { agentId: 'a', op: 'write', at: 30 }, { agentId: 'c', op: 'read', at: 31 },
    ]);
    const rwConcurrent = collision('/r/c.js', 'read-write', 'concurrent', [
        { agentId: 'c', op: 'write', at: 40 }, { agentId: 'd', op: 'read', at: 41 },
    ]);
    const sprites = [
        collider('a', [ww, rwRecent]),
        collider('b', [ww]),
        collider('c', [rwRecent, rwConcurrent]),
        collider('d', [rwConcurrent]),
    ];
    const knots = ambientFileKnots(sprites);
    assert.deepEqual(knots.map(knot => knot.basename), ['a.json', 'c.js'], 'recent read-write stays behind selection');
    assert.equal(knots[0].kind, 'write-write');
    assert.equal(knots[0].writers, 2);
    assert.deepEqual([knots[1].aId, knots[1].bId], ['c', 'd'], 'the writer, then its reader');

    // Loudest N, write-write first, and an arrival-pending body draws nothing.
    const many = [];
    for (let i = 0; i < 6; i++) {
        many.push(collision(`/r/w${i}.js`, 'write-write', i % 2 ? 'concurrent' : 'recent', [
            { agentId: 'a', op: 'write', at: i }, { agentId: 'b', op: 'write', at: i + 1 },
        ]));
    }
    const ranked = ambientFileKnots([collider('a', many), collider('b', many), collider('c', [rwConcurrent]), collider('d', [rwConcurrent])]);
    assert.equal(ranked.length, AMBIENT_KNOT_LIMIT);
    assert.ok(ranked.every(knot => knot.kind === 'write-write' && knot.overlapKind === 'concurrent'));
    assert.equal(ambientFileKnots([collider('a', [ww]), collider('b', [ww], { pending: true })]).length, 0);
    assert.equal(ambientFileKnots([sprite('x'), sprite('y')]).length, 0);
});

test('a file written in two worktrees reads as writers that meet at merge, after every real overlap', t => {
    const state = new RelationshipState({ agents: new Map() });
    t.after(() => state.dispose());
    const atMerge = collision('src/a.js', 'write-write-worktree', 'recent', [
        { agentId: 'a', op: 'write', at: 20 }, { agentId: 'b', op: 'write', at: 30 },
    ]);
    const read = collision('src/b.js', 'read-write', 'recent', [
        { agentId: 'a', op: 'write', at: 5 }, { agentId: 'c', op: 'read', at: 6 },
    ]);
    const select = (collisions) => {
        const agentSprites = new Map([['a', collider('a', collisions, { x: 0 })], ['b', collider('b', [atMerge], { x: 60 })], ['c', collider('c', [read], { x: 90 })]]);
        agentSprites.get('a').selected = true;
        state.reconcile({ agentSprites });
        return { agentSprites, overlap: state.getSnapshot().fileOverlap };
    };
    const { agentSprites, overlap } = select([atMerge]);
    assert.deepEqual(overlap.knots, [], 'nothing stands in the World without a selection');
    const lines = [];
    drawSharedFileOverlapLabel({
        save() {}, restore() {}, translate() {}, scale() {}, fillRect() {}, getTransform: () => ({}),
        measureText: text => ({ width: text.length * 6 }), fillText: line => lines.push(line),
    }, { agentSprites, overlap });
    assert.deepEqual(lines, ['2 writers · a.js', 'b · meets at merge']);
    assert.equal(select([atMerge, read]).overlap.edge.path, 'src/b.js');
});

test('W7.6: RelationshipState publishes knots with and without a selection', t => {
    const state = new RelationshipState({ agents: new Map() });
    t.after(() => state.dispose());
    const ww = collision('/r/a.json', 'write-write', 'concurrent', [
        { agentId: 'a', op: 'write', at: 10 }, { agentId: 'b', op: 'write', at: 20 },
    ]);
    const other = collision('/r/z.json', 'write-write', 'recent', [
        { agentId: 'a', op: 'write', at: 5 }, { agentId: 'c', op: 'write', at: 6 },
    ]);
    const a = collider('a', [ww, other]);
    const sprites = new Map([['a', a], ['b', collider('b', [ww])], ['c', collider('c', [other])]]);
    state.reconcile({ agentSprites: sprites });
    let overlap = state.getSnapshot().fileOverlap;
    assert.equal(overlap.edge, null, 'no selection: no single thread');
    assert.equal(overlap.knots.length, 2);

    a.selected = true;
    state.reconcile({ agentSprites: sprites });
    overlap = state.getSnapshot().fileOverlap;
    assert.equal(overlap.edge.path, '/r/a.json', 'the selection thread keeps its own edge');
    assert.deepEqual(overlap.knots.map(knot => knot.path), ['/r/z.json'], 'no double-drawn knot for the selected edge');
});

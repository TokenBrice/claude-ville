#!/usr/bin/env node

import assert from 'node:assert/strict';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { OVERLAY_LAYER_PLAQUE, OverlayOccupancyGrid } from '../../claudeville/src/presentation/character-mode/SlotAuction.js';
import {
  THOUGHT_CANDIDATE_LATERAL, THOUGHT_CANDIDATE_SLOT, THOUGHT_PAINT,
} from '../../claudeville/src/presentation/character-mode/ThoughtColumn.js';

const viewport = { width: 900, height: 600 };
const thoughtBudget = 8;
const edgeMargin = 8;

function renderer(annotationMode = 'compact', occupancy = 0) {
  const instance = Object.create(IsometricRenderer.prototype);
  instance.camera = { zoom: 1, worldToScreen: (x, y) => ({ x, y }), screenToWorld: (x, y) => ({ x, y }) };
  instance._screenViewport = () => viewport;
  instance.agentSprites = { size: occupancy };
  instance._annotationMode = annotationMode;
  instance._overlayBubbleOrder = [];
  instance._overlayBubbleBaseRects = [];
  instance._overlayBubbleClusters = [];
  instance._overlayBubbleClusterCount = 0;
  instance._overlayBubbleGroups = new Map();
  instance._overlayClusterGrid = instance._createRectGrid();
  const forge = { type: 'forge' };
  instance.buildingRenderer = {
    buildings: [forge],
    _buildingOccupancyInfo: () => ({ count: occupancy }),
  };
  return instance;
}

function sprite({ id, x, y, status = AgentStatus.WORKING, text = 'Working', repo = '#77aa88', tag = 'WRK' }) {
  return Object.assign(Object.create(AgentSprite.prototype), {
    x,
    y,
    selected: false,
    hovered: false,
    addedAt: -60000,
    _dialogueDisplayUntil: Number.MAX_SAFE_INTEGER,
    overlaySlot: 0,
    nameTagSlot: 0,
    labelAlpha: 1,
    foldedIntoBuilding: false,
    _foldBuildingType: 'forge',
    _activitySnapshot: { text, accent: '#f2d36b', confidence: 1 },
    _activityThread() { return [this._activitySnapshot]; },
    agent: {
      id,
      name: id,
      status,
      activityAgeMs: 60000,
    },
    _headTopY: () => y,
    _labelTopY: top => top,
    _shouldUseLongWaitClock: () => false,
    thoughtRepoAccent: () => repo,
    thoughtSpeakerTag: () => tag,
    _statusVisual: () => ({ color: '#f2d36b' }),
  });
}

function place(host, sprites, plaque = null) {
  const grid = new OverlayOccupancyGrid();
  grid.beginFrame();
  if (plaque) grid.reserve(plaque.x, plaque.y, plaque.x + plaque.w, plaque.y + plaque.h, OVERLAY_LAYER_PLAQUE, 0);
  host._assignAgentBubbleSlots(sprites, 1, undefined, grid, 1000);
  return grid;
}

function snapshot(sprites) {
  return sprites.map((item) => ({
    id: item.agent.id,
    bubbleSlot: item.bubbleSlot,
    bubbleLateral: item.bubbleLateral,
    bubbleClampX: item.bubbleClampX,
    rects: item.bubbleSlot == null ? null : item._thoughtRects,
    bubbleMergedCount: item.bubbleMergedCount,
    bubbleMergedInto: item.bubbleMergedInto?.agent?.id || null,
    foldedIntoBuilding: item.foldedIntoBuilding,
  }));
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function assertPlacement(sprites) {
  const placed = sprites.filter(item => item.bubbleSlot != null);
  assert.ok(placed.length <= thoughtBudget);
  for (const item of sprites) {
    if (item.bubbleSlot != null) {
      assert.equal(item.bubbleMergedCount, 1 + sprites.filter(other => other.bubbleMergedInto === item).length);
    }
    if (!item.bubbleMergedInto) continue;
    assert.equal(item.bubbleSlot, null);
    assert.equal(item.bubbleLateral, 0);
    assert.equal(item.bubbleMergedInto.bubbleMergedInto, null);
  }

  for (const [i, item] of placed.entries()) {
    const candidate = item._bubbleCandidate;
    assert.ok(Number.isInteger(candidate) && candidate >= 0 && candidate < THOUGHT_CANDIDATE_SLOT.length);
    assert.equal(item.bubbleSlot, THOUGHT_CANDIDATE_SLOT[candidate]);
    assert.equal(item.bubbleLateral, THOUGHT_CANDIDATE_LATERAL[candidate] * item._thoughtSide);
    assert.equal(item.bubbleMergedInto, null);

    const { body } = item._thoughtRects;
    assert.ok(body.w > 0 && body.h > 0);
    assert.ok(body.x >= edgeMargin && body.x + body.w <= viewport.width - edgeMargin);
    assert.ok(body.y >= edgeMargin && body.y + body.h <= viewport.height - edgeMargin);
    for (const other of placed.slice(0, i)) {
      const rect = other._thoughtRects.body;
      assert.ok(body.x + body.w <= rect.x || rect.x + rect.w <= body.x
        || body.y + body.h <= rect.y || rect.y + rect.h <= body.y,
      `${item.agent.id} overlaps ${other.agent.id}`);
    }
  }
}

const rand = random(0x37f5);
const statuses = [AgentStatus.WORKING, AgentStatus.IDLE, AgentStatus.WAITING];
const lines = ['Working', 'Reading', 'Testing', 'Waiting'];

for (let layout = 0; layout < 200; layout++) {
  const count = 1 + Math.floor(rand() * 80);
  const inputs = Array.from({ length: count }, (_, index) => ({
    id: `layout-${layout}-agent-${index}`,
    x: Math.round(rand() * viewport.width),
    y: Math.round(rand() * viewport.height),
    status: statuses[Math.floor(rand() * statuses.length)],
    text: lines[Math.floor(rand() * lines.length)],
  }));
  const first = inputs.map(sprite);
  const repeat = inputs.map(sprite);
  place(renderer('compact', count), first);
  place(renderer('compact', count), [...repeat].reverse());
  assertPlacement(first);
  assert.deepEqual(snapshot(repeat), snapshot(first), `layout ${layout} is order-dependent`);
}

const matching = [
  sprite({ id: 'first', x: 400, y: 300 }),
  sprite({ id: 'identical', x: 401, y: 300 }),
  sprite({ id: 'other-repo', x: 402, y: 300, repo: '#ff0000' }),
  sprite({ id: 'other-speaker', x: 403, y: 300, tag: 'ALT' }),
];
place(renderer('full', matching.length), [...matching].reverse());
assertPlacement(matching);
assert.equal(matching[0].bubbleMergedCount, 2);
assert.notEqual(matching[0].bubbleSlot, null);
assert.equal(matching[1].bubbleMergedInto, matching[0]);
for (const item of matching.slice(2)) {
  assert.equal(item.bubbleMergedCount, 1);
  assert.notEqual(item.bubbleSlot, null);
}

const primaryStatuses = [
  AgentStatus.WAITING_ON_USER,
  AgentStatus.ERRORED,
  AgentStatus.RATE_LIMITED,
];
const dense = Array.from({ length: 24 }, (_, index) => sprite({
  id: `dense-${index}`,
  x: 400 + (index % 3),
  y: 300 + (index % 2),
  status: index < primaryStatuses.length ? primaryStatuses[index] : AgentStatus.WORKING,
  text: `Activity ${index}`,
}));
const denseRenderer = renderer('compact', dense.length);
place(denseRenderer, dense);
assertPlacement(dense);
const admitted = dense.filter(item => item.bubbleSlot != null).length;
assert.ok(admitted > 0 && admitted <= thoughtBudget);
assert.ok(dense.some(item => item._thoughtFiltered), 'dense crowd exceeds thought admission');

const measureText = text => ({ width: text.length * 7 });
const attention = layoutAttentionPlates({ measureText }, { sprites: dense, camera: denseRenderer.camera, viewport, now: 1000 });
const visibleNames = dense.filter((item) => !item.foldedIntoBuilding && item.labelAlpha > 0);
assert.ok(visibleNames.length <= 6, `dense cluster retained ${visibleNames.length} name pills`);
for (const status of primaryStatuses) {
  const primary = dense.find((item) => item.agent.status === status);
  assert.equal(primary?.foldedIntoBuilding, false, `${status} name was folded`);
  assert.equal(primary?.labelAlpha, 1, `${status} name was hidden`);
  assert.ok(attention.beacons.some(beacon => beacon.id === primary.agent.id), `${status} beacon was hidden`);
}
assert.ok(dense.some((item) => item.foldedIntoBuilding), 'dense cluster did not fold routine names');

const edge = sprite({ id: 'edge', x: 2, y: 350, text: 'Checking viewport clamping' });
const plaque = { x: 129, y: 331, w: 3, h: 3 };
const grid = place(renderer(), [edge], plaque);
assertPlacement([edge]);
assert.notEqual(edge.bubbleSlot, null);
assert.ok(edge.bubbleClampX > 0);
const { body, v, h, leader, horizontal } = edge._thoughtRects;
assert.equal(grid.overlapsMaxLayer(body.x, body.y, body.x + body.w, body.y + body.h, OVERLAY_LAYER_PLAQUE), false);

const stack = [];
let x = 0;
let y = 0;
let reservations = [];
let fills = 0;
const ctx = {
  measureText,
  save() { stack.push([x, y]); },
  restore() { [x, y] = stack.pop(); },
  translate(dx, dy) { x += dx; y += dy; },
  scale(sx, sy) { assert.deepEqual([sx, sy], [1, 1]); },
  getTransform() { return { a: 1, d: 1, e: x, f: y }; },
  fillText() {},
  fillRect(left, top, width, height) {
    fills++;
    assert.ok(reservations.some(rect => x + left >= rect.x && y + top >= rect.y
      && x + left + width <= rect.x + rect.w && y + top + height <= rect.y + rect.h),
    `painted rect ${x + left},${y + top},${width},${height} escapes its reservation`);
  },
};
assert.equal(leader, true);
reservations = horizontal ? [v, h] : [v];
edge.drawThought(ctx, 1, THOUGHT_PAINT.LEADER);
assert.ok(fills > 0);
reservations = [body];
fills = 0;
edge.drawThought(ctx, 1, THOUGHT_PAINT.COLUMN);
assert.ok(fills > 0);

console.log('overlay layout smoke: 200 deterministic layouts, merge attribution, dense admission and folding, and clamped paint bounds passed');

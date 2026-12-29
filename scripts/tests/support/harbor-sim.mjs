// Drives HarborTraffic through simulated time for the harbor motion tests:
// fake hull strips read from manifest.yaml (sizes, anchors, mastheads,
// bowFacing), agents whose gitEvents a plan appends, and a per-frame sample
// of every drawn hull (position, status, view, bow side, alpha, reveal).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

import { HarborTraffic } from '../../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { worldToTile } from '../../../claudeville/src/presentation/character-mode/Projection.js';

const MANIFEST = fileURLToPath(new URL('../../../claudeville/assets/sprites/manifest.yaml', import.meta.url));

export function hullSprites() {
    const manifest = yaml.load(fs.readFileSync(MANIFEST, 'utf8'));
    const meta = new Map();
    for (const entry of manifest?.props || []) {
        if (!entry || typeof entry.id !== 'string' || !/^prop\.harborShip\.\w+$/.test(entry.id)) continue;
        meta.set(entry.id, {
            width: entry.width,
            height: entry.height,
            frames: entry.frames,
            anchor: entry.anchor ?? null,
            masthead: entry.masthead ?? null,
            bowFacing: entry.bowFacing,
            ...(entry.directions ? { directions: entry.directions } : {}),
            ...(entry.mastheads ? { mastheads: entry.mastheads } : {}),
        });
    }
    const images = new Map();
    return {
        meta,
        assets: {
            get(id) {
                const entry = meta.get(id);
                if (!entry) return null;
                if (!images.has(id)) images.set(id, { width: entry.width, height: entry.height });
                return images.get(id);
            },
            getEntry: id => meta.get(id),
            getAnchor: id => meta.get(id)?.anchor,
        },
    };
}

export const SIM_T0 = Date.parse('2026-10-15T12:00:00Z');

// `plan`: [{ at (ms), agent (index), event }]; `agents`: [{ project }].
// Returns the per-frame samples: Map id -> [{ t, x, y, tileX, tileY, status,
// direction, bowX, alpha, reveal, revealStep, taperStep, wakeTaper,
// poseHasSink, pushEventId, horizon, phase }]. `onFrame({ harbor, now, t,
// items, payloads })` runs after every frame's hull pass (Phase 1 probes).
export function simulateHarbor({ agents, plan, durationMs, dt = 33, reconcileMs = 2000, onFrame = null }) {
    const sprites = hullSprites();
    const harbor = new HarborTraffic({ sprites });
    const roster = agents.map((spec, index) => ({ id: `agent-${index}`, name: `Agent ${index}`, provider: 'claude', sessionId: `s-${index}`, projectPath: spec.project, gitEvents: [] }));
    const queue = [...plan].sort((a, b) => a.at - b.at);
    const tracks = new Map();
    let cursor = 0;
    let lastReconcile = -Infinity;
    for (let t = 0; t <= durationMs; t += dt) {
        const now = SIM_T0 + t;
        let changed = false;
        while (cursor < queue.length && queue[cursor].at <= t) {
            const { agent, event } = queue[cursor++];
            const target = roster[agent];
            target.gitEvents = [...target.gitEvents, { project: target.projectPath, timestamp: now, completedAt: now, ...event }];
            changed = true;
        }
        if (changed || t - lastReconcile >= reconcileMs) {
            harbor.reconcile(roster, now);
            lastReconcile = t;
        }
        harbor.advance(dt);
        const items = harbor.enumerateHullDrawables(now);
        const payloads = new Map();
        for (const drawable of harbor._drawableBuffer) if (drawable.payload?.type === 'ship') payloads.set(drawable.payload.id, drawable.payload);
        for (const item of items) {
            const payload = payloads.get(item.id) || {};
            const tile = worldToTile(item.x, item.y);
            const list = tracks.get(item.id) || [];
            list.push({
                t,
                x: item.x,
                y: item.y,
                tileX: tile.tileX,
                tileY: tile.tileY,
                status: payload.ghost ? 'ghost' : payload.relocating ? 'relocating' : payload.status,
                direction: item.pose.direction,
                bowX: item.pose.bowX,
                alpha: item.pose.alpha,
                reveal: item.pose.reveal,
                revealStep: item.pose.revealStep,
                // Phase 1.3 — the wake's taper step on this pose (0 = none).
                taperStep: item.pose.taperStep,
                wakeTaper: item.pose.wake ? item.pose.wake.taperStep : 0,
                // Read off the live pose itself: a level-keel dissolve never
                // carries a waterline sink (Phase 0.3).
                poseHasSink: 'sink' in item.pose,
                pushEventId: payload.pushEventId || '',
                horizon: payload.horizonProgress || 0,
                anchorage: payload.anchorageName || '',
                phase: payload.phase || '',
            });
            tracks.set(item.id, list);
        }
        onFrame?.({ harbor, now, t, items, payloads });
    }
    return { harbor, tracks };
}

let shaSeq = 0;
export function commitEvent(id, branch = 'main') {
    shaSeq += 1;
    return { id, type: 'commit', branch, targetRef: branch, sha: shaSeq.toString(16).padStart(40, '0'), label: `commit ${id}`, success: true, status: 'success' };
}

export function pushEvent(id, status = 'success', branch = 'main') {
    const extra = status === 'rejected' ? { success: false, stderr: '! [rejected] main -> main (non-fast-forward)' }
        : status === 'cancelled' ? { status: 'cancelled' }
            : { success: true, exitCode: 0 };
    return { id, type: 'push', branch, targetRef: branch, ...extra };
}

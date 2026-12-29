import { formatRelative } from '../shared/Formatters.js';
import { ornamentPlan } from './MarkGovernor.js';
import { normalizeLightSource } from './LightSourceRegistry.js';
import { pulseValueMs } from './PulsePolicy.js';
import { lampRoundFor } from './LamplighterRound.js';
import { sourceEnergyFor } from './AtmosphereState.js';
import { tileToWorld } from './Projection.js';

export const MAX_BRIDGE_LANTERNS = 6;

const DAY_MS = 24 * 60 * 60_000;
const LANTERN_COLOR = '#ffd56a';
const LANTERN_LIGHT_PRIORITY = 100;
const LANTERN_GLASS_WORLD_SIZE = 7;
const LANTERN_HALO_WORLD_RADIUS = 7;

function normalizedZoom(zoom) {
    const value = Number(zoom);
    return Number.isFinite(value) && value > 0 ? value : 1;
}

export function lanternScreenSize(zoom = 1) {
    return Math.max(12, LANTERN_GLASS_WORLD_SIZE * normalizedZoom(zoom));
}

function lanternHaloScreenRadius(zoom = 1) {
    return Math.max(10, LANTERN_HALO_WORLD_RADIUS * normalizedZoom(zoom));
}

const BRIDGE_LANTERN_SCENE_ITEMS = [];
export const BRIDGE_LANTERN_SCENE_CATEGORY = Object.freeze({
    id: 'bridge-lantern',
    sortBand: 45,
    enumerate({ renderer, renderNow } = {}) {
        const items = BRIDGE_LANTERN_SCENE_ITEMS;
        items.length = 0;
        const drawables = renderer?.bridgeLanterns?.enumerateDrawables?.(renderNow, renderer.camera) ?? [];
        for (let index = 0; index < drawables.length; index++) items.push(drawables[index]);
        return items;
    },
    emitSceneCommands() {
        return null;
    },
    canvasFallback(ctx, drawable, zoom, context = {}) {
        drawable?.draw?.(ctx, zoom, context);
    },
    unsupported: 'overlay-safe',
    overlayBand: 45,
});

function brightnessTier(ageMs) {
    if (ageMs < DAY_MS) return 0.5;
    if (ageMs < 3 * DAY_MS) return 0.68;
    if (ageMs < 7 * DAY_MS) return 0.85;
    return 1;
}

function ewPlankDeck(bridgeTiles) {
    const entries = bridgeTiles instanceof Map
        ? [...bridgeTiles.entries()].map(([key, value]) => ({ key, ...value }))
        : Array.isArray(bridgeTiles) ? bridgeTiles : [];
    return entries
        .filter(tile => tile?.kind === 'plank' && tile.orientation === 'EW')
        .map((tile) => {
            const [keyX, keyY] = String(tile.key || '').split(',').map(Number);
            return {
                ...tile,
                tileX: Number.isFinite(Number(tile.tileX)) ? Number(tile.tileX) : keyX,
                tileY: Number.isFinite(Number(tile.tileY)) ? Number(tile.tileY) : keyY,
            };
        })
        .filter(tile => Number.isFinite(tile.tileX) && Number.isFinite(tile.tileY))
        .sort((a, b) => a.tileX - b.tileX || a.tileY - b.tileY);
}

export function deriveLanternPlan(pendingRepoSummaries = [], bridgeTiles = [], now = Date.now()) {
    const deck = ewPlankDeck(bridgeTiles);
    if (deck.length === 0) return [];

    const rows = [...(Array.isArray(pendingRepoSummaries) ? pendingRepoSummaries : [])]
        .filter(row => (Number(row.pendingCommits ?? row.count) || 0) > 0)
        .filter(row => (Number(row.oldestCommitTime) || 0) > 0)
        .sort((a, b) => (Number(a.oldestCommitTime) - Number(b.oldestCommitTime))
            || String(a.repoName || a.project || '').localeCompare(String(b.repoName || b.project || ''))
            || String(a.branch || '').localeCompare(String(b.branch || '')));
    const selected = rows.slice(0, MAX_BRIDGE_LANTERNS);
    if (selected.length === 0) return [];

    const west = deck[0];
    const east = deck[deck.length - 1];
    const overflowCount = Math.max(0, rows.length - selected.length);
    return selected.map((row, index) => {
        const fraction = selected.length === 1 ? 0.5 : index / (selected.length - 1);
        const oldestCommitTime = Number(row.oldestCommitTime) || 0;
        const ageMs = Math.max(0, Number(now) - oldestCommitTime);
        return {
            tileX: west.tileX + (east.tileX - west.tileX) * fraction,
            tileY: west.tileY + (east.tileY - west.tileY) * fraction,
            branch: row.branch || '',
            repoName: row.repoName || row.shortName || row.project || 'unknown',
            accent: row.profile?.accent || '#fff1ad',
            ageMs,
            tier: brightnessTier(ageMs),
            oldestCommitTime,
            pendingCommits: Number(row.pendingCommits ?? row.count) || 0,
            overflowCount,
        };
    });
}

function drawLantern(ctx, lantern, now, motionScale, zoom, lit) {
    const world = lantern.world;
    const policy = ornamentPlan({ motionScale });
    const animated = lit && policy.lanterns === 'on' && motionScale > 0;
    const pulse = animated ? pulseValueMs('harbor', now, motionScale, lantern.phase) : 1;
    const alpha = Math.max(0.2, Math.min(1, lantern.tier * pulse));
    const scale = normalizedZoom(zoom);
    // The camera transform already includes zoom, backing DPR and pan.
    // Snap once in backing pixels so even a fractional DPR leaves solid rows.
    const m = ctx.getTransform();
    const dpr = Math.abs(m.a) / scale;
    const glassSize = Math.round(lanternScreenSize(scale) * dpr);
    const glassHalf = Math.floor(glassSize / 2);
    const haloRadius = lanternHaloScreenRadius(scale) * dpr;
    const x = Math.round(m.a * world.x + m.c * (world.y - 12) + m.e);
    const y = Math.round(m.b * world.x + m.d * (world.y - 12) + m.f);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, x, y);

    // Nested solid pixel discs give the glass three flat halo courses.
    if (lit) {
        ctx.fillStyle = lantern.accent;
        for (const [share, opacity] of [[1, 0.06], [0.8, 0.09], [0.6, 0.14]]) {
            const r = Math.round(haloRadius * share);
            ctx.globalAlpha = alpha * opacity;
            for (let y = -r; y <= r; y++) {
                const span = Math.floor(Math.sqrt(r * r - y * y));
                ctx.fillRect(-span, y, span * 2 + 1, 1);
            }
        }
    }

    const rim = Math.max(1, Math.round(2 * dpr));
    const bar = Math.max(1, Math.round(3 * dpr));
    const top = -glassHalf - Math.round(5 * dpr);
    const handle = Math.round(6 * dpr);
    const core = Math.max(rim, glassSize - Math.round(7 * dpr));
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#563820';
    ctx.fillRect(-glassHalf, top, glassSize, rim);
    ctx.fillRect(-glassHalf, top, bar, handle);
    ctx.fillRect(glassSize - glassHalf - bar, top, bar, handle);
    ctx.fillRect(-glassHalf, -glassHalf, glassSize, glassSize);
    ctx.globalAlpha = alpha * 0.9;
    ctx.fillStyle = lantern.accent;
    ctx.fillRect(-glassHalf + rim, -glassHalf + rim, glassSize - 2 * rim, glassSize - 2 * rim);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = lit ? LANTERN_COLOR : '#8c795e';
    ctx.fillRect(-glassHalf + bar, -glassHalf + bar, core, core);
    ctx.restore();
}

export class BridgeLanterns {
    constructor({ renderer } = {}) {
        this.renderer = renderer || null;
        this.plan = [];
        this._signature = null;
        this._drawables = [];
        this._drawNow = 0;
        this.hovered = null;
    }

    update(pendingRepoSummaries = [], now = Date.now()) {
        const baseSignature = this.renderer?._harborPendingReposSignature?.(pendingRepoSummaries)
            ?? JSON.stringify(pendingRepoSummaries);
        const ageTiers = Array.isArray(pendingRepoSummaries)
            ? pendingRepoSummaries.map((row) => {
                const oldest = Number(row?.oldestCommitTime) || 0;
                return oldest > 0 ? brightnessTier(Math.max(0, Number(now) - oldest)) : 0;
            }).join(',')
            : '';
        const signature = `${baseSignature}|${ageTiers}`;
        if (signature === this._signature) return false;
        this._signature = signature;
        this.plan = deriveLanternPlan(pendingRepoSummaries, this.renderer?.bridgeTiles, now)
            .map((lantern, index) => ({
                ...lantern,
                world: tileToWorld(lantern.tileX, lantern.tileY),
                phase: index * 0.83,
            }));
        this._drawables = this.plan.map(lantern => ({
            id: `bridge-lantern:${lantern.repoName}:${lantern.branch}`,
            kind: 'bridge-lantern',
            x: lantern.world.x,
            y: lantern.world.y - 10,
            sortY: lantern.world.y + 1,
            stableKey: `bridge-lantern:${lantern.repoName}:${lantern.branch}`,
            payload: lantern,
            draw: (ctx, zoom) => drawLantern(
                ctx,
                lantern,
                this._drawNow,
                Number(this.renderer?.motionScale) || 0,
                zoom,
                this._litAt(lantern.tileX, lantern.tileY),
            ),
        }));
        return true;
    }

    enumerateDrawables(now = Date.now(), camera = this.renderer?.camera) {
        if (this.plan.length === 0 || !camera?.worldToScreen) return [];
        this._drawNow = now;
        const width = camera.canvas?.clientWidth || camera.canvas?.width || 0;
        const height = camera.canvas?.clientHeight || camera.canvas?.height || 0;
        return this._drawables.filter((drawable) => {
            const lantern = drawable.payload;
            const screen = camera.worldToScreen(lantern.world.x, lantern.world.y - 12);
            return screen.x >= -16 && screen.x <= width + 16 && screen.y >= -24 && screen.y <= height + 16;
        });
    }

    hitTest(worldX, worldY) {
        const zoom = normalizedZoom(this.renderer?.camera?.zoom);
        const radius = lanternHaloScreenRadius(zoom) / zoom;
        const radiusSquared = radius * radius;
        for (const lantern of this.plan) {
            const dx = worldX - lantern.world.x;
            const dy = worldY - (lantern.world.y - 12);
            if (dx * dx + dy * dy <= radiusSquared) return lantern;
        }
        return null;
    }
    setHovered(lantern) {
        this.hovered = lantern || null;
    }


    tooltipFor(lantern, now = Date.now()) {
        if (!lantern) return '';
        const age = formatRelative(lantern.oldestCommitTime, now);
        const count = lantern.pendingCommits;
        const line = `${lantern.repoName} - ${lantern.branch || 'unknown branch'} - ${count} ${count === 1 ? 'commit' : 'commits'}${age ? ` - oldest ${age}` : ''}`;
        return lantern.overflowCount > 0
            ? `${line}\n+${lantern.overflowCount} more branches`
            : line;
    }

    _litAt(tileX, tileY) {
        const round = this.renderer?.lampRoundLit?.()
            ?? lampRoundFor(this.renderer?._lastAtmosphere, { motionScale: this.renderer?.motionScale });
        return round(tileX, tileY);
    }

    getLightSources(lighting = null) {
        if (!this.plan.length) return [];
        const core = sourceEnergyFor(lighting).core;
        // V5 — a lantern post is a fixture on its tile, its flame 10 px up.
        return this.plan.filter(lantern => this._litAt(lantern.tileX, lantern.tileY)).map(lantern => ({
            ...normalizeLightSource({
                id: `bridge-lantern:${lantern.tileX},${lantern.tileY}`,
                kind: 'point',
                role: 'fixture',
                x: lantern.world.x,
                y: lantern.world.y - 10,
                ground: lantern.world,
                height: 10,
                color: LANTERN_COLOR,
                radius: 46,
                intensity: 0.7 * lantern.tier * core,
                priority: LANTERN_LIGHT_PRIORITY,
                overlay: 'atmosphere.light.lantern-glow',
            }),
            night: true,
        }));
    }
}

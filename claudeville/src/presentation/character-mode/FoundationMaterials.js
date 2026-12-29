import { clamp01 } from '../../domain/utils/ColorMath.js';
import { getBuildingVisual } from './BuildingVisualRegistry.js';
import { buildingCenterToWorld, tileToWorld } from './Projection.js';

const FOUNDATION_MATERIALS = Object.freeze({
    'civic-cobble': Object.freeze({
        base: '#727064', stone: '#aaa58f', dark: '#514f47', wear: '#b8a57d', accent: '#6c7650',
    }),
    'knowledge-terrace': Object.freeze({
        base: '#64656a', stone: '#929397', dark: '#494a51', wear: '#aca17e', accent: '#667154',
    }),
    'workshop-yard': Object.freeze({
        base: '#655b50', stone: '#8c8172', dark: '#413d39', wear: '#8b674a', accent: '#403a36',
    }),
    'mine-yard': Object.freeze({
        base: '#5c554b', stone: '#77756f', dark: '#393c3f', wear: '#7e6a50', accent: '#405c61',
    }),
    'arcane-court': Object.freeze({
        base: '#4d485a', stone: '#757080', dark: '#35313e', wear: '#8b7d72', accent: '#76619a',
    }),
});

function hashFoundationSeed(value) {
    const text = String(value || '');
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return Math.abs(hash);
}

function groundingNoise(x, y, seed) {
    let value = Math.imul((Math.round(x) ^ seed) >>> 0, 0x45d9f3b);
    value = Math.imul((value ^ (value >>> 16) ^ Math.round(y)) >>> 0, 0x45d9f3b);
    value ^= value >>> 16;
    return (value >>> 0) / 4294967295;
}

export function buildingFootprintCorners(building) {
    const x0 = building.position.tileX;
    const y0 = building.position.tileY;
    const x1 = x0 + building.width;
    const y1 = y0 + building.height;
    return {
        nw: tileToWorld(x0, y0),
        ne: tileToWorld(x1, y0),
        se: tileToWorld(x1, y1),
        sw: tileToWorld(x0, y1),
    };
}

export function traceFootprint(ctx, corners) {
    ctx.beginPath();
    ctx.moveTo(corners.nw.x, corners.nw.y);
    ctx.lineTo(corners.ne.x, corners.ne.y);
    ctx.lineTo(corners.se.x, corners.se.y);
    ctx.lineTo(corners.sw.x, corners.sw.y);
    ctx.closePath();
}

function drawFoundationThreshold(ctx, building, grounding, material, opacity) {
    const entrance = building.entrance;
    if (!Number.isFinite(entrance?.tileX) || !Number.isFinite(entrance?.tileY)) return;
    const from = tileToWorld(entrance.tileX, entrance.tileY);
    const center = buildingCenterToWorld(building);
    const reach = clamp01(grounding.foundation?.thresholdReach ?? 0.55);
    const to = {
        x: from.x + (center.x - from.x) * reach,
        y: from.y + (center.y - from.y) * reach,
    };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.max(1, Math.hypot(dx, dy));
    const steps = Math.max(4, Math.round(length / 9));
    const ux = dx / length;
    const uy = dy / length;

    if (grounding.material === 'mine-yard') {
        const nx = -uy * 5;
        const ny = ux * 5;
        ctx.globalAlpha = opacity * 0.88;
        ctx.strokeStyle = material.dark;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(from.x + nx, from.y + ny);
        ctx.lineTo(to.x + nx, to.y + ny);
        ctx.moveTo(from.x - nx, from.y - ny);
        ctx.lineTo(to.x - nx, to.y - ny);
        ctx.stroke();
        ctx.fillStyle = material.wear;
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const x = Math.round(from.x + dx * t);
            const y = Math.round(from.y + dy * t);
            ctx.fillRect(x - 7, y - 1, 14, 2);
        }
        return;
    }

    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = Math.round(from.x + dx * t);
        const y = Math.round(from.y + dy * t);
        ctx.globalAlpha = opacity * (0.48 + (i % 3) * 0.12);
        ctx.fillStyle = i % 4 === 0 ? material.wear : material.stone;
        ctx.beginPath();
        ctx.moveTo(x, y - 3);
        ctx.lineTo(x + 7, y);
        ctx.lineTo(x, y + 3);
        ctx.lineTo(x - 7, y);
        ctx.closePath();
        ctx.fill();
    }
}

function drawGroundFoundation(ctx, building, grounding, material) {
    const corners = buildingFootprintCorners(building);
    const foundation = grounding.foundation;
    const seed = hashFoundationSeed(`foundation:${building.type}:${building.position.tileX}:${building.position.tileY}`);
    const minX = Math.floor(Math.min(corners.nw.x, corners.ne.x, corners.se.x, corners.sw.x));
    const maxX = Math.ceil(Math.max(corners.nw.x, corners.ne.x, corners.se.x, corners.sw.x));
    const minY = Math.floor(Math.min(corners.nw.y, corners.ne.y, corners.se.y, corners.sw.y));
    const maxY = Math.ceil(Math.max(corners.nw.y, corners.ne.y, corners.se.y, corners.sw.y));
    const opacity = clamp01(foundation.opacity ?? 0.5);
    const density = clamp01(foundation.density ?? 0.45);

    ctx.save();
    traceFootprint(ctx, corners);
    ctx.clip();
    ctx.globalAlpha = opacity * 0.1;
    ctx.fillStyle = material.base;
    ctx.fillRect(minX, minY, maxX - minX, maxY - minY);

    for (let y = minY + 2; y < maxY; y += 5) {
        for (let x = minX + ((y + seed) % 7); x < maxX; x += 7) {
            const noise = groundingNoise(x, y, seed);
            if (noise > density) continue;
            const variant = groundingNoise(y, x, seed ^ 0x45d9f3b);
            ctx.globalAlpha = opacity * (0.3 + variant * 0.42);
            ctx.fillStyle = variant > 0.76
                ? material.accent
                : variant > 0.42 ? material.stone : material.dark;
            const width = variant > 0.7 ? 5 : variant > 0.35 ? 3 : 2;
            ctx.fillRect(Math.round(x), Math.round(y), width, variant > 0.62 ? 2 : 1);
        }
    }
    drawFoundationThreshold(ctx, building, grounding, material, opacity);
    ctx.restore();
}

// Static site materials are baked with terrain. They deliberately retain
// the underlying tile texture and never draw a complete perimeter or lip.
export function drawGroundFoundations(ctx, buildings) {
    for (const building of buildings) {
        const grounding = getBuildingVisual(building.type)?.grounding;
        if (!grounding?.foundation?.enabled) continue;
        const material = FOUNDATION_MATERIALS[grounding.material];
        if (!material) continue;
        drawGroundFoundation(ctx, building, grounding, material);
    }
}

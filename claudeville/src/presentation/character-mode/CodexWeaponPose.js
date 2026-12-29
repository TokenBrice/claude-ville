import anchors from '../../../assets/sprites/characters/anchors.json' with { type: 'json' };
import { DEFAULT_CELL, DIRECTIONS, IDLE_FRAMES, WALK_FRAMES } from './SpriteSheet.js';
import {
    ASTRA_SPRITE_IDS, BEHIND_DIRECTIONS, CODEX_STYLE_SPECS, CODEX_WRIST_SPRITE_IDS, FLIP_DIRECTIONS,
} from './CodexWeaponStyles.js';

export { CODEX_WRIST_SPRITE_IDS };

const ASTRA_PALETTE = Object.freeze(['#151b2b', '#303c52', '#53627a', '#c49a52']);

// Sole hand-authored wrist-grip authority: `anchors.json` (`models[id].wristR`).
function anchoredWrists(spriteId) {
    const wristR = anchors?.models?.[spriteId]?.wristR;
    const wrists = {};
    for (const direction of DIRECTIONS) {
        wrists[direction] = [
            ...Array.from({ length: WALK_FRAMES }, (_, frame) => wristAnchor(spriteId, 'walk', direction, frame)),
            ...Array.from({ length: IDLE_FRAMES }, (_, frame) => wristAnchor(spriteId, 'idle', direction, frame)),
        ];
    }
    const poseWrists = {};
    if (wristR) {
        for (const [group, table] of Object.entries(wristR)) {
            if (group !== 'walk' && group !== 'idle') poseWrists[group] = table;
        }
    }
    return { wrists, poseWrists };
}

export const CODEX_GRIP_PROFILES = Object.freeze(
    Object.fromEntries(
        Object.entries(CODEX_STYLE_SPECS).map(([spriteId, style]) => [
            spriteId,
            Object.freeze({ ...style, ...anchoredWrists(spriteId) }),
        ]),
    ),
);

function validWristPoint(point) {
    return Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]);
}

// Hand-authored 92px wrist center for any pose group (`walk`, `idle`, `run`, …).
export function wristAnchor(spriteId, group, direction, frame) {
    const track = anchors?.models?.[spriteId];
    const frames = (track?.wristR || track?.wristL)?.[group]?.[direction];
    const point = Array.isArray(frames) ? frames[frame] : null;
    return validWristPoint(point) ? point : null;
}

function resolveWristPoint(spriteId, { cell, poseGroup = null, poseFrame = null }, direction) {
    if (poseGroup) return wristAnchor(spriteId, poseGroup, direction, poseFrame);
    const row = cell?.sy / DEFAULT_CELL;
    if (!Number.isInteger(row) || row < 0) return null;
    return row < WALK_FRAMES
        ? wristAnchor(spriteId, 'walk', direction, row)
        : wristAnchor(spriteId, 'idle', direction, row - WALK_FRAMES);
}

// True when `anchors.json` authors the held-weapon hand for every facing of an
// action-strip group, so that strip carries the weapon instead of parking it
// (`grip.sheathe` only covers groups whose hands are posed for a prop).
export function codexPoseGripped(spriteId, group) {
    if (!group || group === 'walk' || group === 'idle' || !CODEX_WRIST_SPRITE_IDS.has(spriteId)) return false;
    const table = anchors?.models?.[spriteId]?.wristR?.[group];
    return Boolean(table) && DIRECTIONS.every(direction => {
        const frames = table[direction];
        return Array.isArray(frames) && frames.length > 0 && frames.every(validWristPoint);
    });
}

export function astraWeaponPose({ cell, dx, dy, drawScale = 1, poseGroup = null, poseFrame = null }, direction, equipment, spriteId = 'agent.codex.gpt6astra') {
    if (!ASTRA_SPRITE_IDS.has(spriteId)) return null;
    const wrist = resolveWristPoint(spriteId, { cell, poseGroup, poseFrame }, direction);
    if (!wrist) return null;
    const moving = poseGroup === 'run' || cell?.sy < WALK_FRAMES * DEFAULT_CELL;
    return {
        x: dx + wrist[0] * drawScale,
        y: dy + wrist[1] * drawScale,
        flipX: FLIP_DIRECTIONS.includes(direction),
        behindBody: BEHIND_DIRECTIONS.includes(direction),
        // Worldsplitter's source shaft leans right. Stand it upright at rest
        // and let it lean outward during walking/running, with no independent sway.
        angle: equipment === 'worldsplitter'
            ? moving ? -0.35 : -0.55
            : equipment === 'polearm'
            ? ['e', 'w'].includes(direction) ? 0.05 : -0.25
            : ['e', 'w'].includes(direction) ? -0.10 : -0.35,
        scale: equipment === 'worldsplitter' ? 1 : equipment === 'polearm' ? 0.82 : 0.80,
    };
}

// `geometry.cell` is the base sheet cell (walk/idle row); an authored strip
// pose names its group and frame instead (`poseGroup`, `poseFrame`).
export function codexWeaponPose(spriteId, geometry, direction, equipment) {
    if (ASTRA_SPRITE_IDS.has(spriteId)) {
        const pose = astraWeaponPose(geometry, direction, equipment, spriteId);
        return pose && { ...pose, backLayer: pose.behindBody || direction === 'n', palette: ASTRA_PALETTE };
    }
    const profile = CODEX_GRIP_PROFILES[spriteId];
    if (!profile) return null;
    const wrist = resolveWristPoint(spriteId, geometry, direction);
    if (!wrist) return null;
    const { dx, dy, drawScale = 1 } = geometry;
    return {
        x: dx + wrist[0] * drawScale,
        y: dy + wrist[1] * drawScale,
        flipX: profile.flipDirections.includes(direction),
        behindBody: profile.behindDirections.includes(direction),
        backLayer: profile.behindDirections.includes(direction) || profile.backDirections.includes(direction),
        angle: profile.angles[direction],
        scale: profile.scale,
        palette: profile.palette,
        gripScale: profile.gripScale || 1,
    };
}

export function drawCodexGauntlet(ctx, pose, drawScale) {
    ctx.save();
    const ox = Math.round(pose.x);
    const oy = Math.round(pose.y);
    const scale = (pose.gripScale || 1) * drawScale;
    // Keep smaller gloves on the source pixel grid, including in GPU sheets:
    // whole-pixel rects, never a canvas scale (3.8 validator).
    const rect = (x, y, w, h) => ctx.fillRect(ox + Math.round(x * scale), oy + Math.round(y * scale),
        Math.max(1, Math.round((x + w) * scale) - Math.round(x * scale)),
        Math.max(1, Math.round((y + h) * scale) - Math.round(y * scale)));
    const [outline, shadow, midtone, highlight] = pose.palette;
    // Unrotated cuff joins the authored forearm; fingers close over the hilt.
    ctx.fillStyle = outline;
    rect(-2, -4, 4, 7);
    rect(-3, -2, 6, 4);
    ctx.fillStyle = shadow;
    rect(-2, -3, 4, 6);
    ctx.fillStyle = midtone;
    rect(-2, -3, 4, 2);
    rect(-2, 0, 4, 2);
    ctx.fillStyle = highlight;
    rect(-2, -3, 3, 1);
    rect(-2, 0, 3, 1);
    ctx.restore();
}

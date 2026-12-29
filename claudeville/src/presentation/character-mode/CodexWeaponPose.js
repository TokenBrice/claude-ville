import anchors from '../../../assets/sprites/characters/anchors.json' with { type: 'json' };
import { DEFAULT_CELL, DIRECTIONS, WALK_FRAMES } from './SpriteSheet.js';

const FLIP_DIRECTIONS = Object.freeze(['ne', 'n', 'nw', 'w']);
const BEHIND_DIRECTIONS = Object.freeze(['e', 'ne']);
const NO_BACK_DIRECTIONS = Object.freeze([]);
const NORTH_BACK_DIRECTIONS = Object.freeze(['n']);

const ASTRA_PALETTE = Object.freeze(['#151b2b', '#303c52', '#53627a', '#c49a52']);
const ASTRA_SPRITE_IDS = Object.freeze(new Set([
    'agent.codex.gpt6astra',
    'agent.codex.gpt6astra.b',
    'agent.codex.gpt6astra.c',
]));

const SOL_STYLE = Object.freeze({
    palette: Object.freeze(['#171923', '#544638', '#c5a15d', '#f4daa1']),
    flipDirections: FLIP_DIRECTIONS,
    behindDirections: BEHIND_DIRECTIONS,
    backDirections: NO_BACK_DIRECTIONS,
    angles: Object.freeze({ s: -0.40, se: -0.35, e: -0.10, ne: -0.35, n: -0.40, nw: -0.35, w: -0.10, sw: -0.40 }),
    scale: 0.78,
});

const TERRA_STYLE = Object.freeze({
    palette: Object.freeze(['#11141c', '#303443', '#566071', '#b19083']),
    flipDirections: FLIP_DIRECTIONS,
    behindDirections: BEHIND_DIRECTIONS,
    backDirections: NO_BACK_DIRECTIONS,
    angles: Object.freeze({ s: -0.35, se: -0.30, e: -0.05, ne: -0.30, n: -0.35, nw: -0.30, w: -0.05, sw: -0.35 }),
    scale: 0.80,
});

const LUNA_STYLE = Object.freeze({
    palette: Object.freeze(['#00010c', '#637c9b', '#9cc4d5', '#deeff4']),
    gripScale: 0.8,
    flipDirections: FLIP_DIRECTIONS,
    behindDirections: BEHIND_DIRECTIONS,
    backDirections: NO_BACK_DIRECTIONS,
    angles: Object.freeze({ s: -0.35, se: -0.30, e: -0.10, ne: -0.30, n: -0.35, nw: -0.30, w: -0.10, sw: -0.35 }),
    scale: 0.80,
});

const DEFAULT_BASE_STYLE = Object.freeze({
    flipDirections: FLIP_DIRECTIONS,
    behindDirections: BEHIND_DIRECTIONS,
    backDirections: NORTH_BACK_DIRECTIONS,
    angles: Object.freeze({ s: -0.35, se: -0.35, e: -0.10, ne: -0.35, n: -0.35, nw: -0.35, w: -0.10, sw: -0.35 }),
    scale: 0.78,
    gripScale: 0.85,
});

const CODEX_STYLE_SPECS = Object.freeze({
    'agent.codex.gpt56sol': SOL_STYLE,
    'agent.codex.gpt56sol.b': SOL_STYLE,
    'agent.codex.gpt56sol.c': SOL_STYLE,
    'agent.codex.gpt56terra': TERRA_STYLE,
    'agent.codex.gpt56luna': LUNA_STYLE,
    'agent.codex.gpt56luna.b': LUNA_STYLE,
    'agent.codex.default': Object.freeze({
        ...DEFAULT_BASE_STYLE,
        palette: Object.freeze(['#060402', '#213943', '#436165', '#628385']),
    }),
    'agent.codex.default.b': Object.freeze({
        ...DEFAULT_BASE_STYLE,
        palette: Object.freeze(['#060402', '#1b3945', '#28555f', '#556077']),
    }),
});

// Sole hand-authored wrist-grip authority: `anchors.json` (`models[id].wristR`).
function anchoredWrists(spriteId) {
    const wristR = anchors.models[spriteId]?.wristR;
    const wrists = {};
    for (const direction of DIRECTIONS) {
        wrists[direction] = [
            ...(wristR?.walk?.[direction] || []),
            ...(wristR?.idle?.[direction] || []),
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

export const CODEX_WRIST_SPRITE_IDS = Object.freeze(new Set([
    ...Object.keys(CODEX_STYLE_SPECS),
    ...ASTRA_SPRITE_IDS,
]));

// Hand-authored 92px wrist center for any pose group (`walk`, `idle`, `run`, …).
export function wristAnchor(spriteId, group, direction, frame) {
    const track = anchors.models[spriteId];
    return (track?.wristR || track?.wristL)?.[group]?.[direction]?.[frame] || null;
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
    const table = anchors.models[spriteId]?.wristR?.[group];
    return Boolean(table) && DIRECTIONS.every(direction => Array.isArray(table[direction]) && table[direction].length > 0);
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

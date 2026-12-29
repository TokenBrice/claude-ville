// Shared by runtime poses and the roster baker without loading anchors.json.
export const FLIP_DIRECTIONS = Object.freeze(['ne', 'n', 'nw', 'w']);
export const BEHIND_DIRECTIONS = Object.freeze(['e', 'ne']);
const NO_BACK_DIRECTIONS = Object.freeze([]);
const NORTH_BACK_DIRECTIONS = Object.freeze(['n']);

export const ASTRA_SPRITE_IDS = Object.freeze(new Set([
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

export const CODEX_STYLE_SPECS = Object.freeze({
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

export const CODEX_WRIST_SPRITE_IDS = Object.freeze(new Set([
    ...Object.keys(CODEX_STYLE_SPECS),
    ...ASTRA_SPRITE_IDS,
]));

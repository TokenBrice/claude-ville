import { sceneOptions } from './gpu/GpuSceneOptions.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { REST_SEATS } from '../../config/townPlan.js';
import { STATUS_VISUALS, WORLD_BODY_FONT_11 } from '../../config/theme.js';
import { LABEL_INK, WALNUT, fitLabelText, labelFontRevision, measureLabelText, paintWalnutBoard, snapScreenOrigin } from './WorldLabelKit.js';
import { ACTIONABLE_BUCKETS, bucketForAgent, isActionableBucket } from '../../domain/services/SignalLedger.js';
import { repoProfile } from '../shared/RepoColor.js';
import { formatWaitAge } from '../shared/Formatters.js';
import { ledgerPlaqueRows } from '../shared/HarborLedger.js';
import { squadMusterLines } from './RelationshipState.js';
import { getReservedRects } from '../shared/ReservedRects.js';
import {
    getBuildingAttentionBanner,
    getBuildingLabelAccent,
    getBuildingLabelPriority,
} from './BuildingVisualRegistry.js';
import { postcardFrame } from './Postcard.js';
import { hangingSignSwing } from './PixelPennant.js';
import {
    PLAQUE_ATTENTION,
    PLAQUE_MUSTER_MAX_ROWS,
    PLAQUE_PAD,
    WORLD_ASH_ID,
    alphaMaskFromImage,
    carvedBracketBounds,
    drawCarvedMotifBracket,
    isDistrictZoom,
    isForeignRect,
    normalizeSignageMode,
    plaqueShowsCounts,
    roofRowFor,
    signChitRungs,
    signWorldPoint,
    worldAshOrigin,
    worldMaskEntry,
    CARVED_MOTIF_SHEET_ID,
} from './BuildingPlaques.js';

const LANDMARK_LABEL_TYPES = new Set(
    BUILDING_DEFS
        .filter((b) => b.labelPriority === 'landmark')
        .map((b) => b.type),
);

const LABEL_VISIBLE_ZOOM = 1;
const LABEL_DETAIL_ZOOM = 3;
const LABEL_OVERLAP_TOLERANCE = 0.45;
const LABEL_COMPACT_OVERLAP_TOLERANCE = 0.62;

// AG-1 (B3-07, G7-4) — the Tavern's tally: a patron cell after the head band,
// `│ ⊔5 · 14m`, the district's own tankard motif, the exact patron count and
// the oldest wait on a lead's subagents (minute grain, Formatters
// `formatWaitAge`). Patrons are no visitors (V8): the cell never joins the
// work count. At seat capacity the cell fills with the district accent, the
// one "full" state. Static; it changes only when a count or a minute does.
export const PATRON_SEATS_BY_TYPE = REST_SEATS.reduce((seats, seat) => {
    if (seat.building) seats.set(seat.building, (seats.get(seat.building) || 0) + 1);
    return seats;
}, new Map());

const LABEL_SHORT_TEXT = Object.fromEntries(
    BUILDING_DEFS
        .filter((building) => typeof building.shortLabel === 'string' && building.shortLabel.trim())
        .map((building) => [building.type, building.shortLabel.trim().toUpperCase()]),
);

// Element-wise identity equality of two arrays (cache-key comparison).
function sameEntries(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

// Chit text never breaks a word: past `maxChars` it keeps whole words only,
// and a single over-long word stays whole (the plate grows) rather than print
// a half-word. S14.
export function wordFitLabel(value, maxChars = 12) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length <= maxChars) return text;
    const cut = text.lastIndexOf(' ', maxChars);
    return cut > 0 ? text.slice(0, cut) : text.split(' ')[0];
}

const PLACEMENT_REFRESH_MS = 100;
const NO_BOXES = Object.freeze([]);
// Inputs that change on every frame make each key a wasted miss: after this
// many in a row the solve runs bare for a stretch, then samples again.
const PLACEMENT_MISS_LIMIT = 4;
const PLACEMENT_COOLDOWN_FRAMES = 30;

const spriteIds = new Map();
function buildingSpriteId(type) {
    let id = spriteIds.get(type);
    if (!id) spriteIds.set(type, id = `building.${type}`);
    return id;
}

// The placement's scalar inputs, written into `key` in place. The camera and
// dpr stand for the overlay transform, and `foreignMasks` is one array until a
// mask or its place changes. Bodies, names and beacons are left out: they move
// every frame, and `boardsStillClear` asks of them only what the boards need.
function writePlacementKey(key, sprite, ctx, camera, viewport, dpr, counts, options) {
    const { canvas } = ctx;
    let n = 0;
    key[n++] = camera.renderOffsetX;
    key[n++] = camera.renderOffsetY;
    key[n++] = camera.zoom;
    key[n++] = dpr;
    key[n++] = viewport?.width;
    key[n++] = viewport?.height;
    key[n++] = canvas?.width;
    key[n++] = canvas?.height;
    key[n++] = canvas?._claudeVilleCssWidth;
    key[n++] = labelFontRevision;
    key[n++] = sprite.hovered;
    key[n++] = sprite.harborStatus?.failedPushActive;
    key[n++] = sprite.plaqueAttention?.count;
    key[n++] = sprite.plaqueAttention?.bucket;
    key[n++] = options.zoom;
    key[n++] = options.restZoom;
    key[n++] = options.mode;
    key[n++] = options.scaleMode;
    key[n++] = options.theatreMode;
    key[n++] = options.readMode;
    key[n++] = options.selectedType;
    key[n++] = options.hoveredType;
    key[n++] = options.bannerRaised;
    key[n++] = options.foreignMasks;
    const { reserved, ledgerRows, squadRows } = options;
    key[n++] = reserved?.length || 0;
    if (reserved) for (const r of reserved) {
        key[n++] = r.left;
        key[n++] = r.top;
        key[n++] = r.right;
        key[n++] = r.bottom;
    }
    key[n++] = ledgerRows.length;
    for (const row of ledgerRows) {
        key[n++] = row.label;
        key[n++] = row.tail;
        key[n++] = row.tailColor;
        key[n++] = row.color;
        key[n++] = row.profile?.key;
        key[n++] = row.profile?.accent;
    }
    key[n++] = squadRows.length;
    for (const row of squadRows) {
        key[n++] = row.label;
        key[n++] = row.color;
        key[n++] = row.profile?.key;
        key[n++] = row.profile?.accent;
        key[n++] = row.muster?.out;
        key[n++] = row.muster?.returned;
    }
    key[n++] = sprite.buildings.length;
    for (const b of sprite.buildings) {
        const id = buildingSpriteId(b.type);
        const center = sprite._buildingScreenCenter(b);
        const dims = sprite.assets.getDims(id);
        const anchor = sprite.assets.getAnchor(id);
        const patrons = sprite.plaquePatrons?.get(b.type);
        key[n++] = b.type;
        key[n++] = b.label;
        key[n++] = b.labelPriority;
        key[n++] = b.visible;
        key[n++] = b.status;
        key[n++] = b.badgeText;
        key[n++] = center.x;
        key[n++] = center.y;
        key[n++] = dims?.w;
        key[n++] = dims?.h;
        key[n++] = anchor?.[0];
        key[n++] = anchor?.[1];
        key[n++] = sprite.assets.getMask?.(id);
        key[n++] = counts.get(b.type);
        key[n++] = patrons?.count;
        key[n++] = patrons?.age;
        key[n++] = patrons?.full;
        if (!options.readMode) continue;
        const rows = sprite._readPlaques?.get(b.type);
        key[n++] = rows?.length || 0;
        if (rows) for (const row of rows) key[n++] = row;
    }
    key.length = n;
    return key;
}

// The live obstacles against the cached boards: a name or beacon must miss
// each board and post by the solver's own margin, and a box that may lie under
// a board (the caption band) must still lie as it did when the board was placed.
function boardsStillClear(memo, nameBoxes, softBoxes) {
    for (const { plaque, options } of memo.boards) {
        const { x, y, labelScale, poleBottom } = options;
        if (plaqueHitsBoxes(x, y, plaque.width * labelScale, plaque.height * labelScale, 2 * labelScale,
            nameBoxes, poleBottom, labelScale)) return false;
    }
    let at = 0;
    for (const board of memo.rects) {
        for (const box of softBoxes) {
            if (!boxesOverlap(board, box)) continue;
            if (memo.under[at] !== box.left || memo.under[at + 1] !== box.top
                || memo.under[at + 2] !== box.right || memo.under[at + 3] !== box.bottom) return false;
            at += 4;
        }
    }
    return at === memo.under.length;
}

function boxesUnder(rects, softBoxes) {
    const under = [];
    for (const board of rects) {
        for (const box of softBoxes) if (boxesOverlap(board, box)) under.push(box.left, box.top, box.right, box.bottom);
    }
    return under;
}

function finishPlaqueFrame(sprite, drawnTypes) {
    // Only this frame's brackets own their members. Never memoize their tally.
    for (const type of sprite._bracketTallyTypes || []) drawnTypes.add(type);
    sprite._bracketTallyTypes?.clear();
    sprite.plaqueDrawnTypes = drawnTypes;
}

// T3 — carved district plaques (plan 5.3, contract C5). One square walnut
// board per building: a lit top row, a shaded bottom row, a 1 px outline
// and nail heads; the authored EventShapes district motif; the name in
// 11 px Departure Mono at rest or 8 px Press Start 2P on reveal and at
// detail zoom. When anyone is there, the exact occupant count appears
// in 11 px Departure Mono behind a 1 px divider (`FORGE │ 8`). Screen-fixed
// and snapped to whole pixels; drawn on the overlay after the depth pass
// so plaques stay readable over roofs. Hover and selection are the
// plaque's own lit/gold states (5.5): there is no second pill above it.
// If the name does not fit, the plaque falls back to a shorter name, then
// to the motif alone — never to a smaller font.
//
// W4-A (Spec 04 §2.3, §4.2) — the signage diet:
//   - Occupied-only. A landmark with no count, no patrons and no failed
//     push has no chit at rest; hover, selection, READ and The Glass
//     bring it. The dimmed `quiet` board is retired.
//   - Zoom tiers on the camera's rest tier (`restZoom`, R1): OVERVIEW
//     (< 1.6) is the 17 px head band alone; DISTRICT (>= 1.6) adds the
//     Harbor ledger and Command muster rows. Reveals keep full rows.
//   - Layer 0 (`theatreMode`): no resting chit; READ, hover, selection
//     and The Glass still read the village.
//   - `signageMode: 'motifs'`: the Carved Motif bracket carries the tally
//     at rest (world pass); the walnut chit comes only on a reveal.
//   - Placement on the authored `sign.at` column: P0 crown, P1 eave, P2
//     lintel, the first whose board misses every foreign mask (another
//     landmark's alpha, the World Ash), then the shipped micro-offsets
//     and SM-7 hard boxes. The attempt ladder ends motif-only, so a board
//     that fits nowhere falls back to the motif chit before it is dropped.
//   - R4: Command's attention cell is not drawn while its cloth banner is
//     raised.
//   - T5: `plaqueDrawnTypes` records each type whose chit (showing its
//     counts) or bracket tally painted; `plaqueBuildingByAgentId` maps each
//     counted agent to its plaque building, for the next frame's exact
//     `+N` subtraction (CrowdClusterOverlay).
// `glassPass` (§4.7) is the second, clipped pass: READ-equivalent plaques
// for the buildings whose sign anchor satisfies `inGlass(worldX, worldY)`,
// leaving the resting pass's records untouched.
export function drawLabels(ctx, {
    zoom = 1,
    camera = null,
    dpr = ctx.canvas?._claudeVilleDpr ?? globalThis.devicePixelRatio ?? 1,
    viewport = null,
    occupiedBoxes = [],
    harborPendingRepos = [],
    squads = [],
    scaleMode = 'screen-fixed',
    readMode = false,
    selectedType = null,
    reserved = getReservedRects(),
    signageMode = this._signageMode || 'compact',
    theatreMode = false,
    restZoom = this._restZoom ?? zoom,
    glassPass = false,
    inGlass = null,
    hoveredType = this.hovered?.type || null,
    worldAsh = undefined,
    worldAshBox = undefined,
} = {}) {
    if (postcardFrame()) return;
    const mode = normalizeSignageMode(signageMode);
    const labelScale = 1 / Math.max(0.01, zoom);
    const occupied = [];
    // 8.1 — the painted plaque boards (world rects), read by the next
    // frame's moment stage: a moment never stands under a plaque.
    const plaqueRects = [];
    const drawnTypes = new Set();
    if (!glassPass) {
        this.plaqueWorldRects = plaqueRects;
        this._theatreMode = Boolean(theatreMode);
    }
    const district = isDistrictZoom(restZoom);
    const harborLedgerRows = buildHarborLedgerRows(harborPendingRepos);
    const musterRows = this._musterRows(squads);
    const plaqueCounts = this._plaqueCountsByType();
    // SM-7 — a plaque never covers a drawn identity label (T4 name or T2
    // plate) or a T1 plate: the renderer's label pass hands those rects
    // over as `identityWorldRects` just before this call. Names never
    // move; a plaque that cannot clear them in any candidate or fallback
    // is not drawn this frame.
    const nameBoxes = normalizeBoxes(this.identityWorldRects || []);
    // The renderer passes one list as both the names and the occupied boxes.
    const aliased = occupiedBoxes === this.identityWorldRects;
    const normalizedOccupiedBoxes = aliased ? nameBoxes.slice() : normalizeBoxes(occupiedBoxes);
    // Direct callers may supply attention separately from the name layer.
    for (const box of this.attentionWorldRects || []) {
        if (!this.identityWorldRects?.includes(box)) nameBoxes.push(...normalizeBoxes([box]));
    }
    const foreignMasks = this._signForeignMasks(worldAsh !== undefined ? worldAsh : worldAshFromBox(this, worldAshBox));
    const bannerRaised = Boolean(this.attentionBanner?.count);
    let memo;
    if (!glassPass) {
        const previous = this._placementMemo;
        this._placementMemo = null;
        if (this._placementCooldown > 0) {
            this._placementCooldown--;
        } else if (sceneOptions.labelMemo && camera && camera.motionState?.().settled !== false) {
            const now = performance.now();
            // A name never lies under a board, so an aliased list has no soft boxes.
            const softBoxes = aliased ? NO_BOXES : normalizedOccupiedBoxes;
            // Two arrays in turn: the memo keeps the one it was solved from.
            const keys = this._placementKeys || (this._placementKeys = [[], []]);
            const key = writePlacementKey(previous?.key === keys[0] ? keys[1] : keys[0], this, ctx, camera, viewport, dpr, plaqueCounts, {
                zoom, restZoom, mode, scaleMode, theatreMode, readMode, selectedType, hoveredType, bannerRaised,
                foreignMasks, reserved, ledgerRows: harborLedgerRows, squadRows: musterRows,
            });
            if (previous && now >= previous.at && now - previous.at < PLACEMENT_REFRESH_MS
                && sameEntries(previous.key, key) && boardsStillClear(previous, nameBoxes, softBoxes)) {
                this._placementMemo = previous;
                this._placementMisses = 0;
                for (const rect of previous.rects) plaqueRects.push({ ...rect });
                for (const { plaque, options } of previous.boards) this._paintPlaque(ctx, plaque, options);
                finishPlaqueFrame(this, new Set(previous.types));
                return;
            }
            if (previous) this._placementMisses = (this._placementMisses || 0) + 1;
            if (this._placementMisses >= PLACEMENT_MISS_LIMIT) {
                // One more miss after the stretch starts the next one.
                this._placementMisses = PLACEMENT_MISS_LIMIT - 1;
                this._placementCooldown = PLACEMENT_COOLDOWN_FRAMES;
            } else {
                memo = { at: now, key, boards: [], softBoxes };
            }
        }
    }
    const view = this._plaqueWorldViewport(ctx, labelScale);
    // V8 — chrome over the world (the World dock) is occluded screen: a
    // plaque whose board or post would land under it flips below it (or
    // steps left of it), else that candidate is dropped.
    const chromeBoxes = this._reservedWorldBoxes(ctx, reserved);
    // Give selection and incidents first choice of the clear roof columns.
    // Ties depend on the landmark, never insertion order.
    const priority = b => b.type === selectedType ? 4
        : b.type === 'watchtower' && this.harborStatus?.failedPushActive ? 3
        : b.type === 'command' && !bannerRaised && this.plaqueAttention ? 2
        : this.hovered === b || b.type === hoveredType ? 1 : 0;
    const buildingList = [...this.buildings].sort((a, b) => priority(b) - priority(a)
        || this._buildingScreenCenter(a).y - this._buildingScreenCenter(b).y
        || a.type.localeCompare(b.type));

    for (const b of buildingList) {
        const rawLabel = resolveBuildingLabelText(b);
        if (!rawLabel) continue;
        const center = this._buildingScreenCenter(b);
        const dims = this.assets.getDims(`building.${b.type}`);
        if (!dims) continue;
        const isHovered = this.hovered === b || (Boolean(hoveredType) && b.type === hoveredType);
        const isSelected = Boolean(selectedType) && b.type === selectedType;
        const registryLabelPriority = getBuildingLabelPriority(b.type, b.labelPriority);
        const isLandmark = registryLabelPriority === 'landmark' || b.labelPriority === 'landmark' || LANDMARK_LABEL_TYPES.has(b.type);
        const failedPushAlert = b.type === 'watchtower' && this.harborStatus?.failedPushActive;
        // S2 — the plaque number is exactly the distinct live agents whose
        // district this is: folded inside, queued on the apron, or routed
        // here. Bodies merely crossing the footprint on the way elsewhere
        // are not this district's (they count at their destination).
        const count = plaqueCounts.get(b.type) || 0;
        const patrons = this.plaquePatrons?.get(b.type) || null;
        const patronCount = patrons?.count || 0;
        const anchor = this.assets.getAnchor(`building.${b.type}`);
        const anchorY = anchor?.[1] ?? dims.h;
        const sign = signWorldPoint(b.type, center, anchor);
        const inLens = typeof inGlass === 'function'
            && Boolean(inGlass(sign ? sign.x : center.x, sign ? sign.y : center.y));
        if (glassPass && !inLens) continue;
        const reveal = isHovered || isSelected || readMode || glassPass;
        if (!reveal) {
            if (theatreMode || mode === 'motifs') continue;
            if (!(count > 0 || patronCount > 0 || failedPushAlert)) continue;
        }
        const localLabelDensity = estimateLocalLabelDensity(occupied, center.x, center.y);
        const firstOpaque = this.assets.getMask?.(`building.${b.type}`)?.indexOf(1) ?? 0;
        const spriteTop = Math.round(center.y - anchorY) + Math.floor(Math.max(0, firstOpaque) / dims.w);
        const roofY = sign ? signRoofY(this, b.type, sign, Math.round(center.y - anchorY), dims) ?? spriteTop : null;
        const fullRows = district || reveal;
        const labelAttempts = this._labelRenderAttempts(b, {
            isHovered: isHovered || isSelected,
            isLandmark,
            zoom: restZoom,
            compact: !reveal && !failedPushAlert && restZoom < LABEL_DETAIL_ZOOM,
            localLabelDensity,
            harborLedgerRows: fullRows ? harborLedgerRows : [],
            musterRows: fullRows ? musterRows : [],
            readRows: readMode || glassPass ? this._readPlaques?.get(b.type) : null,
        });
        const attention = b.type === 'command' && !bannerRaised ? this.plaqueAttention : null;
        let chosen = null;
        let offView = false;
        for (const attempt of labelAttempts) {
            const plaque = this._measurePlaque(ctx, b, attempt, {
                count, zoom, isHovered, isLandmark, scaleMode,
                attention,
                patrons,
            });
            if (!plaque.title && !plaque.motif) continue;
            const tagW = plaque.width * labelScale;
            const tagH = plaque.height * labelScale;
            const rungs = sign
                ? signChitRungs({ signX: sign.x, signY: sign.y, roofY, boardH: tagH, labelScale })
                : [{ level: 'legacy', x: center.x, y: spriteTop - (isHovered || isSelected ? 30 : 24) * labelScale, poleBottom: spriteTop + 2 * labelScale }];
            for (const rung of rungs) {
                // §2.3 — the rung itself must miss every foreign mask.
                if (sign && chitIsForeign(rung.x, rung.y, tagW, tagH, b.type, foreignMasks, zoom)) continue;
                const placed = placeChit(this, {
                    plaque, attempt, rung, tagW, tagH, labelScale,
                    occupied, normalizedOccupiedBoxes, nameBoxes, chromeBoxes, view,
                    localLabelDensity, isLandmark, isHovered: isHovered || isSelected,
                    building: { left: center.x - dims.w / 2, right: center.x + dims.w / 2, top: spriteTop, bottom: center.y },
                    reject: sign
                        ? (x, y) => chitIsForeign(x, y, tagW, tagH, b.type, foreignMasks, zoom)
                        : null,
                });
                if (placed === 'off-view') {
                    offView = true;
                    break;
                }
                if (placed) {
                    chosen = placed;
                    break;
                }
            }
            if (chosen || offView) break;
        }
        if (!chosen) continue;
        occupied.push(chosen.layout.box);
        const boardW = chosen.plaque.width * labelScale;
        const boardH = chosen.plaque.height * labelScale;
        plaqueRects.push({
            left: chosen.layout.x - boardW / 2,
            top: chosen.layout.y - boardH / 2,
            right: chosen.layout.x + boardW / 2,
            bottom: chosen.layout.y + boardH / 2,
            // W4-A — which building and which §2.3 rung (P0 | P1 | P2,
            // or 'legacy' without a sign anchor): diagnostics only.
            type: b.type,
            level: chosen.level,
        });
        // Subsequent boards and posts must miss the final, clamped geometry.
        // The padded scoring boxes alone allowed one title across another.
        const board = plaqueRects[plaqueRects.length - 1];
        nameBoxes.push(board);
        if (Number.isFinite(chosen.poleBottom) && chosen.poleBottom > board.bottom) {
            nameBoxes.push({
                left: chosen.layout.x - 1.5 * labelScale, right: chosen.layout.x + 2.5 * labelScale,
                top: board.bottom, bottom: chosen.poleBottom,
            });
        }
        const options = {
            x: chosen.layout.x,
            y: chosen.layout.y,
            labelScale,
            poleBottom: chosen.poleBottom,
            isHovered,
            isSelected,
            isLandmark,
            alert: failedPushAlert,
            accent: getBuildingLabelAccent(b.type, WALNUT.text),
        };
        this._paintPlaque(ctx, chosen.plaque, options);
        memo?.boards.push({ plaque: chosen.plaque, options });
        if ((count > 0 || patronCount > 0) && plaqueShowsCounts(chosen.plaque, { count, patrons: patronCount })) {
            drawnTypes.add(b.type);
        }
    }
    if (!glassPass) {
        if (memo) {
            memo.rects = plaqueRects.map(rect => ({ ...rect }));
            memo.types = [...drawnTypes];
            memo.under = boxesUnder(memo.rects, memo.softBoxes);
            memo.softBoxes = null;
            this._placementMemo = memo;
        }
        finishPlaqueFrame(this, drawnTypes);
    }
}

// One chit rung through the shipped micro-offsets, view clamp, chrome
// flip and SM-7 name check. Returns `{ plaque, layout, poleBottom }`,
// null when this rung fails, or 'off-view' when the building is out of
// the frame (no rung can show it then).
function placeChit(sprite, {
    plaque, attempt, rung, tagW, tagH, labelScale,
    occupied, normalizedOccupiedBoxes, nameBoxes, chromeBoxes, view,
    localLabelDensity, isLandmark, isHovered, building, reject,
}) {
    const layout = resolveLabelLayout({
        candidates: sprite._labelLayoutCandidates(isLandmark, isHovered).map(({ dx, dy }) => ({ dx: dx * labelScale, dy: dy * labelScale })),
        occupied,
        occupiedExternal: normalizedOccupiedBoxes,
        hardBoxes: nameBoxes,
        hardPad: 2 * labelScale,
        poleBottom: rung.poleBottom,
        labelScale,
        centerX: rung.x,
        centerY: rung.y,
        tagW,
        tagH,
        maxOverlap: attempt.overlapTolerance,
        localLabelDensity,
        reject,
    });
    if (!layout) return null;
    const labelOverlap = layout.overlap != null ? layout.overlap : boxesOverlapRatio(layout.box, occupied);
    if (labelOverlap > attempt.overlapTolerance) return null;
    if (attempt.blockAgents && boxesOverlapRatio(layout.box, normalizedOccupiedBoxes) > attempt.overlapTolerance) return null;
    const candidate = { plaque, layout, poleBottom: rung.poleBottom, level: rung.level };
    // S13 — a plaque stays inside the visible world: shifted in whole
    // while its building stands in view, hidden when the building is
    // off-frame (a bare count cell at the edge would be an orphan). The
    // shift must not land it on a name either.
    if (view && !placePlaqueInView(candidate, view, {
        buildingLeft: building.left,
        buildingRight: building.right,
        buildingTop: building.top,
        buildingBottom: building.bottom,
        tagW,
        tagH,
    })) return 'off-view';
    const poleBottom = rung.poleBottom;
    if (chromeBoxes.length && !clearPlaqueOfChrome(layout, {
        tagW, tagH, pad: 2 * labelScale, poleBottom, chromeBoxes, view,
    })) return null;
    // The post counts as much as the board: a walker's name crossing the
    // post reads as a plaque drawn over the name.
    if (plaqueHitsBoxes(layout.x, layout.y, tagW, tagH, 2 * labelScale, nameBoxes, poleBottom, labelScale)) return null;
    // A view clamp or chrome flip may have moved the board: it must still
    // miss every foreign mask.
    if (reject && reject(layout.x, layout.y)) return null;
    return candidate;
}

// §2.3 — foreign(rect) for a board centred on (x, y): >= 12 px² of another
// landmark's or the World Ash's mask.
function chitIsForeign(x, y, tagW, tagH, ownType, foreignMasks, zoom) {
    if (!foreignMasks?.length) return false;
    return isForeignRect({ left: x - tagW / 2, top: y - tagH / 2, right: x + tagW / 2, bottom: y + tagH / 2 }, foreignMasks, ownType, zoom);
}

// §2.3 — roofY: the first opaque row of the building's own mask inside
// the sign column's ± 16 band, in world rows; cached per mask and column.
// Null until the mask is resident.
function signRoofY(sprite, type, sign, spriteTopWorld, dims) {
    const mask = sprite.assets.getMask?.(`building.${type}`) || null;
    if (!mask || mask.length < dims.w * dims.h) return null;
    const cache = sprite._signRoofCache || (sprite._signRoofCache = new Map());
    let entry = cache.get(type);
    if (!entry || entry.mask !== mask || entry.x !== sign.at[0]) {
        entry = { mask, x: sign.at[0], row: roofRowFor(mask, dims.w, dims.h, sign.at[0]) };
        cache.set(type, entry);
    }
    return entry.row == null ? null : spriteTopWorld + entry.row;
}

// The foreign masks every chit is checked against: each building's
// alpha mask placed in world space, plus the World Ash. Rebuilt only when
// the building list, a mask or the ash changes. `worldAsh`: undefined
// derives the ash from its resident sheet (`setWorldAshMask` overrides),
// false leaves it out, or an explicit `{ mask, w, h, left?, top? }`.
export function signForeignMasks(worldAsh = undefined) {
    const ash = worldAsh === false ? null : worldAsh || resolveWorldAshMask(this);
    const buildings = this.buildings || [];
    const types = [];
    const masks = [];
    for (const b of buildings) {
        types.push(b.type);
        masks.push(this.assets.getMask?.(`building.${b.type}`) || null);
    }
    // Landmark integrals and the ash's are cached apart: a caller handing
    // a fresh ash object never rebuilds the nine landmark tables. The
    // cache keys on each resident mask's identity, not its presence, so a
    // replaced mask (an asset reload or a re-baked sheet) rebuilds its
    // summed-area table at once.
    let landmarks = this._foreignLandmarkCache;
    if (!landmarks || landmarks.buildings !== buildings
        || !sameEntries(landmarks.types, types) || !sameEntries(landmarks.masks, masks)) {
        const entries = [];
        buildings.forEach((b, index) => {
            const mask = masks[index];
            const id = `building.${b.type}`;
            const dims = this.assets.getDims?.(id);
            const anchor = this.assets.getAnchor?.(id);
            if (!mask || !dims || !Array.isArray(anchor)) return;
            const center = this._buildingScreenCenter(b);
            const entry = worldMaskEntry(b.type, mask, dims.w, dims.h, Math.round(center.x - anchor[0]), Math.round(center.y - anchor[1]));
            if (entry) entries.push(entry);
        });
        landmarks = this._foreignLandmarkCache = { buildings, types, masks, entries };
        this._foreignMaskCache = null;
    }
    let ashCache = this._foreignAshCache;
    // The ash object may be moved in place, so its bounds are compared by value.
    if (!ashCache || ashCache.ash !== ash || ashCache.mask !== ash?.mask || ashCache.left !== ash?.left
        || ashCache.top !== ash?.top || ashCache.w !== ash?.w || ashCache.h !== ash?.h) {
        let entry = null;
        if (ash?.mask && ash.w > 0 && ash.h > 0) {
            const origin = Number.isFinite(ash.left) && Number.isFinite(ash.top) ? ash : worldAshOrigin();
            entry = worldMaskEntry('world-ash', ash.mask, ash.w, ash.h, origin.left, origin.top);
        }
        ashCache = this._foreignAshCache = { ash, mask: ash?.mask, left: ash?.left, top: ash?.top, w: ash?.w, h: ash?.h, entry };
        this._foreignMaskCache = null;
    }
    if (!this._foreignMaskCache) {
        this._foreignMaskCache = ashCache.entry ? [...landmarks.entries, ashCache.entry] : landmarks.entries;
    }
    return this._foreignMaskCache;
}

// `worldAshBox` (the integrator's World Ash prop, when it has no mask to
// hand): a world box `{ left, top, right, bottom }` or `{ x, y, w, h }`
// is taken as solid, a `{ mask, w, h, left, top }` as is. Cached by its
// coordinates, so a fresh object each frame costs nothing.
function worldAshFromBox(sprite, box) {
    if (box === undefined) return undefined;
    if (!box) return false;
    if (box.mask) return box;
    const left = Math.round(box.left ?? box.x);
    const top = Math.round(box.top ?? box.y);
    const w = Math.round(box.w ?? ((box.right ?? NaN) - left));
    const h = Math.round(box.h ?? ((box.bottom ?? NaN) - top));
    if (![left, top, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return undefined;
    const key = `${left},${top},${w},${h}`;
    if (sprite._worldAshBoxCache?.key !== key) {
        sprite._worldAshBoxCache = { key, ash: { mask: new Uint8Array(w * h).fill(1), w, h, left, top } };
    }
    return sprite._worldAshBoxCache.ash;
}

// The World Ash crown as a foreign mask: an explicit `setWorldAshMask`,
// else read once from the resident `veg.tree.ash.world` sheet.
function resolveWorldAshMask(sprite) {
    if (sprite._worldAshMask !== undefined) return sprite._worldAshMask;
    const image = sprite.assets?.has?.(WORLD_ASH_ID, { request: false }) ? sprite.assets.get(WORLD_ASH_ID, { request: false }) : null;
    if (!image) return null;
    if (sprite._worldAshSource === image) return sprite._worldAshDerived || null;
    sprite._worldAshSource = image;
    const mask = alphaMaskFromImage(image);
    const anchor = sprite.assets.getAnchor?.(WORLD_ASH_ID);
    const origin = worldAshOrigin(Array.isArray(anchor) && (anchor[0] || anchor[1]) ? anchor : undefined);
    sprite._worldAshDerived = mask ? { mask, w: image.width, h: image.height, left: origin.left, top: origin.top } : null;
    return sprite._worldAshDerived;
}

// Overrides the World Ash mask (`{ mask, w, h, left?, top? }`, null for
// none); `undefined` returns to deriving it from the resident sheet.
export function setWorldAshMask(entry) {
    this._worldAshMask = entry === undefined ? undefined : (entry || null);
    this._foreignAshCache = null;
    this._foreignMaskCache = null;
}

// §4.2 — the Settings signage value: `compact` (the walnut chit at rest)
// or `motifs` (the Carved Motif bracket at rest, the chit on a reveal).
export function setSignageMode(mode) {
    const next = normalizeSignageMode(mode);
    const changed = next !== this._signageMode;
    this._signageMode = next;
    return changed;
}

export function getSignageMode() {
    return normalizeSignageMode(this._signageMode);
}

// §4.2 Carved Motifs — the bracket bolted at `sign.at`, in the building's
// own depth slot (Canvas: graded with the depth pass, clipped to each
// column it spans; GPU: the ungraded functional overlay takes the C2
// grade per ink). The tally is the district's live count plus patrons,
// from the last label pass; Layer 0 (Theatre, postcards) hangs the sign
// without it. A painted tally is recorded for T5.
export function drawCarvedMotif(ctx, building, entry, wx, wy, splitPass = 'whole', horizonY = null, column = null) {
    if (this._signageMode !== 'motifs') return;
    const baseAnchor = this.assets.getAnchor?.(entry.id);
    const sign = signWorldPoint(building.type, { x: wx, y: wy }, baseAnchor);
    if (!sign) return;
    if (splitPass !== 'whole' && splitPass !== 'column' && Number.isFinite(horizonY)
        && (splitPass === 'back' ? sign.at[1] >= horizonY : sign.at[1] < horizonY)) return;
    const stage = postcardFrame() || this._theatreMode === true;
    const tally = stage ? 0 : signTally(this, building.type);
    const swing = hangingSignSwing(sign.x, sign.y, this.motionScale > 0 && !stage);
    const bounds = carvedBracketBounds(sign.x, sign.y, tally, swing);
    const clip = splitPass === 'column' && column ? column : null;
    if (clip && (bounds.right <= clip.worldLeft || bounds.left >= clip.worldRight)) return;
    ctx.save();
    if (clip) {
        ctx.beginPath();
        ctx.rect(clip.worldLeft, bounds.top, clip.worldRight - clip.worldLeft, bounds.bottom - bounds.top);
        ctx.clip();
    }
    const painted = drawCarvedMotifBracket(ctx, {
        x: sign.x,
        y: sign.y,
        type: building.type,
        tally,
        grade: this._overlayLightGrade(),
        image: carvedMotifSheet(this),
        swing,
    });
    ctx.restore();
    if (painted) (this._bracketTallyTypes || (this._bracketTallyTypes = new Set())).add(building.type);
}

// The live tally a bracket shows: the district's plaque count plus its
// patrons, from the last label pass (one frame, like plaqueWorldRects).
function signTally(sprite, type) {
    const work = sprite._plaqueCounts?.get(type) || 0;
    const patrons = sprite.plaquePatrons?.get(type)?.count || 0;
    return work + patrons;
}

// The baked `prop.carvedMotifs` sheet when resident, else null (the
// bracket then draws the identical pixels itself).
function carvedMotifSheet(sprite) {
    if (!sprite.assets?.has?.(CARVED_MOTIF_SHEET_ID, { request: false })) return null;
    return sprite.assets.get(CARVED_MOTIF_SHEET_ID, { request: false }) || null;
}

// World rect of the visible canvas (inset by a screen margin), read from
// the overlay transform; null when the context cannot say (tests).
export function plaqueWorldViewport(ctx, labelScale) {
    if (typeof ctx?.getTransform !== 'function' || !ctx.canvas?.width) return null;
    const matrix = ctx.getTransform();
    if (!matrix || typeof matrix.inverse !== 'function' || !matrix.a || !matrix.d) return null;
    const inverse = matrix.inverse();
    const map = (x, y) => ({ x: inverse.a * x + inverse.c * y + inverse.e, y: inverse.b * x + inverse.d * y + inverse.f });
    const topLeft = map(0, 0);
    const bottomRight = map(ctx.canvas.width, ctx.canvas.height);
    const margin = 4 * labelScale;
    return {
        left: topLeft.x + margin,
        top: topLeft.y + margin,
        right: bottomRight.x - margin,
        bottom: bottomRight.y - margin,
    };
}

// True when a plaque board centred on (x, y) — plus `pad` for the selected
// gold rim — or, when `poleBottom` is given, its post (3 screen px wide,
// `px` world px per screen px, from the board's foot down to
// `poleBottom`) crosses any box.
function plaqueHitsBoxes(x, y, tagW, tagH, pad, boxes, poleBottom = null, px = 1) {
    const left = x - tagW / 2 - pad;
    const right = x + tagW / 2 + pad;
    const top = y - tagH / 2 - pad;
    const bottom = y + tagH / 2 + pad;
    const poleTop = y + tagH / 2;
    const hasPole = Number.isFinite(poleBottom) && poleBottom > poleTop;
    const poleLeft = x - 1.5 * px;
    const poleRight = x + 2.5 * px;
    for (const box of boxes) {
        if (left < box.right && right > box.left && top < box.bottom && bottom > box.top) return true;
        if (hasPole && poleLeft < box.right && poleRight > box.left && poleTop < box.bottom && poleBottom > box.top) return true;
    }
    return false;
}

// V8 reserved rects (integer CSS px over the world canvas) as world boxes
// under the overlay transform; empty when the context cannot say.
export function reservedWorldBoxes(ctx, reserved) {
    const out = this._chromeWorldBoxes || (this._chromeWorldBoxes = []);
    out.length = 0;
    if (!reserved?.length || typeof ctx?.getTransform !== 'function') return out;
    const matrix = ctx.getTransform();
    if (!matrix || typeof matrix.inverse !== 'function' || !matrix.a || !matrix.d) return out;
    const inverse = matrix.inverse();
    // PF-4 — the renderer maintains the overlay's CSS width on the canvas
    // (see Camera._viewportWidth); read it before any DOM layout state.
    const cssWidth = ctx.canvas?._claudeVilleCssWidth || ctx.canvas?.clientWidth || 0;
    const dpr = cssWidth > 0 ? ctx.canvas.width / cssWidth : (globalThis.devicePixelRatio || 1);
    for (const rect of reserved) {
        const x0 = rect.left * dpr;
        const y0 = rect.top * dpr;
        const x1 = rect.right * dpr;
        const y1 = rect.bottom * dpr;
        const ax = inverse.a * x0 + inverse.c * y0 + inverse.e;
        const ay = inverse.b * x0 + inverse.d * y0 + inverse.f;
        const bx = inverse.a * x1 + inverse.c * y1 + inverse.e;
        const by = inverse.b * x1 + inverse.d * y1 + inverse.f;
        out.push({ left: Math.min(ax, bx), right: Math.max(ax, bx), top: Math.min(ay, by), bottom: Math.max(ay, by) });
    }
    return out;
}

// Keeps a plaque (board and post) off reserved chrome: flipped just below
// the chrome it touches, else stepped left of it, staying inside `view`.
// Returns false (layout restored) when neither clears every chrome box.
function clearPlaqueOfChrome(layout, { tagW, tagH, pad, poleBottom, chromeBoxes, view }) {
    const px = pad / 2;
    const hits = () => plaqueHitsBoxes(layout.x, layout.y, tagW, tagH, pad, chromeBoxes, poleBottom, px);
    if (!hits()) return true;
    const startX = layout.x;
    const startY = layout.y;
    const move = (x, y) => {
        const dx = x - layout.x;
        const dy = y - layout.y;
        layout.x = x;
        layout.y = y;
        layout.box = {
            left: layout.box.left + dx,
            right: layout.box.right + dx,
            top: layout.box.top + dy,
            bottom: layout.box.bottom + dy,
        };
    };
    const inView = () => !view || (layout.x - tagW / 2 >= view.left && layout.x + tagW / 2 <= view.right
        && layout.y - tagH / 2 >= view.top && layout.y + tagH / 2 <= view.bottom);
    for (const chrome of chromeBoxes) {
        if (!plaqueHitsBoxes(startX, startY, tagW, tagH, pad, [chrome], poleBottom, px)) continue;
        move(startX, chrome.bottom + pad + tagH / 2);
        if (inView() && !hits()) return true;
        move(chrome.left - pad - tagW / 2, startY);
        if (inView() && !hits()) return true;
    }
    move(startX, startY);
    return false;
}

// Moves a chosen plaque layout wholly inside `view`, or returns false when
// its building is out of view (then the plaque is not drawn at all).
function placePlaqueInView(chosen, view, { buildingLeft, buildingRight, buildingTop, buildingBottom, tagW, tagH }) {
    const { layout } = chosen;
    const left = layout.x - tagW / 2;
    const top = layout.y - tagH / 2;
    if (left >= view.left && top >= view.top && left + tagW <= view.right && top + tagH <= view.bottom) return true;
    const buildingInView = buildingRight > view.left && buildingLeft < view.right
        && buildingBottom > view.top && buildingTop < view.bottom
        && layout.x >= view.left && layout.x <= view.right;
    if (!buildingInView || tagW > view.right - view.left || tagH > view.bottom - view.top) return false;
    const dx = Math.min(Math.max(left, view.left), view.right - tagW) - left;
    const dy = Math.min(Math.max(top, view.top), view.bottom - tagH) - top;
    layout.x += dx;
    layout.y += dy;
    layout.box = {
        left: layout.box.left + dx,
        right: layout.box.right + dx,
        top: layout.box.top + dy,
        bottom: layout.box.bottom + dy,
    };
    return true;
}

// T3 plaque count per district: each live body counted once, at the
// district it belongs to — the building it stands folded into, else the
// building its walk is routed to (walking there or queued on the apron),
// else its session's assigned building. A body only crossing another
// district's footprint on its walk counts at its destination. One pass
// over the sprites per label frame.
// W5.5a — the same pass counts every live body that needs action
// (SignalLedger's actionable buckets, the T1 beacon population) into
// `plaqueAttention`: null at zero, else the exact count and the lead
// bucket's hue and motif for the Command plaque's attention cell.
export function plaqueCountsByType(now = Date.now()) {
    const counts = this._plaqueCounts || (this._plaqueCounts = new Map());
    counts.clear();
    const patrons = this._plaquePatrons || (this._plaquePatrons = new Map());
    for (const tally of patrons.values()) {
        tally.count = 0;
        tally.oldestSince = 0;
    }
    const actionable = this._plaqueActionable || (this._plaqueActionable = Object.fromEntries(ACTIONABLE_BUCKETS.map(name => [name, 0])));
    for (const name of ACTIONABLE_BUCKETS) actionable[name] = 0;
    let actionableTotal = 0;
    // W4-A (§4.2 T5) — each counted body's plaque building, by the same
    // fold/route/target derivation (patrons at their patron building),
    // so CrowdClusterOverlay subtracts exactly the members a painted chit
    // or bracket tally already shows.
    const owners = this.plaqueBuildingByAgentId instanceof Map
        ? this.plaqueBuildingByAgentId
        : (this.plaqueBuildingByAgentId = new Map());
    owners.clear();
    for (const sprite of this.agentSprites || []) {
        const agent = sprite?.agent;
        if (!agent || agent.isDeparted || sprite._archiveAnim || sprite.isArrivalPending?.()) continue;
        const bucket = bucketForAgent(agent);
        if (isActionableBucket(bucket)) {
            actionable[bucket]++;
            actionableTotal++;
        }
        // V8 (M12) — a plaque number means work: a resting body (7.1 seat)
        // counts in no work count, and a petitioner in the Command queue
        // (7.2) counts at its own district, never at Command. AG-1 — a
        // body resting at a building's seats or standing room is that
        // building's patron, tallied apart (the Tavern's cell).
        if (sprite.visitRole === 'rest') {
            const at = this._arrivedPatronBuilding(sprite);
            if (!at) continue;
            let tally = patrons.get(at);
            if (!tally) patrons.set(at, tally = { count: 0, oldestSince: 0 });
            tally.count++;
            if (agent.id != null) owners.set(agent.id, at);
            const wait = sprite._subagentWait;
            if (wait?.pint && wait.since > 0 && (!tally.oldestSince || wait.since < tally.oldestSince)) tally.oldestSince = wait.since;
            continue;
        }
        if (sprite.visitRole === 'queue') {
            const own = String(agent.targetBuildingType || agent.lastKnownBuildingType || '').trim();
            if (own && own !== 'command') {
                counts.set(own, (counts.get(own) || 0) + 1);
                if (agent.id != null) owners.set(agent.id, own);
            }
            continue;
        }
        const fold = sprite._foldBuildingType || null;
        const route = sprite._lastBuildingType || null;
        const passing = Boolean(sprite.moving && fold && route && route !== fold);
        const type = (passing ? route : fold)
            || route
            || String(agent.targetBuildingType || '').trim()
            || null;
        if (!type) continue;
        counts.set(type, (counts.get(type) || 0) + 1);
        if (agent.id != null) owners.set(agent.id, type);
    }
    const lead = actionableTotal ? ACTIONABLE_BUCKETS.find(name => actionable[name] > 0) : null;
    this.plaqueAttention = lead ? { count: actionableTotal, bucket: lead, ...PLAQUE_ATTENTION[lead] } : null;
    const tallies = this.plaquePatrons || (this.plaquePatrons = new Map());
    tallies.clear();
    for (const [type, tally] of patrons) {
        if (!tally.count) continue;
        const seats = PATRON_SEATS_BY_TYPE.get(type) || 0;
        tallies.set(type, {
            count: tally.count,
            age: tally.oldestSince ? formatWaitAge(now - tally.oldestSince) : '',
            full: seats > 0 && tally.count >= seats,
        });
    }
    return counts;
}

export function labelLayoutCandidates(isLandmark, isHovered) {
    const major = isLandmark || isHovered;
    const drift = major ? 9 : 7;
    return [
        { dx: 0, dy: 0 },
        { dx: -drift, dy: -9 },
        { dx: drift, dy: -9 },
        { dx: -drift, dy: 9 },
        { dx: drift, dy: 9 },
        { dx: major ? 0 : -4, dy: -14 },
        { dx: major ? 0 : 4, dy: -14 },
        { dx: 0, dy: major ? 18 : 14 },
        { dx: -drift, dy: major ? 18 : 14 },
        { dx: drift, dy: major ? 18 : 14 },
        { dx: major ? 0 : -6, dy: major ? 26 : 19 },
        { dx: major ? 0 : 6, dy: major ? 26 : 19 },
        { dx: -drift, dy: -18 },
        { dx: drift, dy: -18 },
        // Escape rows for a roof crowded with names: step the board
        // further up rather than onto a label.
        { dx: 0, dy: -30 },
        { dx: -drift * 2, dy: -30 },
        { dx: drift * 2, dy: -30 },
        { dx: 0, dy: -42 },
    ];
}

export function labelRenderAttempts(building, { isHovered, isLandmark, zoom, compact = false, localLabelDensity = 0, harborLedgerRows = [], musterRows = [], readRows = null }) {
    const compactText = this._labelTextFor(building, LABEL_VISIBLE_ZOOM, false);
    if (readRows?.length) {
        return [{
            text: compactText,
            rows: readRows.map(label => ({ label })),
            hideCount: true,
            motif: true,
            maxTextWidth: 180,
            rowMaxWidth: 180,
            overlapTolerance: 1,
            blockAgents: false,
        }];
    }
    const major = isHovered || isLandmark;
    const overlapScale = localLabelDensity >= 2 ? 1.2 : 1;
    const baseText = this._labelTextFor(building, zoom, isHovered);
    const isHarborLedger = building.type === 'harbor' && harborLedgerRows.length > 0;
    // W7.5 — the Command plaque's muster rows ride the compact name like
    // the harbor ledger; the fallbacks below drop them, as they do there.
    const isMuster = building.type === 'command' && musterRows.length > 0;
    const attempts = [{
        compact,
        text: isHarborLedger || isMuster ? compactText : baseText,
        rows: isHarborLedger ? harborLedgerRows : isMuster ? musterRows : [],
        // The plaque's head number is a visitor count; above commit rows
        // it read as "N pending", so the ledger plaque drops it.
        hideCount: isHarborLedger,
        rowMaxWidth: isHovered ? 214 : isHarborLedger ? 204 : 184,
        motif: true,
        maxTextWidth: isHovered ? 190 : isLandmark ? 132 : 96,
        overlapTolerance: major ? Math.min(0.92, LABEL_OVERLAP_TOLERANCE * overlapScale) : 0.3,
        blockAgents: true,
    }];
    if (compactText && (compactText !== baseText || isHarborLedger || isMuster)) {
        attempts.push({
            compact: true,
            text: compactText,
            motif: true,
            maxTextWidth: isLandmark ? 92 : 76,
            overlapTolerance: major ? Math.min(0.95, LABEL_COMPACT_OVERLAP_TOLERANCE * overlapScale) : 0.38,
            blockAgents: true,
        });
    }
    // Last resort: the district motif alone (plus the exact count). The
    // name never falls back to a smaller, off-grid font.
    attempts.push({
        compact: true,
        text: '',
        motif: true,
        maxTextWidth: 0,
        overlapTolerance: major ? 1 : 0.9,
        blockAgents: false,
    });
    return attempts;
}

function resolveLabelLayout({
    candidates,
    occupied,
    occupiedExternal = [],
    hardBoxes = [],
    hardPad = 0,
    poleBottom = null,
    labelScale = 1,
    centerX,
    centerY,
    tagW,
    tagH,
    maxOverlap = LABEL_OVERLAP_TOLERANCE,
    localLabelDensity = 0,
    reject = null,
}) {
    let best = null;
    let bestOverlap = Number.POSITIVE_INFINITY;
    const boxPad = (localLabelDensity >= 2 ? 2 : 4) * labelScale;
    const bottomPad = tagH * 0.55 + (localLabelDensity >= 2 ? 4 : 6) * labelScale;
    const blocked = [...occupied, ...occupiedExternal];

    for (const { dx, dy } of candidates) {
        const labelX = centerX + dx;
        const labelY = centerY + dy;
        if (hardBoxes.length && plaqueHitsBoxes(labelX, labelY, tagW, tagH, hardPad, hardBoxes, poleBottom, labelScale)) continue;
        // §2.3 — a micro-offset never moves a chit onto a foreign mask.
        if (reject && reject(labelX, labelY)) continue;
        const tagLeft = labelX - tagW / 2;
        const tagTop = labelY - tagH / 2;
        const box = {
            left: tagLeft - boxPad,
            top: tagTop - (boxPad - labelScale),
            right: tagLeft + tagW + boxPad,
            bottom: tagTop + tagH + bottomPad,
        };
        const overlap = boxesMaxOverlapRatio(box, blocked);
        if (overlap === 0) {
            return { x: labelX, y: labelY, box };
        }
        if (overlap < bestOverlap) {
            bestOverlap = overlap;
            best = { x: labelX, y: labelY, box, overlap };
        }
    }
    if (bestOverlap > maxOverlap) return null;
    return best;
}

function normalizeBoxes(boxes = []) {
    return boxes.map((box) => {
        if (box && 'left' in box && 'right' in box && 'top' in box && 'bottom' in box) return box;
        if (!box || !('w' in box) || !('h' in box)) return null;
        return {
            left: box.x,
            right: box.x + box.w,
            top: box.y,
            bottom: box.y + box.h,
        };
    }).filter(Boolean);
}

// 5.6 — building-face chits and ground ledgers are for the building you
// are looking at: shown on selection or hover, or once the camera is close
// enough (zoom >= 3) for them to be part of the scene rather than grain.
export function chitsVisible(type) {
    if (!type) return true;
    return (this._zoom || 0) >= 3 || this._selectedBuildingType === type || this.hovered?.type === type;
}

// One small dark plate with one factual line on it, screen-fixed 11 px
// Departure Mono at a world anchor (5.4: never world-scaled). Used by the
// building instruments so counts read identically wherever they appear.
// S4 — a ledger never prints inside a T1 attention plate's footprint:
// the plate is the loudest thing there and the ledger steps aside.
// Returns true when drawn.
export function drawInstrumentPlate(sprite, ctx, x, y, text, { color = '#e8e2d6', align = 'center', type = null, border = null } = {}, fillLine) {
    const line = String(text || '');
    // XP-5 — a postcard frame prints no instrument plate.
    if (!line || postcardFrame() || !sprite._chitsVisible(type)) return false;
    const zoom = sprite._zoom > 0 ? sprite._zoom : 1;
    ctx.save();
    ctx.font = WORLD_BODY_FONT_11;
    const width = measureLabelText(ctx, line) + 8;
    const left = align === 'center' ? -Math.round(width / 2) : 0;
    const rect = { x: x + (left - 1) / zoom, y: y - 8 / zoom, w: (width + 2) / zoom, h: 16 / zoom };
    if (rectHitsAttention(sprite, rect)) {
        ctx.restore();
        return false;
    }
    ctx.translate(x, y);
    ctx.scale(1 / zoom, 1 / zoom);
    snapScreenOrigin(ctx);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = LABEL_INK.plateOutline;
    ctx.fillRect(left - 1, -8, width + 2, 16);
    ctx.fillStyle = LABEL_INK.plate;
    ctx.fillRect(left, -7, width, 14);
    if (border) {
        ctx.fillStyle = border;
        ctx.fillRect(left, -7, width, 1);
    }
    ctx.fillStyle = color;
    fillLine(line, left + 4, 4);
    ctx.restore();
    return true;
}

// World rects ({x, y, w, h}) of this frame's T1 plates and beacons, handed
// over by the renderer's label pass.
function rectHitsAttention(sprite, rect) {
    for (const other of sprite.attentionWorldRects || []) {
        if (rect.x < other.x + other.w && rect.x + rect.w > other.x
            && rect.y < other.y + other.h && rect.y + rect.h > other.y) return true;
    }
    return false;
}

// True when a world rect crosses a T1 plate/beacon, a drawn identity
// label (T2 plate or T4 name; last label pass) or any drawn body.
export function rectHitsSignalOrBody(rect) {
    if (rectHitsAttention(this, rect)) return true;
    for (const other of this.identityWorldRects || []) {
        if (rect.x < other.x + other.w && rect.x + rect.w > other.x
            && rect.y < other.y + other.h && rect.y + rect.h > other.y) return true;
    }
    for (const sprite of this.agentSprites || []) {
        const box = sprite?._bodyBox;
        if (!box || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) continue;
        if (rect.x < sprite.x + box.right && rect.x + rect.w > sprite.x + box.left
            && rect.y < sprite.y + box.bottom && rect.y + rect.h > sprite.y + box.top) return true;
    }
    return false;
}

// W5.3 — the attention banner's walnut count board: the exact actionable
// count, screen-fixed (zoom cancelled, whole pixels) under the tip of the
// cloth the status part (`status.<bucket>`) hangs. Static: it moves only
// when the drop steps, and is absent when no one needs action.
export function drawAttentionBannerBoard(sprite, ctx, building, entry, wx, wy, splitPass, horizonY, column, state, fillCount) {
    const banner = getBuildingAttentionBanner(building.type);
    if (!banner) return;
    const drop = banner.drops[Math.max(0, Math.min(banner.drops.length - 1, state.tier | 0))];
    const [lx, clothTop] = banner.at;
    const ly = clothTop + drop + (banner.boardGap ?? 2);
    if (splitPass === 'column' && column) {
        if (lx < column.sx || lx >= column.sx + column.sw) return;
    } else if (
        splitPass !== 'whole'
        && Number.isFinite(horizonY)
        && (splitPass === 'back' ? ly >= horizonY : ly < horizonY)
    ) return;
    const baseAnchor = sprite.assets.getAnchor(entry.id);
    if (!baseAnchor) return;
    const zoom = sprite._zoom > 0 ? sprite._zoom : 1;
    const text = String(state.count);
    ctx.save();
    ctx.translate(Math.round(wx - baseAnchor[0] + lx), Math.round(wy - baseAnchor[1] + ly));
    ctx.scale(1 / zoom, 1 / zoom);
    snapScreenOrigin(ctx);
    ctx.font = WORLD_BODY_FONT_11;
    const width = Math.round(measureLabelText(ctx, text)) + PLAQUE_PAD * 2 + 2;
    const height = 15;
    const left = -Math.round(width / 2);
    paintWalnutBoard(ctx, left, 0, width, height, { nails: false, lit: false });
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = WALNUT.count;
    fillCount(text, left + 1 + PLAQUE_PAD, 11);
    ctx.restore();
}

// Building-face chit (`VISITING`, `MSG`): screen-fixed, and only for the
// building in view (5.6) — otherwise the plaque count already says it.
export function drawRitualLabel(ctx, x, y, label, color, alpha = 1, type = null) {
    const text = wordFitLabel(label, 12).toUpperCase();
    if (!text || !this._chitsVisible(type)) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    this._drawInstrumentPlate(ctx, x, y, text, { color: '#fff0c4', border: color });
    ctx.restore();
}

export function portalRitualLabel(ritual) {
    const lifecycle = ritual?.commandLifecycle;
    const fallback = lifecycle?.kind === 'spawn'
        ? 'SUMMON'
        : lifecycle?.kind === 'close'
            ? 'DISMISS'
            : lifecycle?.kind === 'wait'
                ? 'ATTUNE'
                : lifecycle?.kind === 'resume'
                    ? 'RECALL'
                    : lifecycle?.kind === 'send_input'
                        ? 'TETHER'
                        : 'PORTAL';
    return wordFitLabel(ritual?.label || fallback, 12).toUpperCase();
}

export function buildingCapacityForLabel(building) {
    const explicit = Number(building?.visitCapacity);
    if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.floor(explicit));
    const capacity = building?.capacity;
    if (capacity && typeof capacity === 'object') {
        const work = Number(capacity.work);
        if (Number.isFinite(work) && work > 0) return Math.max(1, Math.floor(work));
    }
    return Array.isArray(building?.visitTiles)
        ? Math.max(1, Math.min(6, building.visitTiles.filter((tile) => !tile.overflow || tile.role === 'work').length))
        : 0;
}

// 4.2 / 6.3 — the exact counts beside the rooms. A room the art does not
// have is never invented: the surplus is the overflow number, and waiting
// occupants are counted, never lit.
export function drawRoomCount(ctx, localPoint, shouldDrawLocalY, state) {
    const at = state.profile.countAt;
    if (!Array.isArray(at) || !shouldDrawLocalY(at[1])) return;
    const point = localPoint(at[0], at[1]);
    const overflow = state.overflow > 0 ? ` · +${state.overflow} more` : '';
    const text = `${state.working} working · ${state.waiting} waiting${overflow}`;
    this._drawInstrumentPlate(ctx, point.x, point.y, text, { color: '#e8e4ec' });
}

// U-P4 — the Harbor plaque's ledger in the shared grammar: one row per
// repo (`repo · branch N`), failed repos first in the failure ink, then
// the oldest pending, and an explicit `+N more` row.
function buildHarborLedgerRows(repos = []) {
    return ledgerPlaqueRows(repos, { maxRows: 4 }).map((row) => {
        if (row.more) return { label: row.label, color: WALNUT.text };
        return {
            label: `${row.name} · ${row.detail}`,
            tail: String(row.count),
            tailColor: row.failed ? STATUS_VISUALS.errored.color : null,
            color: row.failed ? STATUS_VISUALS.errored.color : (row.profile?.labelText || row.profile?.accent || '#f6d384'),
            profile: row.profile || null,
        };
    });
}

// W7.5 — muster rows for the Command plaque: the parent's name in its
// repo ink behind the repo swatch, then the exact `· out ▸ returned`.
export function musterRows(squads = []) {
    return squadMusterLines(squads, { maxRows: PLAQUE_MUSTER_MAX_ROWS }).map((line) => {
        if (line.kind === 'more') return { label: line.text, color: WALNUT.text };
        const profile = line.project ? repoProfile(line.project) : null;
        return {
            label: line.name,
            color: profile?.labelText || profile?.accent || WALNUT.count,
            profile,
            muster: { out: line.out, returned: line.returned },
        };
    });
}

export function labelTextFor(building, zoom, isHovered) {
    const label = resolveBuildingLabelText(building);
    if (zoom >= LABEL_DETAIL_ZOOM) return label;
    const short = LABEL_SHORT_TEXT[building.type];
    if (short) return short;
    const words = label.split(/\s+/).filter(Boolean);
    if (words.length === 1) return label;
    if (words.length === 2) return words.join(' ');
    return `${words[0]} ${words[1]}`;
}

function resolveBuildingLabelText(building) {
    const explicit = String(building.label || '').trim();
    if (explicit) return explicit.toUpperCase();
    const short = LABEL_SHORT_TEXT[building.type];
    if (short) return short.toUpperCase();
    if (!building.type) return '';
    const tokenized = String(building.type).replace(/[_-]/g, ' ');
    return tokenized
        .split(/\s+/)
        .map((word) => word[0]?.toUpperCase() + word.slice(1).toLowerCase())
        .join(' ');
}

export function labelMetrics(ctx, building, {
    text,
    labelFont,
    maxTextWidth,
    zoom,
    isHovered,
    isLandmark,
    scaleMode = 'screen-fixed',
}) {
    const zoomBucket = zoom >= LABEL_DETAIL_ZOOM ? 'detail' : zoom >= LABEL_VISIBLE_ZOOM ? 'mid' : 'far';
    const key = `${building.type}|${text}|${labelFont}|${maxTextWidth}|${zoomBucket}|${scaleMode}|${isHovered ? 1 : 0}|${isLandmark ? 1 : 0}`;
    if (this._labelFontRevision !== labelFontRevision) {
        this._labelMetricsCache.clear();
        this._labelFontRevision = labelFontRevision;
    }
    const cached = this._labelMetricsCache.get(key);
    if (cached) return cached;

    const displayText = fitLabelText(ctx, text, maxTextWidth);
    const metrics = { displayText, width: measureLabelText(ctx, displayText) };
    this._labelMetricsCache.set(key, metrics);
    return metrics;
}

export function boxesOverlap(a, b) {
    return a.left < b.right
        && a.right > b.left
        && a.top < b.bottom
        && a.bottom > b.top;
}

function boxesOverlapRatio(box, boxes) {
    if (!boxes || boxes.length === 0) return 0;
    const boxArea = Math.max(0, (box.right - box.left) * (box.bottom - box.top));
    if (boxArea === 0) return 0;

    let overlapArea = 0;
    for (const other of boxes) {
        const overlapLeft = Math.max(box.left, other.left);
        const overlapTop = Math.max(box.top, other.top);
        const overlapRight = Math.min(box.right, other.right);
        const overlapBottom = Math.min(box.bottom, other.bottom);
        const overlapWidth = overlapRight - overlapLeft;
        const overlapHeight = overlapBottom - overlapTop;
        if (overlapWidth <= 0 || overlapHeight <= 0) continue;
        overlapArea += overlapWidth * overlapHeight;
    }

    return Math.min(1, overlapArea / boxArea);
}

function boxesMaxOverlapRatio(box, boxes) {
    if (!boxes || boxes.length === 0) return 0;
    const boxArea = Math.max(0, (box.right - box.left) * (box.bottom - box.top));
    if (boxArea === 0) return 0;

    let maxOverlap = 0;
    for (const other of boxes) {
        const overlapLeft = Math.max(box.left, other.left);
        const overlapTop = Math.max(box.top, other.top);
        const overlapRight = Math.min(box.right, other.right);
        const overlapBottom = Math.min(box.bottom, other.bottom);
        const overlapWidth = overlapRight - overlapLeft;
        const overlapHeight = overlapBottom - overlapTop;
        if (overlapWidth <= 0 || overlapHeight <= 0) continue;
        maxOverlap = Math.max(maxOverlap, (overlapWidth * overlapHeight) / boxArea);
    }

    return Math.min(1, maxOverlap);
}

function estimateLocalLabelDensity(occupiedBoxes, centerX, centerY) {
    if (!occupiedBoxes.length) return 0;
    const radius = 95;
    const radiusSq = radius * radius;
    let nearby = 0;

    for (const box of occupiedBoxes) {
        const cx = (box.left + box.right) / 2;
        const cy = (box.top + box.bottom) / 2;
        const dx = cx - centerX;
        const dy = cy - centerY;
        if (dx * dx + dy * dy <= radiusSq) {
            nearby++;
        }
    }

    return nearby;
}

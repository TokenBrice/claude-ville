import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { nightBodyCell, paletteIdentity } from './AgentLayerRecords.js';
import { drawGroundMarks } from './AgentGroundMarks.js';
import { departedTableau } from './AgentGpuOverlayRenderer.js';
import { cosGlobalLevitationLift, normalizeChiefOfStaffScope } from './ChiefOfStaffRegalia.js';
import { releaseCanvasBackingStore, releaseCanvasMap } from './CanvasBudget.js';
import { sourceGeneration } from './Compositor.js';
import { snapBodyPx } from './MotionClock.js';
import { FALLBACK_SEAT_DROP, seatLineOffset } from './RestSeats.js';
import { SpriteSheet, IDLE_FRAMES, WALK_FRAMES } from './SpriteSheet.js';
import { guildWork, observedRequest } from './GuildGestures.js';

// Plan 2.7 — crowd-pressure bodies use the baked 0.5x LOD sheet at world scale 1.
const CROWD_LOD_SCALE = 0.5;

// Stamp box (feet-relative) covering shadow, outline and the apex status cell.
export const IMPOSTOR_BOX = Object.freeze({ left: -9, top: -22, width: 18, height: 28 });

const BUDGET_IMPOSTOR_BODY_BOX = Object.freeze({
    left: IMPOSTOR_BOX.left + 1,
    right: IMPOSTOR_BOX.left + IMPOSTOR_BOX.width - 1,
    top: IMPOSTOR_BOX.top + 1,
    bottom: 3,
});

export function releaseXraySilhouetteCache(cache) {
    if (!cache || typeof cache.values !== 'function') return;
    for (const entry of cache.values()) {
        releaseCanvasBackingStore(entry?.canvas || entry);
    }
    cache.clear();
}

const PATRON_SLUMP_TIER = 3;

const PATRON_SLUMP_TEXELS = 4; // J39 — was 3

export const DISTRESS_LIMITED = 'limited';

// 7.3 — authored work strips (relaxed 2026-11-23, operator decision):
// arrived WORKING villagers hold/cycle their tool-class work strip for the
// whole tool call on a seeded burst/pause cycle (2-3 s work, 1.5-2.5 s
// breather), while RitualConductor keeps its 6-ritual cap for sparks and
// overlays. During an admitted ritual the strip stays locked to the ritual's
// gesture period so the contact frame lands on the WorkDownbeat strike.
export const WORK_STRIP_GROUPS = new Set(['strike', 'tinker', 'gaze']);

// A read cell owns the book and the body's movement, but has no contact
// joint. Keep its page-turn cadence separate from the three contact strips.
export function holdsWorkPose(group) {
    return group === 'read' || WORK_STRIP_GROUPS.has(group);
}

// Explicit per-frame idle breathing bob (replaces sine rounding that evaluated
// to 0 on every IDLE frame and scenic posture).
const IDLE_BOB_BY_FRAME = Object.freeze([0, 0, -1, 0]);

// 2.3 — how long the resolved command slip shows its wax seal. Static mark,
// bounded to the lifecycle event that earned it.
const SEALED_SLIP_MS = 1800;

export function validSpriteSource(source) {
    return Boolean(source?.width > 0 && source?.height > 0);
}

function easeOutCubic(t) {
    const c = Math.max(0, Math.min(1, t));
    return 1 - Math.pow(1 - c, 3);
}

// V7 — a body rides the backing-pixel grid only while it is on the move; a
// stop-and-look pause is a stop, so the body rests on a whole texel through it.
export function bodyPlacementMoving(sprite) {
    return Boolean(sprite.moving) && !(sprite._stopLookActiveMs > 0);
}

// Attention layout runs before drawing. Both passes need this frame's foot
// anchor, including bridge lift, even on the first frame at a new FX scale.
export function bodyPlacement(sprite, ctx, zoom, y) {
    const anchor = sprite._bodyAnchor || (sprite._bodyAnchor = {});
    const moving = bodyPlacementMoving(sprite);
    anchor.dpr = (Number(ctx?.canvas?._claudeVilleDpr) || 1) / (sprite._bodyFxDivisor || 1);
    anchor.x = snapBodyPx(sprite.x, moving, zoom, anchor.dpr);
    anchor.y = snapBodyPx(y, moving, zoom, anchor.dpr);
    return anchor;
}

// A sprite can leave the viewport while still holding the last frame. Keep
// one eviction subscription for exactly the strip that frame samples.
function trackStrip(sprite, strip) {
    const previous = sprite._frameGeometry?.markPose?.strip;
    if (previous === strip) return;
    previous?.onEvict?.delete(sprite._invalidateStrip);
    if (strip) {
        sprite._invalidateStrip ||= () => clearBodyFrame(sprite);
        (strip.onEvict ||= new Set()).add(sprite._invalidateStrip);
    }
}

export function clearBodyFrame(sprite) {
    trackStrip(sprite, null);
    if (sprite._poseCell) sprite._poseCell.canvas = null;
    sprite._poseCell = null;
    if (sprite._frameGeometry) sprite._frameGeometry.markPose = null;
    if (sprite._gpuRecordArgs) {
        sprite._gpuRecordArgs.pose = null;
        sprite._gpuRecordArgs.layer = null;
        sprite._gpuRecordArgs.hat = null;
    }
    if (sprite._layerDesc) sprite._layerDesc.sheet = null;
    if (sprite._frostTintState) sprite._frostTintState.source = null;
    sprite._gpuFrameRecord = null;
    sprite._layerFrame = null;
    sprite.gpuOverlayRenderer?.releaseRenderResources?.();
}

export function drawAtScreenPosition(ctx, zoom, renderMode, activeProfileRefs) {
    this._zoom = zoom;
    // The body-frame marks (carried lantern and artifact, workflow
    // ribbon, Report Cairn) are laid out by this frame's 1:1 body only. A
    // hidden, impostor, overview or crowd-LOD frame keeps none, so no GPU
    // record or Canvas blit stands at the last full-body position.
    this._lanternMark = null;
    this._artifactMark = null;
    this._ribbonMark = null;
    this._cairnMark = null;
    this._cosUpdraftMark = null;
    this._cosWingsMark = null;
    this._cosCrownMark = null;

    // A pending body (materialize beat, dispatch comet, gate entry queue)
    // is hidden on both backends: no stale GPU record stands in for it.
    if (this.isArrivalPending()) {
        this._lowZoomImpostor = false;
        clearBodyFrame(this);
        return;
    }

    // V7 — the one placement value of this frame (snapBodyPx). The body
    // (Canvas and GPU record), crowd LOD, impostors, ground marks, x-ray,
    // body box, hit test and every head or name anchor read it, so no
    // per-agent layer detaches by a sub-texel from the body.
    const anchor = bodyPlacement(this, ctx, zoom, this.y);
    this._placeDpr = anchor.dpr;
    this._placeX = anchor.x;
    this._placeY = anchor.y;

    // Archive fade. The renderer sets `_archiveAnim = { startedAt }` on
    // agent:removed and disposes the sprite when progress >= 1; our job is
    // the visual fade + sparkle flash + pinned FINAL bubble. We wrap the
    // remaining draw body in save/restore so alpha unwinds cleanly.
    const archiveProgress = this._archiveFadeProgress();
    if (archiveProgress >= 1) {
        this._lowZoomImpostor = false;
        clearBodyFrame(this);
        return;
    }
    let archivePushed = false;
    if (archiveProgress > 0) {
        ctx.save();
        // Reduced-motion (motionScale === 0): hard cut, no ramp.
        const fadeAlpha = this.motionScale > 0 ? Math.max(0, 1 - archiveProgress) : 0;
        ctx.globalAlpha *= fadeAlpha;
        // #32 — departure dissolves upward: lift the whole sprite a few
        // pixels as it fades so it reads as rising away, not vanishing in
        // place. Eased so the drift accelerates with the fade. Reduced
        // motion already hard-cuts (fadeAlpha 0), so the shift is unseen.
        if (this.motionScale > 0) {
            ctx.translate(0, -easeOutCubic(archiveProgress) * 9);
        }
        archivePushed = true;
    }

    const currentStatus = this.agent?.status || null;
    if (currentStatus !== this._lastStatus) {
        if (currentStatus === AgentStatus.COMPLETED) this._completedAtMs = Date.now();
        this._sealedSlipUntil = 0;
        // 2.3 — the command slip is sealed only here, on the observed
        // lifecycle transition out of the wait. A pending approval, however
        // old, never earns the seal.
        if (this._lastStatus === AgentStatus.WAITING_ON_USER && this._lastWaitReason === 'approval') {
            this._sealedSlipUntil = Date.now() + SEALED_SLIP_MS;
        }
        this._lastStatus = currentStatus;
    }
    if (currentStatus === AgentStatus.WAITING_ON_USER) this._lastWaitReason = observedRequest(this);

    // An action-needed body stays 1:1 in a crowd. Only the Canvas fallback
    // caps how many do (`_urgentBodyFolded`, OverlaySlotPlanner): in a mass
    // outage the rest keep the impostor, whose status cell and T1 beacon
    // still carry the state.
    const urgent = [AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED].includes(this.agent?.status);
    const budgetMode = renderMode !== 'full' && !this.selected && !this.hovered
        && !normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope)
        && (!urgent || (!this.gpuWorldEnabled && this._urgentBodyFolded === true));
    this._lowZoomImpostor = false;
    this._snowCap = null;
    this._neonPrismMark = null;
    this._claudeHaloMark = null;
    this._providerRegaliaMark = null;
    if (budgetMode && !this.gpuWorldEnabled) {
        clearBodyFrame(this);
        this._setBodyBox(
            this._placeX,
            this._placeY,
            this._placeX + BUDGET_IMPOSTOR_BODY_BOX.left,
            this._placeY + BUDGET_IMPOSTOR_BODY_BOX.top,
            this._placeX + BUDGET_IMPOSTOR_BODY_BOX.right,
            this._placeY + BUDGET_IMPOSTOR_BODY_BOX.bottom,
        );
        this._budgetImpostorXray = true;
        this._drawBudgetImpostor(ctx);
        if (departedTableau(this)) this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
        if (!this._onOpenFloor && !this.selected && !this._occludedByWorld && !this._behindBuilding) this._drawNameTag(ctx);
        if (archivePushed) ctx.restore();
        return;
    }
    this._budgetImpostorXray = false;

    if (!this.compositor) {
        clearBodyFrame(this);
        if (archivePushed) ctx.restore();
        return;
    }

    drawWithProfile.call(this, ctx, zoom, budgetMode, archiveProgress, activeProfileRefs, renderMode);
    if (archivePushed) ctx.restore();
}

function drawWithProfile(ctx, zoom, budgetMode, archiveProgress, activeProfileRefs, renderMode) {
    const profile = this._resolveDrawProfile();
    let { identity, spriteId, profileKey } = profile;
    const { paletteKey, variant, accessory, equipmentAssetId, accessoryAssetId, cleanupKey, teamTrim, envoy, sovereign } = profile;
    // 2.4 — the signature belongs to (agent id, canonical sprite family).
    this.signature(spriteId);

    const layered = Boolean(this.compositor.accessoryImage && this.assets?.get);
    const modelSource = layered ? this.assets.get(spriteId) : null;
    const accessorySource = layered && accessoryAssetId ? this.assets.get(accessoryAssetId) : null;
    const committed = this._committedDrawProfile;
    const sourcesChanged = committed && (committed.compositor !== profile.compositor
        || committed.assets !== profile.assets || committed.compositorAssets !== profile.compositorAssets);
    if (!validSpriteSource(this.spriteCanvas) || this._spriteProfileKey !== profileKey
        || sourcesChanged
        || (layered && accessorySource !== this._layerProfile?.accessorySource)
        || (modelSource && modelSource !== this.spriteCanvas)) {
        const profileRefs = activeProfileRefs.get(profileKey);
        const shared = profileRefs?.baseProfile;
        const sharedCanvas = shared?.compositor === profile.compositor && shared.assets === profile.assets
            && shared.compositorAssets === profile.compositorAssets ? profileRefs.baseCanvas : null;
        // Plan 2.4 — the shared rim is baked into the sheet both backends
        // sample. Sheets that get their baked weapon scrubbed take the rim
        // after the scrub (_prepareSpriteCanvas), so no ghost outline is
        // left where the weapon was.
        const baseCanvas = layered ? modelSource : sharedCanvas
            || this.compositor.spriteFor(spriteId, paletteKey, variant, accessory, teamTrim, {
                outline: cleanupKey === 'raw',
                envoy, sovereign,
            });
        const spriteCanvas = layered ? baseCanvas : this._prepareSpriteCanvas(baseCanvas, identity, profileKey);
        if (validSpriteSource(spriteCanvas)) {
            // Commit the body, bounds and GPU source generation together.
            // A pending lazy sheet leaves the previous generation intact.
            const spriteSheet = new SpriteSheet(spriteCanvas);
            this._syncProfileOwnership(profileKey, [spriteId, equipmentAssetId, accessoryAssetId]);
            if (!layered) {
                baseCanvas.__cvProfileKeys ||= new Set();
                baseCanvas.__cvProfileKeys.add(profileKey);
            }
            const committedRefs = activeProfileRefs.get(profileKey);
            if (committedRefs) {
                committedRefs.baseCanvas = layered ? null : baseCanvas;
                committedRefs.baseProfile = layered ? null : profile;
            }
            this._gpuBaseSpriteCanvas = baseCanvas;
            this._layerProfile = layered ? {
                palette: paletteIdentity(spriteId, variant, teamTrim, this.assets.palettes?.[paletteKey]?.trim, { envoy, sovereign }),
                paletteKey, accessory, identity, accessorySource,
                boundsKey: [spriteId, cleanupKey, accessory, sourceGeneration(accessorySource)].join('|'),
            } : null;
            if (layered) baseCanvas.__cvSourceGeneration ??= String(sourceGeneration(baseCanvas));
            this._equipmentAssetId = equipmentAssetId;
            this.spriteCanvas = spriteCanvas;
            this.spriteSheet = spriteSheet;
            this._spriteProfileKey = profileKey;
            this._spriteIdentity = identity;
            this._committedDrawProfile = profile;
            releaseCanvasMap(this._frozenTintCellCache);
            releaseXraySilhouetteCache(this._xraySilhouetteCache);
            this._updatePrivateDerivedEstimate();
            this._cellBoundsCache.clear();
        }
    }

    if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) {
        clearBodyFrame(this);
        return;
    }
    if (this._spriteProfileKey !== profileKey || (sourcesChanged && this._committedDrawProfile !== profile)) {
        identity = this._spriteIdentity;
        profileKey = this._spriteProfileKey;
        spriteId = identity.spriteId || profileKey.split('|')[0];
    }
    this._syncProfileOwnership(profileKey, []);

    // The update loop owns the body's pose (walk, stop beat, idle);
    // lingering departures and reduced motion hold a resting idle frame
    // even if stale movement state remains on the projected agent.
    if (departedTableau(this) || this.motionScale <= 0) this.animState = 'idle';

    // Plan 2.7 — crowd-pressure GPU bodies sample the baked 0.5x LOD sheet
    // at world scale 1, so they stay on the world's texel grid instead of
    // a fractional nearest minification. Selected, hovered, action-needed
    // agents and Chiefs of Staff stay 1:1. V7 — the
    // LOD cell stands on the same per-direction foot anchor as the 1:1
    // body; its own bounds only size the body box.
    if (budgetMode) {
        drawCrowdLod.call(this, ctx, identity, spriteId, profileKey, renderMode);
        return;
    }

    if (!this.gpuWorldEnabled && !this.selected && zoom < 1) {
        drawOverview.call(this, ctx, zoom);
        return;
    }

    drawFullBody.call(this, ctx, zoom, identity, spriteId, profileKey, archiveProgress);
}

// Each committed sprite owns its SpriteSheet. Dropping the sheet also drops
// the memo, including the old canvas and measured bounds after a profile swap.
const crowdLayouts = new WeakMap();

function drawCrowdLod(ctx, identity, spriteId, profileKey, renderMode) {
    const seat = this._risenForChild() ? null : this._seatedSeat();
    const seatLine = seat ? seatLineOffset(seat) : null;
    const group = seat ? 'idle' : this.animState;
    const frame = seat ? 0 : this.frame;
    const drawX = this._placeX;
    const drawY = this._placeY;
    const lift = this._drawBaseY == null ? 0 : this._drawBaseY - this.y;
    const version = this.assets?.assetVersion;
    let layout = crowdLayouts.get(this.spriteSheet);
    if (!layout || layout.canvas !== this.spriteCanvas || layout.profileKey !== profileKey
        || layout.group !== group || layout.direction !== this.direction || layout.frame !== frame
        || layout.drawX !== drawX || layout.drawY !== drawY || layout.seatLine !== seatLine
        || layout.renderMode !== renderMode || layout.lift !== lift || layout.version !== version) {
        let cell = this.spriteSheet.cell(group, this.direction, frame);
        const bounds = this._getCellContentBounds(cell);
        const anchor = this._stableFootAnchor(this.direction);
        const dx = drawX - Math.round(anchor.cx2 * CROWD_LOD_SCALE / 2);
        const dy = drawY + 2 - Math.floor(anchor.maxY * CROWD_LOD_SCALE) + (seat ? FALLBACK_SEAT_DROP : 0);
        if (seat) {
            const rows = Math.max(1, Math.ceil((drawY + seatLine - dy + 1) / CROWD_LOD_SCALE));
            if (rows < cell.sh) cell = { ...cell, sh: rows };
        }
        layout = {
            canvas: this.spriteCanvas, profileKey, group, direction: this.direction, frame,
            drawX, drawY, seatLine, renderMode, lift, version, cell, bounds, dx, dy,
            left: dx + Math.floor(bounds.minX * CROWD_LOD_SCALE),
            right: dx + Math.ceil((bounds.maxX + 1) * CROWD_LOD_SCALE),
            contentTopY: dy + Math.floor(bounds.minY * CROWD_LOD_SCALE),
            markWidth: this._stableContentWidth() * CROWD_LOD_SCALE,
        };
        crowdLayouts.set(this.spriteSheet, layout);
    }
    // Full-detail frames share these outputs. Always restore them and submit
    // live marks and records, even when the fixed-scale layout hasn't moved.
    const { cell, bounds, dx, dy, contentTopY } = layout;
    this._setBodyBox(drawX, drawY, layout.left, contentTopY, layout.right, drawY + 3);
    const poseCell = this._poseCell || (this._poseCell = {
        sx: 0, sy: 0, sw: 0, sh: 0, source: 'sheet', group: null, meta: null, now: null, canvas: null, dx: 0, dy: 0, drawScale: 1,
    });
    poseCell.sx = cell.sx;
    poseCell.sy = cell.sy;
    poseCell.sw = cell.sw;
    poseCell.sh = cell.sh;
    poseCell.source = 'sheet';
    poseCell.group = null;
    poseCell.meta = null;
    poseCell.now = null;
    poseCell.canvas = this.spriteCanvas;
    poseCell.dx = dx;
    poseCell.dy = dy;
    poseCell.drawScale = CROWD_LOD_SCALE;
    this._layoutGroundMarks(layout.markWidth);
    const frameGeometry = this._frameGeometry || (this._frameGeometry = {});
    frameGeometry.cell = cell;
    frameGeometry.dx = dx;
    frameGeometry.dy = dy;
    frameGeometry.bounds = bounds;
    frameGeometry.cellSize = undefined;
    frameGeometry.drawScale = CROWD_LOD_SCALE;
    frameGeometry.poseGroup = null;
    frameGeometry.poseFrame = -1;
    frameGeometry.markCell = null;
    trackStrip(this, null);
    frameGeometry.markPose = null;
    frameGeometry.seated = false;
    frameGeometry.lod = true;
    frameGeometry.guild = null;
    const recordArgs = this._gpuRecordArgs || (this._gpuRecordArgs = {});
    recordArgs.cell = cell;
    recordArgs.dx = dx;
    recordArgs.dy = dy;
    recordArgs.drawScale = CROWD_LOD_SCALE;
    recordArgs.profileKey = profileKey;
    recordArgs.spriteId = spriteId;
    recordArgs.alpha = 1;
    recordArgs.contentTopY = contentTopY;
    recordArgs.identity = identity;
    recordArgs.frameGeometry = frameGeometry;
    recordArgs.pose = null;
    recordArgs.hat = this._layerProfile ? this._cellHead(cell, null, CROWD_LOD_SCALE, false) : null;
    recordArgs.lod = true;
    recordArgs.layer = null;
    this._setGpuFrameRecord(recordArgs);
    if (!this.gpuWorldEnabled) this._drawBudgetImpostor(ctx);
    if (!this.gpuWorldEnabled && !departedTableau(this) && !this._occludedByWorld && !this._behindBuilding) {
        this._drawToolGlyphBadge(ctx, this._labelTopY(contentTopY));
    }
    if (!this.gpuWorldEnabled && !this._onOpenFloor && !this.selected && !this._occludedByWorld && !this._behindBuilding) {
        this._drawNameTag(ctx);
    }
}

function drawOverview(ctx, zoom) {
    this._lowZoomImpostor = true;
    const box = BUDGET_IMPOSTOR_BODY_BOX;
    const scale = zoom > 0 ? 1 / zoom : 1;
    this._setBodyBox(this._placeX, this._placeY,
        this._placeX + box.left * scale, this._placeY + box.top * scale,
        this._placeX + box.right * scale, this._placeY + box.bottom * scale);
    clearBodyFrame(this);
    // Plan 2.3 — the overview keeps the same single contact shadow.
    this._layoutGroundMarks(this._stableContentWidth());
    drawGroundMarks(ctx, this._groundMarks);
    this._drawLowZoomImpostor(ctx, zoom);
    if (departedTableau(this)) {
        this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
    }
    // T1 — waiting, errored and rate-limited agents are marked by the
    // overlay's attention beacon and plate (AttentionPlates.js), which
    // hold at every zoom, including this overview.
    if (!this._occludedByWorld && !this._behindBuilding) this._drawToolGlyphBadge(ctx);
}

function drawEffortMark(ctx, mark, night) {
    const source = mark.stamp || mark.source;
    ctx.drawImage(night ? nightBodyCell(source, night) : source, mark.x, mark.y);
}

function drawFullBody(ctx, zoom, identity, spriteId, profileKey, archiveProgress) {
    // #13 — tired villagers hold an eye-shut idle frame; the posture cue
    // supplies the override so the slump reads as a held rest, not motion.
    const posture = this._moodPostureCue();
    // #41 — when there is no active mood override, a villager parked at a
    // scenic loiter point adopts a place-specific resting stance (lean,
    // read, gaze). Mood always wins; scenic posture only fills the neutral
    // idle case. Purely static (no pulse), so reduced motion shows the same.
    if (posture.staticDy === 0 && posture.bobScale === 1 && posture.idleFrame == null) {
        const scenic = this._scenicPostureCue();
        if (scenic) {
            if (Number.isFinite(scenic.staticDy)) posture.staticDy = scenic.staticDy;
            if (Number.isFinite(scenic.bobScale)) posture.bobScale = scenic.bobScale;
            if (scenic.idleFrame != null) posture.idleFrame = scenic.idleFrame;
        }
    }
    // 7.1 — a seated villager holds one still frame: the sit strip's held
    // row, else the idle row-6 cell lowered onto the seat (fallback).
    // AG-5 — a lead risen for its blocked child stands at its place.
    // AG-6 — a distress pose holds one idle frame too: the errored back
    // stands still, the ground sitter's fallback shuts its eyes.
    const seat = this._risenForChild() ? null : this._seatedSeat();
    const distress = this._distressPose();
    const settledThink = !seat && !distress && this.animState === 'idle' && this._stillWorkSettled();
    const renderFrame = seat
        ? 0
        : distress
            ? (distress === DISTRESS_LIMITED ? IDLE_FRAMES - 1 : 0)
            : settledThink
                ? 0
                : (this.animState === 'idle' && posture.idleFrame != null)
                    ? posture.idleFrame
                    : this.frame;
    const cell = this.spriteSheet.cell(seat || distress ? 'idle' : this.animState, this.direction, renderFrame);
    // 2.2 — an authored action pose replaces the idle body for this frame.
    // Geometry stays the base cell's (same 92 px cell, same feet anchor), so
    // only the source image and source rect change and the body never jumps.
    let pose = this._actionStripPose(identity, spriteId);
    let bodyCell = pose ? pose.cell : cell;
    // The drawn cell before any seat clip: the W3-D body marks read its
    // own opaque rows (`_bodyMarkRuns`).
    const markCell = bodyCell;
    const markPose = pose;
    const bodySource = pose ? pose.source : this.spriteCanvas;
    const poseCell = this._poseCell || (this._poseCell = {
        sx: 0, sy: 0, sw: 0, sh: 0, source: 'sheet', group: null, meta: null, now: null, canvas: null, dx: 0, dy: 0, drawScale: 1,
    });
    poseCell.sx = bodyCell.sx;
    poseCell.sy = bodyCell.sy;
    poseCell.sw = bodyCell.sw;
    poseCell.sh = bodyCell.sh;
    poseCell.source = pose ? 'strip' : 'sheet';
    poseCell.group = pose ? pose.group : null;
    poseCell.meta = pose ? pose.strip.meta : null;
    poseCell.now = pose ? pose.now : null;
    poseCell.canvas = bodySource;
    // Where this cell was laid out (world texels); the x-ray re-blits it.
    poseCell.dx = 0;
    poseCell.dy = 0;
    poseCell.drawScale = 1;
    const cellSize = this.spriteSheet?.cellSize || 92;
    const bounds = this._getCellContentBounds(this._layerProfile ? bodyCell : cell, pose);
    // Explicit 0 / 0 / -1 / 0 breathing step keyed by `this.frame` (seeded
    // per agent via `_idlePhaseFrames`), replacing the sine rounding that
    // collapsed to 0 on every IDLE frame and scenic posture.
    // #40 — distressed villagers carry a head-down drop while storming the
    // Pharos, layered on the idle bob (animated) or the static posture
    // offset (reduced motion). Walking keeps the drop so the gait reads
    // hunched all the way to the watchtower.
    const distressDrop = this._distressPostureDrop();
    const now = Date.now();
    const recoilDrop = this._pushRecoilDrop(now);
    // 7.3 — an authored wait or work pose holds its own frame: no idle bob.
    // W3-D — a settled still worker holds its frame too (no breathing bob).
    const heldStrip = Boolean(seat) || settledThink || (pose && (pose.group === 'wait' || holdsWorkPose(pose.group)));
    const idleBob = posture.bobScale > 0 && recoilDrop === 0
        ? (IDLE_BOB_BY_FRAME[((this.frame % IDLE_FRAMES) + IDLE_FRAMES) % IDLE_FRAMES] || 0)
        : 0;
    // AG-6 — a held distress pose stands on its feet, still: the pose
    // replaces the hunch's whole-body drop while planted.
    const bobY = departedTableau(this)
        ? 2
        : distress
        ? 0
        : this.animState === 'idle' && !heldStrip
        ? this.motionScale > 0
            ? idleBob + distressDrop + recoilDrop
            : posture.staticDy + distressDrop + recoilDrop
        : distressDrop + recoilDrop;
    // #28 — handoff acknowledgement: a single 180ms upward dip-and-settle so
    // the baton landing reads as the child nodding back. Half-sine envelope;
    // never fires under reduced motion (setHandoffAck guards motionScale 0).
    let ackBobY = 0;
    if (Number.isFinite(this._handoffAckStart) && this.motionScale > 0) {
        const ackAge = this._motionNowMs() - this._handoffAckStart;
        if (ackAge >= 0 && ackAge < 180) {
            ackBobY = -Math.round(Math.sin((ackAge / 180) * Math.PI) * 2.4);
        } else {
            this._handoffAckStart = null;
        }
    }
    // W3-D — the PairAffinity ally nod: a 1-texel dip on the motion clock
    // (`_motionNowMs`), so a capture or a scrub repeats it exactly.
    if (Number.isFinite(this._allyNodStart) && this.motionScale > 0) {
        const nodAge = this._motionNowMs() - this._allyNodStart;
        if (nodAge >= 0 && nodAge < 180) {
            ackBobY += Math.round(Math.sin((nodAge / 180) * Math.PI));
        } else {
            this._allyNodStart = null;
        }
    }
    // V7 — every cell of this facing (walk, idle, action strip, GPU
    // record) stands on one foot anchor at the frame's placement, so arm
    // swing or a lifted foot never shifts the whole body. The per-frame
    // bounds only size the body box, labels and hit test.
    const anchor = this._stableFootAnchor(this.direction);
    const drawX = this._placeX;
    const drawY = this._placeY;
    // #36 — context-strain tremble: a tiny ±1px horizontal shiver once the
    // context window is nearly full (ratio >= 0.85), so the body language
    // reads as strain. Reduced motion (motionScale 0) skips the shiver.
    const trembleX = seat || distress ? 0 : this._contextStrainTremble();
    const dx = drawX - Math.round(anchor.cx2 / 2) + trembleX;
    // Raise the whole pose, leaving its ground marks and label on the walk plane.
    const isGlobalCos = this.agent?.isGlobalChiefOfStaff === true
        || normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope) === 'global';
    const levitationPx = isGlobalCos && !seat && !distress && !departedTableau(this)
        ? cosGlobalLevitationLift(this.agent.id, this._motionNowMs(), this.motionScale > 0) : 0;
    const dy = seat
        ? this._seatedBodyY(seat, pose, anchor, drawY) + (this._patronWaitTier() >= PATRON_SLUMP_TIER ? PATRON_SLUMP_TEXELS : 0)
        : distress === DISTRESS_LIMITED
            ? this._groundSitBodyY(pose, anchor, drawY)
            : drawY - anchor.maxY + 2 + bobY + ackBobY - levitationPx;
    // AG-6 — the ground sitter's lowered fallback body is clipped at the
    // ground line; the sit strip keeps its legs, stretched forward, except
    // on the armoured sheets (VQ-11).
    const clipLine = seat
        ? drawY + seatLineOffset(seat)
        : distress === DISTRESS_LIMITED ? this._groundSitClipLine(pose, drawY) : null;
    // The Tavern table occludes only under its boards. A step sitter's
    // knees and boots hang over the limestone edge, clear of its front.
    const showLegs = (seat?.occluder === 'tavern' && (pose?.group === 'sit' || pose?.group === 'drink' || pose?.group === 'doze'))
        || (seat?.occluder === 'step' && (pose?.group === 'sit' || pose?.group === 'doze'));
    if (clipLine != null && !showLegs) {
        const rows = Math.max(1, clipLine - dy + 1);
        if (rows < bodyCell.sh) {
            bodyCell = { ...bodyCell, sh: rows };
            if (pose) pose = { ...pose, cell: bodyCell };
            this._poseCell.sh = rows;
        }
    }
    this._poseCell.dx = dx;
    this._poseCell.dy = dy;
    const headGroup = pose?.group || (seat || distress ? 'idle' : this.animState);
    const headFrame = pose?.frameIndex ?? renderFrame % (headGroup === 'idle' ? IDLE_FRAMES : WALK_FRAMES);
    // Resolve the current cell's hat before sizing the body box. Both backends
    // draw this very stamp, including on the first frame after a profile swap.
    const hat = this._layerProfile ? this._cellHead(bodyCell, pose, 1, !this.gpuWorldEnabled) : null;
    this._layoutNeonPrismMark(identity, dx, dy, bounds, cellSize, headGroup, this.direction, headFrame, spriteId, hat);
    this._layoutClaudeHaloMark(identity, spriteId, dx, dy, bounds, cellSize, headGroup, this.direction, headFrame);
    this._layoutProviderRegaliaMark(identity, spriteId, dx, dy, bounds, cellSize, headGroup, this.direction, headFrame);
    this._layoutCosRegaliaMarks(dx, dy, cellSize, spriteId, bounds, hat, headGroup, this.direction, headFrame);
    this._layoutCosUpdraftMark(drawX, drawY, levitationPx);
    const bodyTopY = dy + bounds.minY;
    const neonTopY = this._neonPrismMark ? this._neonPrismMark.baseY : bodyTopY;
    const haloTopY = this._claudeHaloMark ? this._claudeHaloMark.baseY : bodyTopY;
    const regaliaTopY = this._providerRegaliaMark ? this._providerRegaliaMark.baseY : bodyTopY;
    const contentTopY = Math.min(bodyTopY, neonTopY, haloTopY, regaliaTopY,
        this._cosWingsMark?.baseY ?? bodyTopY, this._cosCrownMark?.baseY ?? bodyTopY);
    this._setBodyBox(drawX, drawY, dx + bounds.minX, contentTopY, dx + bounds.maxX + 1, dy + bounds.maxY + 1);
    // Plan 2.3 — one contact shadow, plus a ring only when it means
    // something. Painted before the body so the body covers the back arc.
    this._layoutGroundMarks(this._stableContentWidth());
    if (!this.gpuWorldEnabled) drawGroundMarks(ctx, this._groundMarks);
    // W8.7 — a strip group whose held-weapon hand is authored (the run
    // rows) keeps the runtime weapon in that hand; any other strip pose
    // with a sheathed grip parks it (below).
    const poseGripFrame = pose ? this._poseGripFrame(spriteId, pose) : -1;
    const frameGeometry = this._frameGeometry || (this._frameGeometry = {});
    frameGeometry.cell = cell;
    frameGeometry.dx = dx;
    frameGeometry.dy = dy;
    frameGeometry.bounds = bounds;
    frameGeometry.cellSize = cellSize;
    frameGeometry.drawScale = 1;
    frameGeometry.poseGroup = poseGripFrame >= 0 ? pose.group : null;
    frameGeometry.poseFrame = poseGripFrame;
    frameGeometry.markCell = markCell;
    trackStrip(this, markPose?.strip);
    frameGeometry.markPose = markPose;
    // A procedural gesture has no strip timestamp. Sample once for both the
    // resident FX record and the later overlay, even across a strike boundary.
    frameGeometry.ritualNow = pose?.now ?? now;
    // Seated bodies omit hem and cuff marks where furniture can hide them.
    frameGeometry.seated = Boolean(seat) || distress === DISTRESS_LIMITED;
    frameGeometry.lod = false;
    frameGeometry.guild = guildWork(this, frameGeometry);
    this._layoutLanternMark(frameGeometry);
    this._layoutArtifactMark(frameGeometry);
    this._layoutRibbonMark(frameGeometry);
    this._layoutCairnMark(frameGeometry);
    const recordArgs = this._gpuRecordArgs || (this._gpuRecordArgs = {});
    recordArgs.cell = pose ? cell : bodyCell;
    recordArgs.dx = dx;
    recordArgs.dy = dy;
    recordArgs.drawScale = 1;
    recordArgs.profileKey = profileKey;
    recordArgs.spriteId = spriteId;
    recordArgs.alpha = archiveProgress > 0 ? Math.max(0, 1 - archiveProgress) : 1;
    recordArgs.contentTopY = contentTopY;
    recordArgs.identity = identity;
    recordArgs.frameGeometry = frameGeometry;
    // 2.2 — the resident renderer samples the same authored cell the
    // Canvas body blits, so both backends show one pose.
    recordArgs.pose = pose;
    recordArgs.hat = hat;
    recordArgs.lod = false;
    recordArgs.layer = null;
    this._setGpuFrameRecord(recordArgs);
    drawBodyLayers.call(this, ctx, zoom, identity, frameGeometry, pose, poseGripFrame, bodySource, bodyCell, dx, dy);
    drawBodyAnnotations.call(this, ctx, frameGeometry, contentTopY, archiveProgress);
}

function drawBodyLayers(ctx, zoom, identity, frameGeometry, pose, poseGripFrame, bodySource, bodyCell, dx, dy) {
    // Agent records are submitted independently of terrain coverage, even
    // beyond the island. Only the resident backend owns their body paint.
    const canvasBody = !this.gpuWorldEnabled;
    const departedBody = departedTableau(this) && !this.gpuWorldEnabled;
    if (departedBody) {
        ctx.save();
        ctx.filter = 'grayscale(0.9) saturate(0.25) brightness(0.72)';
        ctx.globalAlpha *= 0.72;
    }
    // An authored pose owns its own hands: a strip that declares a sheathed
    // grip parks the runtime weapon instead of painting it over the prop,
    // unless its group authors the weapon hand (`poseGripFrame`).
    const sheathed = Boolean(pose && poseGripFrame < 0 && pose.strip?.meta?.grip?.sheathe);
    const seatStones = this._seatStoneStamps();
    if (canvasBody) {
        // 7.1 — a stone seat's top face under the sitter, before the body.
        if (seatStones) ctx.drawImage(seatStones.back.canvas, this._placeX + seatStones.back.x, this._placeY + seatStones.back.y);
        if (this._cosUpdraftMark) drawEffortMark(ctx, this._cosUpdraftMark, this.canvasBodyNight);
        if (!sheathed) this._drawCodexEquipment(ctx, identity, frameGeometry, 'back');
        if (this._claudeHaloMark) {
            drawEffortMark(ctx, this._claudeHaloMark, this.canvasBodyNight);
        }
        if (this._providerRegaliaMark) {
            drawEffortMark(ctx, this._providerRegaliaMark, this.canvasBodyNight);
        }
        if (this._cosWingsMark) {
            drawEffortMark(ctx, this._cosWingsMark, this.canvasBodyNight);
        }
        // Plan 2.4 — the rim is baked into the sheet; Canvas lifts the
        // tagged half-alpha rim to match the GPU daytime opaque floor.
        const layer = this._layerFrame;
        const night = this.canvasBodyNight;
        if (layer?.canvas) ctx.drawImage(night ? nightBodyCell(layer.canvas, night) : layer.canvas, dx, dy);
        else if (night) ctx.drawImage(nightBodyCell(bodySource, night, bodyCell), dx, dy);
        else ctx.drawImage(bodySource, bodyCell.sx, bodyCell.sy, bodyCell.sw, bodyCell.sh, dx, dy, bodyCell.sw, bodyCell.sh);
    }
    if (canvasBody && this._layerFrame?.hat) {
        const hat = this._layerFrame.hat;
        if (this.canvasBodyNight) ctx.drawImage(nightBodyCell(hat.source, this.canvasBodyNight, hat), dx + hat.x, dy + hat.y);
        else ctx.drawImage(hat.source, hat.sx, hat.sy, hat.sw, hat.sh, dx + hat.x, dy + hat.y, hat.sw, hat.sh);
    }
    if (canvasBody && this._neonPrismMark) {
        drawEffortMark(ctx, this._neonPrismMark, this.canvasBodyNight);
    }
    if (canvasBody && this._cosCrownMark) {
        drawEffortMark(ctx, this._cosCrownMark, this.canvasBodyNight);
    }
    // Frozen/darkened body tint while rate-limited — static overlay, so it
    // reads identically under reduced motion. One owner per backend: this
    // Canvas blit, or the resident record `_frostTintRecord` lays over the
    // body from the same cell (VQ-9).
    const frozen = this.agent?.status === AgentStatus.RATE_LIMITED;
    const snowSettled = this._snowSettled(zoom);
    const weatherSource = this._layerProfile && (frozen || snowSettled)
        ? this._dressedCell(bodyCell, pose) : pose?.source;
    const weatherCell = this._layerProfile && weatherSource ? { ...bodyCell, sx: 0, sy: 0 } : bodyCell;
    const frost = frozen && !canvasBody ? (this._frostTintState ||= {}) : null;
    if (frost) {
        frost.cell = weatherCell;
        frost.dx = dx;
        frost.dy = dy;
        frost.source = weatherSource;
        frost.identity = identity;
        frost.frameGeometry = frameGeometry;
    }
    this._frostTint = frost;
    if (frozen && canvasBody) this._drawFrozenTint(ctx, weatherCell, dx, dy, weatherSource);
    // EF-6 — the snow course rides the cell it rests on: blitted here,
    // under the front gear, on Canvas; one resident record over the body
    // (`_snowCapRecord`) on the GPU path.
    let snow = null;
    if (snowSettled) {
        snow = this._snowCapState ||= {};
        snow.cell = weatherCell;
        snow.source = weatherSource;
        snow.dx = dx;
        snow.dy = dy;
        snow.identity = identity;
        snow.frameGeometry = frameGeometry;
        snow.frame = this._gpuFrameRecord;
        if (canvasBody) {
            const stamp = this._snowCapCell(weatherCell, weatherSource);
            if (stamp) ctx.drawImage(stamp, dx + stamp.__cvSnowX, dy + stamp.__cvSnowY);
        }
    }
    this._snowCap = snow;
    if (canvasBody && !sheathed) this._drawCodexEquipment(ctx, identity, frameGeometry, 'front');
    // One order on both backends (AgentLayerRecords LAYER_ORDER), all
    // after the body in its depth slot. Layer 5 rides the front gear: the
    // carried artifact, the workflow ribbon. Layer 6 stands beside the
    // feet: 7.1 the stone seat's front faces over the sitter's legs, 7.2
    // the petitioner's floor candle, NL-4 the set-down lantern, the
    // Tavern patron's tankard, and the lead's Report Cairn.
    if (canvasBody) {
        const guild = frameGeometry.guild;
        if (guild?.bench) ctx.drawImage(guild.bench.stamp, guild.bench.x, guild.bench.y);
        if (guild?.toolMark) ctx.drawImage(guild.toolMark.stamp, guild.toolMark.x, guild.toolMark.y);
        const artifact = this._artifactMark;
        if (artifact) ctx.drawImage(artifact.stamp, artifact.x, artifact.y);
        const ribbon = this._ribbonMark;
        if (ribbon) ctx.drawImage(ribbon.stamp, ribbon.x, ribbon.y);
        if (seatStones?.front) ctx.drawImage(seatStones.front.canvas, this._placeX + seatStones.front.x, this._placeY + seatStones.front.y);
        const candle = this._queueCandleMark();
        if (candle) ctx.drawImage(candle.stamp, candle.x, candle.y);
        const lantern = this._lanternMark;
        if (lantern) ctx.drawImage(lantern.stamp, lantern.x, lantern.y);
        const tankard = this._tankardMark();
        if (tankard) ctx.drawImage(tankard.stamp, tankard.x, tankard.y);
        const cairn = this._cairnMark;
        if (cairn) ctx.drawImage(cairn.stamp, cairn.x, cairn.y);
    }
    if (departedBody) ctx.restore();
}

function drawBodyAnnotations(ctx, frameGeometry, contentTopY, archiveProgress) {
    // These marks belong to the body frame and have exactly one owner
    // per backend: this Canvas pass, or the resident renderer's ungraded
    // overlay (AgentGpuOverlayRenderer.draw), which replays the identical
    // geometry from the frame record. Running both would strike every mark
    // twice on the GPU path — compounded alpha on any frame where the
    // Canvas layer shows through, and double the annotation work always.
    if (!departedTableau(this) && !this.gpuWorldEnabled) {
        this._drawPatinaAndWeatherBody(ctx, frameGeometry);
        this._drawSignatureMark(ctx, frameGeometry);
        this._drawReceiveBeat(ctx, frameGeometry);
        this._drawStanceOverlay(ctx, frameGeometry);
        this._drawActionPoseOverlay(ctx, frameGeometry);
        this._drawToolRitualOverlay(ctx, frameGeometry);
    }
    if (departedTableau(this) && !this.gpuWorldEnabled) {
        this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
    }

    // Plan 2.5 — selection frames the character, never veils it: the pixel
    // ring is on the ground (above) and a small chevron floats over the
    // head. The resident renderer draws the chevron on its ungraded overlay.
    if (this.selected && !this.gpuWorldEnabled) this._drawSelectionChevron(ctx, contentTopY);

    // Everything anchored over the head clears the chevron, so no label
    // ever crosses the body. On the resident backend the ungraded overlay
    // (AgentGpuOverlayRenderer.draw) is the one owner of the chat bubble,
    // emote, plan and retry glyphs and name plate; striking them here too
    // drew each twice per frame. Thoughts belong to neither: both backends
    // paint them in the thought layer (drawThought) above the world.
    if (!this.gpuWorldEnabled) {
        const occluded = Boolean(this._occludedByWorld || this._behindBuilding);
        if (!occluded || this.selected) {
            const labelTopY = this._labelTopY(contentTopY);
            const toolGlyphDrawn = !departedTableau(this) && Boolean(this._drawToolGlyphBadge(ctx, labelTopY));
            if (this.chatting && !departedTableau(this)) {
                this._drawChatEffect(ctx, labelTopY);
            }
            if (!departedTableau(this) && !toolGlyphDrawn) this._drawStatusEmote(ctx, labelTopY);
            // Plan-mode and retry glyphs sit above the silhouette. The tool
            // glyph or status emote (kind != null) wins the slot; otherwise
            // plan-mode glyph renders slightly higher. Retry glyph renders to
            // the right.
            if (!departedTableau(this)) {
                if (!toolGlyphDrawn) this._drawPlanModeGlyph(ctx, labelTopY);
                this._drawRetryGlyph(ctx, labelTopY);
            }
        }
        if (!this._onOpenFloor && !this.selected && !occluded) this._drawNameTag(ctx);
    }

    // Sparkle flash during the first 200 ms of the archive fade.
    // Reduced-motion skips entirely; otherwise we draw a brief radial puff
    // around the sprite head using the status color (no ParticleSystem
    // access from inside draw — keep it procedural and self-contained).
    if (archiveProgress > 0 && this.motionScale > 0) {
        this._drawArchiveSparkle(ctx, contentTopY, archiveProgress);
    }
}

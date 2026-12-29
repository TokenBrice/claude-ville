import { eventBus } from '../../domain/events/DomainEvent.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { isMobileProfile } from '../shared/ProfileMode.js';
import { attentionCandidateBounds, compareWaitAge, fitAttentionFrame } from './AttentionFraming.js';
import {
    ATTENTION_HOLD_PADDING_PX,
    FOCUS_NEIGHBOR_RADIUS,
    SPARSE_AGENT_LIMIT,
    USER_IDLE_MS,
    ambientGlideOptions,
    ambientSubjectBox,
    arrivalDestination,
    attentionHoldBox,
    attentionRouteFit,
    boxCenter,
    cohortSubject,
    collectLiveAgents,
    createAmbientState,
    finiteNumber,
    frameShowsVillage,
    nowMs,
    scoreAgentCandidates,
    selectFocus,
    spriteInAttentionTransit,
    updateAmbientTour,
    validBox,
    valuesOfAgentSprites,
    villageFocus,
} from './CameraTourPlanner.js';
import { PromenadeRail } from './PromenadeRail.js';

export {
    PROMENADE_PLAZA_REST,
    PROMENADE_STATIONS,
    promenadeTargetPose,
    stripZoomForDpr,
} from './PromenadeRail.js';
export {
    frameShowsVillage,
    scoreAgentCandidates,
    shareInInnerFrame,
} from './CameraTourPlanner.js';

const SCORE_INTERVAL_MS = 3000;
const ORDINARY_IDLE_MS = 30000;
const SELECTED_AGENT_GRACE_MS = 45000;
const MANUAL_EVENT_GRACE_MS = 30000;
// W5.2 (PI-P6) — calm Auto: an ordinary move waits 45 s after the last move
// (cue or ordinary). Cues keep their own cooldowns below.
const ORDINARY_MOVE_COOLDOWN_MS = 45000;
const GLOBAL_EVENT_COOLDOWN_MS = 15000;

const ORDINARY_MAX_DISTANCE = 720;
// W5.2 — the comfort dead zone: the share of the frame a subject's centre may
// stray from the anchor before a move is worth it. Ordinary Auto widens to
// 0.26; the Ambient schedule keeps 0.18 and cues 0.22.
const ORDINARY_DEADZONE_SHARE = 0.26;
const AMBIENT_DEADZONE_SHARE = 0.18;
const EVENT_DEADZONE_SHARE = 0.22;

// 4.3 — `A` holds the attention set after its glide lands: a soft follow of
// the included bodies (and where the moving ones are headed) for up to 12 s,
// ending once every one of them has stood still for 1.5 s.
const ATTENTION_HOLD_MAX_MS = 12000;
const ATTENTION_HOLD_SETTLE_MS = 1500;
// Fast enough to keep ahead of a working walk at z3 (≈ 270 screen px/s).
const ATTENTION_HOLD_MAX_SPEED_PX_PER_MS = 0.6;
const ATTENTION_HOLD_STIFFNESS_MS = 600;

const ORDINARY_PADDING_PX = 80;
const EVENT_PADDING_PX = Object.freeze({
    release: 140,
    arrival: 120,
    default: 140,
});

const EVENT_KIND_COOLDOWN_MS = Object.freeze({
    release: 45000,
    arrival: 60000,
    default: 45000,
});

export class CameraDirector {
    constructor(camera, { motionScale = 1, stripProfile = false } = {}) {
        this.camera = camera;
        this.motionScale = motionScale === 0 ? 0 : 1;
        this._autoMode = true;
        this.stripProfile = Boolean(stripProfile);
        this.camera?.setAutoMode?.(true);

        this._focus = null;
        this._lastScoreAt = -Infinity;
        this._lastMoveAt = -Infinity;
        this._lastEventMoveAt = -Infinity;
        this._lastEventKindAt = new Map();
        this._latestSnapshot = null;
        // 5.1 — Ambient scheduler state. Non-null only while the explicit
        // control holds the frame; a revoked claim clears it and nothing
        // re-arms it on a timer (except the /strip/ Promenade Rail's 45 s
        // user-idle pause, owned by `_promenadeRail`).
        this._ambient = null;
        this._promenadeRail = new PromenadeRail();

        this._onCue = (cue) => this._handleCue(cue);
        this._unsubscribers = [
            eventBus.on('village:camera-cue', this._onCue),
        ];
    }

    setMotionScale(scale) {
        this.motionScale = scale === 0 ? 0 : 1;
    }

    get autoMode() {
        return this._autoMode;
    }

    set autoMode(on) {
        const next = Boolean(on);
        this._autoMode = next;
        this.camera?.setAutoMode?.(next);
        if (!next) this._focus = null;
    }

    setAutoMode(on) {
        this.autoMode = on;
    }

    isStripProfile() {
        return this.stripProfile;
    }

    getPromenadeState() {
        if (!this.stripProfile) return null;
        return this._promenadeRail.getState({
            active: this.isAmbient(),
            ambientState: this._ambient,
            camera: this.camera,
        });
    }

    // C6 — enter/leave Ambient. Entry is only ever an explicit operator act:
    // this method has exactly one caller, the World's Ambient control.
    setAmbient(on) {
        const camera = this.camera;
        if (!camera?.claimOwner) return false;
        if (!on) {
            this._ambient = null;
            this._promenadeRail.clearPause();
            camera.releaseOwner('ambient');
            return false;
        }
        const claim = camera.claimOwner('ambient');
        if (!claim) return false;
        camera.stopFollow();
        this._focus = null;
        this.attentionFrame = null;
        this._promenadeRail.clearPause();
        this._ambient = createAmbientState(
            claim.epoch,
            this.stripProfile ? this._promenadeRail.createState(camera) : null,
        );
        return true;
    }

    isAmbient() {
        return this.camera?.owner === 'ambient' && Boolean(this._ambient);
    }

    // The factual caption the frame renderer draws while Ambient owns the shot.
    getAmbientCaption() {
        if (!this.isAmbient()) return null;
        return this._ambient.caption || null;
    }

    // The canvas already excludes the sidebar. Solve on its current CSS
    // dimensions, including a relayout that changed the available shot rungs.
    frameVillage(agentSprites, gateTransits, { opening, island, pendingBox }) {
        const camera = this.camera;
        if (!camera || this.stripProfile || isMobileProfile()) return false;
        if (camera.owner !== 'auto' || camera.followTarget || camera.dragging || camera._momentum) return true;
        if (!opening && (!this.autoMode || camera._villageTour)) return true;

        const sprites = valuesOfAgentSprites(agentSprites).filter(sprite =>
            sprite && !sprite._archiveAnim && !sprite.agent?.isDeparted && gateTransits?.get(sprite.agent?.id)?.type !== 'departure');
        const bodies = collectLiveAgents(sprites).filter(agent => !gateTransits?.has(agent.id));
        // A cold start can have the entire roster still entering. Use the
        // oldest request's actual destination, never the gate coordinates.
        const arriving = bodies.length ? null : sprites.map(sprite => sprite.agent)
            .filter(agent => isAttentionStatus(agent?.status)).sort(compareWaitAge)[0];
        const focus = villageFocus(bodies, null, nowMs());
        const rest = sprites.length ? camera.autoRestTier() : camera.shotTier('wide');
        const maxZoom = opening || camera.isDirectorGliding() ? rest : Math.min(rest, camera.currentZoomTier());
        let targetBox;
        if (focus) targetBox = this._ordinaryFocusBox(focus.agentId, bodies, maxZoom);
        else if (arriving) targetBox = attentionCandidateBounds(arrivalDestination(arriving));
        else targetBox = sprites.length ? pendingBox() : camera.villageOverviewBox();
        if (!targetBox) return false;
        const framing = {
            owner: 'system', keepLandmarks: true, bodies,
            minZoom: camera.shotTier('wide'), maxZoom, paddingPx: ORDINARY_PADDING_PX,
            composition: { district: Boolean(focus || arriving), y: focus || arriving ? 0.54 : 0.5 },
        };
        if (opening) return camera.establishingShot(island, { targetBox, framing });
        return camera.glideToWorld(targetBox, framing);
    }

    frameAttention(agentSprites) {
        const camera = this.camera;
        if (!camera) return null;
        const candidates = collectLiveAgents(agentSprites, { includePending: true, attentionOnly: true });
        if (!candidates.length) {
            this.attentionFrame = null;
            return null;
        }
        // Chrome panels are flex siblings: the canvas is already the usable viewport.
        const pixelScale = camera.tierZoom?.(1) || 1;
        const viewport = {
            width: camera._viewportWidth() / pixelScale,
            height: camera._viewportHeight() / pixelScale,
        };
        const rawTiers = this._attentionTiers();
        const desktop = !this.stripProfile && !isMobileProfile();
        const fitsRoute = desktop ? attentionRouteFit(camera, Math.min(...rawTiers)) : null;
        // 4.3 — a walking or arrival-pending body is framed with where it is
        // headed, using the hold's exact 32 CSS px padding and capping transit
        // shots at medium so landing never recoils 1 → 3 → 1.
        const sprites = new Map(valuesOfAgentSprites(agentSprites).map(sprite => [String(sprite?.agent?.id || ''), sprite]));
        let hasTransit = false;
        const framed = candidates.map((candidate) => {
            const sprite = sprites.get(candidate.id);
            if (!sprite) return candidate;
            if (spriteInAttentionTransit(sprite)) hasTransit = true;
            return { ...candidate, bounds: attentionHoldBox([sprite], fitsRoute) };
        });
        const mediumTier = camera.shotTier?.('medium');
        const capped = hasTransit && Number.isFinite(mediumTier)
            ? rawTiers.filter(tier => tier <= mediumTier + 1e-6)
            : rawTiers;
        const tiers = capped.length ? capped : rawTiers;
        const frame = fitAttentionFrame(framed, viewport, {
            padding: ATTENTION_HOLD_PADDING_PX / pixelScale,
            zooms: tiers,
            allowShift: desktop,
        });
        camera.noteUserInput();
        camera.glideToWorld({
            minX: frame.center.x, maxX: frame.center.x,
            minY: frame.center.y, maxY: frame.center.y,
        }, { maxZoom: frame.zoom, paddingPx: 0, owner: 'user', userAdjustedOnComplete: true });
        this.attentionFrame = {
            ...frame,
            tiers,
            focusedAgentId: frame.included[0] || frame.excluded[0],
            inputAt: camera._lastUserInputAt,
            // 4.3 — the hold starts when the glide lands (_updateAttentionHold).
            hold: { startedAt: null, stillSince: null, done: false },
        };
        return this.attentionFrame;
    }

    // 4.1 — `A` tries the close, medium and wide scales, then tier 1 (the
    // whole island on the ultrawide, where the wide is z2) before it would
    // leave an action-needed agent out of the shot.
    _attentionTiers() {
        const camera = this.camera;
        const scales = ['close', 'medium', 'wide'].map(name => camera?.shotTier?.(name)).filter(Number.isFinite);
        if (!scales.length) return [3, 2, 1];
        return [...new Set([...scales, 1])].sort((a, b) => b - a);
    }

    // 4.3 — hold the attention set after its glide lands. Each update, until
    // genuine input, soft-follow the included bodies (each moving body's box
    // extended to where it is headed) on the operator's own frame: owner
    // 'user', pans preferred, never zooming in. The hold ends once every
    // included body has stood still 1.5 s, after 12 s, or the moment anything
    // else takes the frame (input clears the frame in update(); a follow, `F`
    // or Ambient change the owner). A body the frame can no longer
    // hold moves to `excluded`, never silently. Reduced motion never follows:
    // it re-cuts once, when the set settles.
    _updateAttentionHold(now, dt, agentSprites) {
        const frame = this.attentionFrame;
        const hold = frame?.hold;
        const camera = this.camera;
        if (!hold || hold.done || !camera) return;
        if (camera.owner !== 'user' || camera._cameraOwner !== 'user' || camera.followTarget) {
            hold.done = true;
            return;
        }
        // The attention glide is still landing.
        if (camera.isDirectorGliding?.()) return;
        hold.startedAt ??= now;
        const sprites = this._attentionHoldSprites(agentSprites);
        if (!sprites.length) {
            hold.done = true;
            return;
        }
        if (sprites.some(sprite => sprite.moving || sprite.isArrivalPending?.())) hold.stillSince = null;
        else hold.stillSince ??= now;
        const settled = hold.stillSince != null && now - hold.stillSince >= ATTENTION_HOLD_SETTLE_MS;
        const expired = now - hold.startedAt >= ATTENTION_HOLD_MAX_MS;
        if (this.motionScale <= 0 || camera._reducedMotion) {
            if (settled || expired) {
                this._followAttentionSet(sprites, dt);
                hold.done = true;
            }
            return;
        }
        if (expired) {
            hold.done = true;
            return;
        }
        const moved = this._followAttentionSet(sprites, dt);
        if (settled && !moved) hold.done = true;
    }

    // The included sprites still in the village, oldest decision first.
    _attentionHoldSprites(agentSprites) {
        const byId = new Map();
        for (const sprite of valuesOfAgentSprites(agentSprites)) {
            const id = String(sprite?.agent?.id || '');
            if (id) byId.set(id, sprite);
        }
        const sprites = [];
        for (const id of this.attentionFrame.included) {
            const sprite = byId.get(id);
            if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || !isAttentionStatus(sprite.agent?.status)) continue;
            if (finiteNumber(sprite.x) == null || finiteNumber(sprite.y) == null) continue;
            sprites.push(sprite);
        }
        return sprites;
    }

    _followAttentionSet(sprites, dt) {
        const camera = this.camera;
        const frame = this.attentionFrame;
        const minTier = Math.min(...frame.tiers);
        const fitZoom = camera.tierZoom?.(minTier) || 1;
        const width = camera._viewportWidth();
        const height = camera._viewportHeight();
        const fits = box => (box.maxX - box.minX) * fitZoom + ATTENTION_HOLD_PADDING_PX * 2 <= width
            && (box.maxY - box.minY) * fitZoom + ATTENTION_HOLD_PADDING_PX * 2 <= height;
        const members = [...sprites];
        const fitsRoute = !this.stripProfile && !isMobileProfile() ? attentionRouteFit(camera, minTier) : null;
        let box = attentionHoldBox(members, fitsRoute);
        // Overflow: the newest decisions leave the held set first, into the
        // excluded count the overlay states.
        while (members.length > 1 && !fits(box)) {
            const id = String(members.pop().agent?.id || '');
            frame.included = frame.included.filter(included => included !== id);
            frame.excluded = [...frame.excluded, id];
            box = attentionHoldBox(members, fitsRoute);
        }
        // Keep the chosen third at rest. A perfectly framed stationary group
        // should not immediately drift back to centre after the glide lands.
        if (fitsRoute && !camera._snapZoom) {
            if (!fits(box)) box = attentionCandidateBounds(members[0]);
            const top = camera.worldToScreen(box.minX, box.minY);
            const bottom = camera.worldToScreen(box.maxX, box.maxY);
            const pad = ATTENTION_HOLD_PADDING_PX - 1; // tolerate backing-pixel rounding
            if (top.x >= pad && top.y >= pad && bottom.x <= width - pad && bottom.y <= height - pad) return false;
        }
        return camera.softFollowWorldBox(box, {
            dt,
            paddingPx: ATTENTION_HOLD_PADDING_PX,
            maxZoom: frame.zoom,
            minZoom: minTier,
            owner: 'user',
            preferPan: true,
            allowZoomIn: false,
            maxSpeedPxPerMs: ATTENTION_HOLD_MAX_SPEED_PX_PER_MS,
            stiffnessMs: ATTENTION_HOLD_STIFFNESS_MS,
        });
    }

    dispose() {
        for (const unsubscribe of this._unsubscribers.splice(0)) {
            unsubscribe?.();
        }
        if (this._ambient) {
            this.camera?.releaseOwner?.('ambient');
            this._ambient = null;
        }
        this._promenadeRail.clearPause();
        this._focus = null;
        this.attentionFrame = null;
        this._latestSnapshot = null;
        this._lastEventKindAt.clear();
    }

    update(frame = {}) {
        const { now = nowMs(), dt = 16, agentSprites = null, snapshot = null } = frame;
        this._latestSnapshot = snapshot || null;
        if (this.attentionFrame && this.attentionFrame.inputAt !== this.camera?._lastUserInputAt) {
            this.attentionFrame = null;
        }
        if (this.attentionFrame) {
            this._updateAttentionHold(now, dt, agentSprites);
            if (!this.attentionFrame.hold || this.attentionFrame.hold.done) this.attentionFrame = null;
        }
        // C6 — Ambient owns the frame exclusively while its claim stands; the
        // timed Auto policy below never runs against it. A revoked claim (any
        // genuine input) drops the schedule and hands Auto back untouched; in
        // the /strip/ profile, the Promenade Rail pauses for USER_IDLE_MS (45 s)
        // before resuming.
        if (this._ambient && this.camera?.owner !== 'ambient') {
            if (this.stripProfile) {
                const prevProm = this._ambient.promenade || null;
                this._ambient = null;
                this._promenadeRail.pause(now, this.camera, prevProm?.stationIndex ?? -1);
                return;
            }
            this._ambient = null;
        }
        if (this.stripProfile) {
            if (this._ambient) {
                this._promenadeRail.update(now, frame, this._ambient, {
                    camera: this.camera,
                    motionScale: this.motionScale,
                });
            } else if (this._promenadeRail.paused) {
                this._promenadeRail.updatePause(now, { ...frame, motionScale: this.motionScale }, {
                    camera: this.camera,
                    resumeAmbient: () => (this.setAmbient(true) ? this._ambient : null),
                });
            }
            return;
        }
        if (this._ambient) {
            updateAmbientTour(this, this._ambient, now, agentSprites, snapshot);
            return;
        }
        if (!this.autoMode || this.motionScale <= 0 || !this.camera) return;
        if (now - this._lastScoreAt < SCORE_INTERVAL_MS) return;
        if (!this._canCameraMove(now, { snapshot, ordinary: true })) return;

        this._lastScoreAt = now;
        const desktop = !isMobileProfile();
        const agents = collectLiveAgents(agentSprites).filter(agent => !desktop || !frame.gateTransits?.has(agent.id));
        if (!agents.length) {
            this._focus = null;
            return;
        }
        // W5.2 — a frame that already shows the village is left alone.
        if (this._frameShowsVillage(agents)) return;

        const nextFocus = desktop ? villageFocus(agents, this._focus, now)
            : selectFocus(this._focus, scoreAgentCandidates(agents), now);
        if (!nextFocus) return;
        this._focus = nextFocus;

        const box = this._ordinaryFocusBox(nextFocus.agentId, agents);
        if (!validBox(box) || this._isFrameComfortable(box, { ordinary: true })) return;
        if (now - this._lastMoveAt < ORDINARY_MOVE_COOLDOWN_MS) return;

        const distance = this._distanceFromCurrentCenter(boxCenter(box));
        if (distance > ORDINARY_MAX_DISTANCE) return;

        const options = this._ordinaryGlideOptions(agents);
        const pose = this._wouldMoveEnough(box, options);
        if (!pose) return;
        if (!this._canCameraMove(now, { snapshot, ordinary: true })) return;

        if (this.camera.glideToWorld(box, options, pose)) {
            this._lastMoveAt = now;
            this._lastScoreAt = now;
        }
    }

    _ambientGlideOptions(owner, options) {
        return ambientGlideOptions(this.camera, owner, options);
    }

    _cohortSubject(cohort, agentSprites) {
        return cohortSubject(cohort, agentSprites);
    }

    _handleCue(cue) {
        // Honor motionScale like update() does: without this guard event cues
        // slipped through under reduced motion and hard-cut the camera
        // (glideToWorld cuts directly when the camera has reduced motion on).
        // The static fallback for an event reframe is no move at all.
        if (this.stripProfile || !this.autoMode || this.motionScale <= 0 || !this.camera || !cue || !validBox(cue.box)) return;
        const now = nowMs();
        const kind = String(cue.kind || 'default');
        // Attention cohorts inform edge cues; only the explicit A command frames them.
        if (kind === 'incident') return;
        // C6 — Ambient composes its own chapters from the Director snapshot;
        // the timed cue policy must not glide underneath it.
        if (this.camera.owner === 'ambient') return;
        if (!this._canCameraMove(now, { snapshot: this._latestSnapshot, event: true })) return;
        if (now - this._lastEventMoveAt < GLOBAL_EVENT_COOLDOWN_MS) return;

        const kindCooldown = EVENT_KIND_COOLDOWN_MS[kind] || EVENT_KIND_COOLDOWN_MS.default;
        if (now - (this._lastEventKindAt.get(kind) ?? -Infinity) < kindCooldown) return;
        if (this._isFrameComfortable(cue.box, { event: true })) return;

        const options = this._eventGlideOptions(kind, cue.letterbox === true);
        const pose = this._wouldMoveEnough(cue.box, options);
        if (!pose) return;
        if (!this._canCameraMove(now, { snapshot: this._latestSnapshot, event: true })) return;

        if (this.camera.glideToWorld(cue.box, options, pose)) {
            this._focus = null;
            this._lastMoveAt = now;
            this._lastScoreAt = now;
            this._lastEventMoveAt = now;
            this._lastEventKindAt.set(kind, now);
        }
    }

    _canCameraMove(now, { snapshot = null, ordinary = false, event = false } = {}) {
        const camera = this.camera;
        if (!camera) return false;
        if (this.attentionFrame?.hold && !this.attentionFrame.hold.done && this.attentionFrame.inputAt === camera._lastUserInputAt) return false;
        if (
            camera.followTarget
            || camera.dragging
            || camera._momentum
            || camera._zoomAnimation
            || camera._snapZoom
            || camera.isDirectorGliding?.()
        ) return false;

        const idleFor = camera.getUserIdleMs ? camera.getUserIdleMs(now) : Infinity;
        if (snapshot?.selectedAgentId && idleFor < SELECTED_AGENT_GRACE_MS) return false;

        if (event) {
            return camera._cameraOwner !== 'user' || idleFor >= MANUAL_EVENT_GRACE_MS;
        }

        if (ordinary) {
            const requiredIdle = camera._cameraOwner === 'user' ? USER_IDLE_MS : ORDINARY_IDLE_MS;
            return idleFor >= requiredIdle;
        }

        return true;
    }

    // Build a medium-friendly subject box around the densest active focus so
    // ordinary Auto holds zoom 2 at 1080p/1440×900 instead of pulling out to
    // zoom 1 while off-frame districts remain covered by edge tallies.
    _ordinaryFocusBox(focusAgentId, agents, tier = this._currentMaxZoom()) {
        const seed = agents.find(agent => agent.id === focusAgentId);
        if (!seed) return null;
        const camera = this.camera;
        const w = camera?._viewportWidth?.() || camera?.canvas?.clientWidth || 0;
        const h = camera?._viewportHeight?.() || camera?.canvas?.clientHeight || 0;
        const zoom = camera?.tierZoom?.(tier) || camera?.zoom || 1;
        const mobile = isMobileProfile();
        // Protect the land-weighting margin in wide windows too. The camera
        // spends any remaining vertical slack on headroom.
        const span = size => Math.max(120, (size - 2 * Math.max(ORDINARY_PADDING_PX, mobile ? 0 : size * 0.12)) / zoom);
        const maxW = w > 0 ? span(w) : Infinity;
        const maxH = h > 0 ? span(h) : Infinity;
        const sparse = agents.length <= SPARSE_AGENT_LIMIT;
        if (mobile && sparse) {
            const all = ambientSubjectBox(agents);
            if (all && all.maxX - all.minX <= maxW && all.maxY - all.minY <= maxH) return all;
        }

        // Grow the actual body envelopes. Give the oldest decisions their
        // plate space before adding neighbours by distance from the seed.
        const urgent = agent => !mobile && isAttentionStatus(agent.status);
        const bounds = agent => urgent(agent) ? attentionCandidateBounds(agent) : ambientSubjectBox([agent]);
        const distance = agent => Math.hypot(agent.x - seed.x, agent.y - seed.y);
        const box = bounds(seed);
        const neighbors = agents.filter(agent => agent !== seed && (
            urgent(agent) || (!mobile && sparse) || distance(agent) <= FOCUS_NEIGHBOR_RADIUS
        )).sort((a, b) => {
            if (urgent(a) !== urgent(b)) return urgent(a) ? -1 : 1;
            return urgent(a) ? compareWaitAge(a, b) : distance(a) - distance(b) || a.id.localeCompare(b.id);
        });
        for (const neighbor of neighbors) {
            const next = bounds(neighbor);
            const minX = Math.min(box.minX, next.minX);
            const maxX = Math.max(box.maxX, next.maxX);
            const minY = Math.min(box.minY, next.minY);
            const maxY = Math.max(box.maxY, next.maxY);
            if (maxX - minX <= maxW && maxY - minY <= maxH) Object.assign(box, { minX, maxX, minY, maxY });
        }
        return box;
    }

    // 8.1 — glide durations come from CameraCurves (screen distance and zoom
    // ratio), so the options carry only framing.
    _ordinaryGlideOptions(bodies = null) {
        return {
            maxZoom: this._currentMaxZoom(),
            minZoom: Math.min(1, this.camera?.shotTier?.('wide') ?? 1),
            paddingPx: ORDINARY_PADDING_PX,
            owner: 'idle-auto',
            composition: { x: 0.5, y: 0.55, district: !isMobileProfile() },
            preferPan: true,
            allowZoomIn: false,
            zoomHysteresis: 1.35,
            // MB-1 (D8) — the policy above is unchanged; the frame it lands
            // on keeps landmark crowns whole (the Belfry's glasses included),
            // never at the expense of a villager it already shows whole.
            keepLandmarks: true,
            bodies,
        };
    }

    // 5.7 — release and incident cues carry their own letterbox; a cue never
    // grades the world (V3).
    _eventGlideOptions(kind, letterbox = false) {
        return {
            maxZoom: this._currentMaxZoom(),
            minZoom: Math.min(1, this.camera?.shotTier?.('wide') ?? 1),
            paddingPx: EVENT_PADDING_PX[kind] || EVENT_PADDING_PX.default,
            letterbox,
            owner: `cue:${kind}`,
            composition: { x: 0.5, y: kind === 'release' ? 0.56 : 0.53 },
            preferPan: true,
            allowZoomIn: false,
            zoomHysteresis: 1.35,
        };
    }

    // 4.1/M8 (relaxed 2026-11-23, operator decision) — the automatic cap: the
    // current resting tier, never closer than the medium shot scale (z2 at
    // 1920 × 1080 and 1440 × 900 DPR 1). With `allowZoomIn: false`, AUTO keeps
    // a settled or user-chosen medium view instead of pulling back to wide, and
    // never zooms in uninvited beyond medium.
    _currentMaxZoom() {
        const medium = this.camera?.autoRestTier?.() ?? this.camera?.shotTier?.('medium') ?? 2;
        const tier = this.camera?.currentZoomTier?.();
        return Number.isFinite(tier) ? Math.min(medium, tier) : medium;
    }

    _distanceFromCurrentCenter(point) {
        const current = this.camera?.currentCenterWorld?.();
        if (!current || !Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return 0;
        return Math.hypot(point.x - current.x, point.y - current.y);
    }

    // Pass a qualifying pose straight to glideToWorld in this same update.
    _wouldMoveEnough(box, options) {
        const camera = this.camera;
        const pose = camera?._poseForWorldBox?.(box, options);
        if (!pose) return null;
        const zoom = Math.max(0.1, Number(camera.zoom) || 1);
        const screenDistance = Math.hypot(pose.x - camera.x, pose.y - camera.y) * zoom;
        const zoomDistance = Math.abs((pose.zoom || zoom) - zoom);
        return screenDistance >= 120 || zoomDistance >= 0.05 ? pose : null;
    }

    // `ordinary` widens the centring dead zone for ordinary Auto (W5.2); the
    // Ambient schedule keeps 0.18 and cues 0.22.
    _isFrameComfortable(box, { event = false, ordinary = false } = {}) {
        const camera = this.camera;
        const w = camera?._viewportWidth?.() || camera?.canvas?.clientWidth || 0;
        const h = camera?._viewportHeight?.() || camera?.canvas?.clientHeight || 0;
        if (!camera?.worldToScreen || !w || !h || !validBox(box)) return false;

        const corners = [
            camera.worldToScreen(box.minX, box.minY),
            camera.worldToScreen(box.maxX, box.minY),
            camera.worldToScreen(box.maxX, box.maxY),
            camera.worldToScreen(box.minX, box.maxY),
        ];
        const xs = corners.map(point => point.x);
        const ys = corners.map(point => point.y);
        const margin = event
            ? Math.max(80, Math.min(160, Math.min(w, h) * 0.10))
            : Math.max(110, Math.min(190, Math.min(w, h) * 0.13));
        const visible = Math.min(...xs) >= margin
            && Math.max(...xs) <= w - margin
            && Math.min(...ys) >= margin
            && Math.max(...ys) <= h - margin;

        const center = boxCenter(box);
        const screenCenter = camera.worldToScreen(center.x, center.y);
        const anchorX = 0.5;
        const anchorY = event ? 0.53 : 0.55;
        const deadzoneShare = event ? EVENT_DEADZONE_SHARE : ordinary ? ORDINARY_DEADZONE_SHARE : AMBIENT_DEADZONE_SHARE;
        const deadzoneX = w * deadzoneShare;
        const deadzoneY = h * deadzoneShare;
        const centered = Math.abs(screenCenter.x - w * anchorX) <= deadzoneX
            && Math.abs(screenCenter.y - h * anchorY) <= deadzoneY;

        return visible && centered;
    }

    // W5.2 — does the frame already show ≥ 80 % of the live bodies in its
    // inner 80 %?
    _frameShowsVillage(agents) {
        const camera = this.camera;
        const w = camera?._viewportWidth?.() || camera?.canvas?.clientWidth || 0;
        const h = camera?._viewportHeight?.() || camera?.canvas?.clientHeight || 0;
        if (!camera?.worldToScreen || !w || !h) return false;
        const point = {};
        const project = camera.worldToScreenInto
            ? (x, y) => camera.worldToScreenInto(x, y, point)
            : (x, y) => camera.worldToScreen(x, y);
        return frameShowsVillage(agents, project, w, h);
    }
}

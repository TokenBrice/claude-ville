import { patinaFor } from '../../application/AgentBiographyService.js';
import { agentPathAlias, extractRecipientName } from '../../domain/services/RecipientResolver.js';
import { bucketForAgent, SIGNAL_BUCKETS } from '../../domain/services/SignalLedger.js';
import { isAgentMessageTool } from '../../domain/services/ToolIdentity.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { MUTUAL_CHAT_MAX_MS, ONE_SIDED_CHAT_GRACE_MS } from './AgentSprite.js';
import { createTrackedRosterMap } from './CrowdStepper.js';
import { worldToTile } from './Projection.js';
import { notifySquadWatchers } from './SquadNotice.js';
import { supportHeight } from './SurfaceProjection.js';
import { WorldAgentSprite } from './WorldAgentSprite.js';
import { isSelectableSprite } from './WorldInput.js';

export const NICKNAME_CACHE_LIMIT = 256;

// Archive fade: keep the sprite in the draw loop for this many ms after
// `agent:removed` so the sibling AgentSprite fade/sparkle animation can play.
const ARCHIVE_FADE_DURATION_MS = 800;
// VB-4 — a loop gap past this settles the world at once (_settleAfterFrameGap),
// and a departure or a gate arrival older than this is over: no walk, no fade.
const LONG_FRAME_GAP_MS = 10_000;
const STALE_TRANSIT_MS = 30_000;
const ALLY_NOD_RADIUS = 38;
const MAX_AFFINITY_PROXIMITY_PAIRS = 6;

export function isAgentDeparted(agent) {
    return agent?.isDeparted === true
        || (agent?.departedAt != null && Number.isFinite(Number(agent.departedAt)));
}

// Older services expose the live pair map. Index it once per nod pass instead
// of asking for a ranked collaborator list for each nearby villager.
function allyLookup(affinity, now) {
    if (typeof affinity?.isAllies === 'function') return (a, b) => affinity.isAllies(a, b, now);
    const pairs = affinity?.getSnapshot?.();
    const allies = new Map();
    if (typeof pairs?.values === 'function') {
        for (const pair of pairs.values()) {
            if (pair?.tier?.(now) !== 'allies') continue;
            if (pair.meetings === 0 && pair.chats === 0 && pair.sharedCommits === 0) continue;
            const { identityA: a, identityB: b } = pair;
            if (!allies.has(a)) allies.set(a, new Set());
            if (!allies.has(b)) allies.set(b, new Set());
            allies.get(a).add(b);
            allies.get(b).add(a);
        }
        return (a, b) => allies.get(a)?.has(b);
    }
    if (typeof affinity?.collaboratorsFor !== 'function') return null;
    return (a, b) => {
        let set = allies.get(a);
        if (!set) {
            set = new Set();
            for (const other of affinity.collaboratorsFor(a, now) || []) {
                if (other?.tier === 'allies') set.add(other.identityKey);
            }
            allies.set(a, set);
        }
        return set.has(b);
    };
}

function rebuildBenchPatina(renderer) {
    const claims = renderer._benchClaimsByIdentity ||= new Map();
    const bySeat = renderer._benchPatinaBySeat ||= new Map();
    const bestBySeat = new Map();
    for (const [identityKey, bench] of claims) {
        const seatId = bench?.seatId;
        if (!seatId) continue;
        const tier = bench.rune ? 2 : bench.hollow ? 1 : 0;
        const sits = Number(bench.sits) || 0;
        const prev = bestBySeat.get(seatId);
        if (
            !prev
            || tier > prev.tier
            || (tier === prev.tier && sits > prev.sits)
            || (tier === prev.tier && sits === prev.sits && identityKey < prev.identityKey)
        ) {
            bestBySeat.set(seatId, { identityKey, bench, tier, sits });
        }
    }
    const seats = new Set([
        ...bySeat.keys(),
        ...bestBySeat.keys(),
    ]);
    let anyChanged = false;
    for (const seatId of seats) {
        const prev = bySeat.get(seatId) || null;
        const next = bestBySeat.get(seatId)?.bench || null;
        if (next) bySeat.set(seatId, next);
        else bySeat.delete(seatId);
        const changed = Boolean(prev?.hollow) !== Boolean(next?.hollow)
            || Boolean(prev?.rune) !== Boolean(next?.rune)
            || ((Boolean(prev?.rune) || Boolean(next?.rune))
                && (prev?.repoColorIndex ?? 0) !== (next?.repoColorIndex ?? 0));
        if (changed) {
            anyChanged = true;
            renderer._restSeatBackProps?.get(seatId)?.invalidateCache?.();
        }
    }
    if (anyChanged) renderer._invalidateIdleFrame?.();
}

export function initializeAgentRosterState(renderer) {
    renderer._nicknames = new Map(); // identityKey -> earned nickname
    renderer._biographyReadGeneration = 0;
    renderer._allyTetherPairs = []; // warmest idle ally pairs, drawn as tethers
    renderer.agentSprites = createTrackedRosterMap();
    renderer.gateTransits = new Map();
    renderer._patinaByIdentity = new Map();
    renderer._benchClaimsByIdentity = new Map();
    renderer._benchPatinaBySeat = new Map();
    renderer._restSeatBackProps = new Map();
    renderer._seatedSeatByAgent = new Map();
    renderer._allyNodCooldowns = new Map();
    renderer._childTrimById = new Map();
    renderer.selectedAgent = null;
    renderer.onAgentSelect = null;
}

export function disposeAgentRosterState(renderer) {
    renderer.agentSprites.clear();
    renderer._nicknames.clear();
    renderer._patinaByIdentity?.clear?.();
    renderer._benchClaimsByIdentity?.clear?.();
    renderer._benchPatinaBySeat?.clear?.();
    renderer._restSeatBackProps?.clear?.();
    renderer._seatedSeatByAgent?.clear?.();
    renderer._allyNodCooldowns?.clear?.();
    renderer._occupancySummary = null;
    renderer._cairnScratch = null;
    renderer._childTrimById?.clear?.();
    renderer.gateTransits.clear();
}

// State-owning roster, selection, chat matching, nickname/patina, and
// occupancy-summary methods installed onto IsometricRenderer.prototype.
export const agentRosterController = {
    _reconcileSpritesWithWorld() {
        const liveIds = new Set(this.world?.agents?.keys?.() || []);
        for (const agentId of Array.from(this.agentSprites.keys())) {
            if (!liveIds.has(agentId)) this._removeAgentSprite(agentId);
        }
        const prevDefer = this._deferPortalRelease;
        this._deferPortalRelease = true;
        try {
            for (const agent of this.world?.agents?.values?.() || []) {
                if (agent.isDeparted) {
                    // Departed while world mode was inactive: walk out now, and
                    // never spawn a sprite for one that already left.
                    if (this.agentSprites.has(agent.id)) this._beginAgentDeparture(agent);
                    continue;
                }
                this._addAgentSprite(agent);
            }
        } finally {
            this._deferPortalRelease = prevDefer;
        }
        if (!this._deferPortalRelease) this._releasePortalEntries();
        this._worldSpritesDirty = false;
    },

    // VB-4 — the first frame after a gap of over 10 s (a hidden tab, a sleeping
    // laptop, a long Dashboard visit) settles the world at once instead of
    // replaying it. A body whose session ended over 30 s ago leaves with no
    // walk and no fade; a session that arrived while nothing was drawn, or
    // one still queued at or walking in through the gate (nobody watched that
    // walk either), stands at its destination. Departures in their first
    // 30 s still walk out. `_loop` calls this before it stamps the frame.
    _settleAfterFrameGap(now) {
        const lastFrameAt = this._lastLoopFrameTime;
        if (!Number.isFinite(lastFrameAt) || now - lastFrameAt <= LONG_FRAME_GAP_MS) return;
        if (this._worldSpritesDirty) this._reconcileSpritesWithWorld();
        if (this.replay?.recorded) return;
        this.visitTileAllocator?.updateContext?.({
            buildings: this.world?.buildings,
            agentSprites: this.agentSprites,
            pathfinder: this.pathfinder,
        });
        const wallNow = Date.now();
        for (const [agentId, sprite] of Array.from(this.agentSprites)) {
            const transit = this.gateTransits.get(agentId);
            const agent = this.world?.agents?.get?.(agentId) || null;
            if (!agent || agent.isDeparted || sprite._archiveAnim || sprite.leaving || transit?.type === 'departure') {
                const leftAt = Number(agent?.departedAt ?? sprite.agent?.departedAt) || transit?.since || null;
                if (!leftAt || wallNow - leftAt > STALE_TRANSIT_MS) this._removeAgentSprite(agentId, { fade: false });
                continue;
            }
            if (Number(sprite.addedAt) >= lastFrameAt || sprite.isArrivalPending?.() || transit?.type === 'arrival') {
                this.gateTransits.delete(agentId);
                if (this._gateEntryQueue?.length) this._gateEntryQueue = this._gateEntryQueue.filter(entry => entry.sprite !== sprite);
                if (this._portalEntryQueue?.length) this._portalEntryQueue = this._portalEntryQueue.filter(entry => entry.sprite !== sprite);
                this.arrivalDeparture?.arrivals?.delete(agentId);
                this.arrivalDeparture?.dispatches?.delete(agentId);
                sprite.settleAtDestination?.();
            }
        }
        this._markSpritesDirty();
    },

    _addAgentSprite(agent) {
        const existing = this.agentSprites.get(agent.id);
        if (existing) {
            const reviving = Boolean(existing._archiveAnim);
            existing._archiveAnim = null;
            if (existing.applyAgentUpdate) existing.applyAgentUpdate(agent);
            else existing.agent = agent;
            this._updateSummaryBucket(existing);
            if (reviving || existing.leaving || this._isGateTransit(existing, 'departure')) {
                this._returnFromGateDeparture(agent, existing);
            }
            this._markSpritesDirty();
            return;
        }
        if (!this.agentSprites.has(agent.id)) {
            const sprite = new WorldAgentSprite(agent, {
                pathfinder: this.pathfinder,
                bridgeTiles: this.bridgeTiles,
                assets: this.assets,
                compositor: this.compositor,
                getIntentForAgent: (agentId) => this.visitIntentManager?.getIntentForAgent?.(agentId) || null,
                getBuilding: (type) => this._getBuildingByType(type),
                getBridgeLift: (tileX, tileY, surfaceId) => this.getBridgeLift(tileX, tileY) || supportHeight(tileX, tileY, this.surfaceRegistry, surfaceId),
                allocateVisitTile: (request) => this._allocateVisitTile(request),
                releaseVisitReservation: (agentId) => this.visitTileAllocator?.release?.(agentId),
                renewVisitReservation: (agentId, reservationId) => this.visitTileAllocator?.renew?.(agentId, null, reservationId),
                getAmbientDestination: (request) => this._getAmbientDestination(request),
                getDayHour: () => this._dayHour(),
                hasLiveSubagents: (agentId) => this._hasLiveSubagents(agentId),
                getBlockedChild: (agentId) => this._blockedChildSprite(agentId),
                getRoadTiles: () => this.pathTiles,
                getRoutingContext: () => ({
                    routeVersion: this._routeVersion,
                    laneTiles: this.laneTiles,
                    plazaTiles: this._plazaTiles,
                    ...this.visitTileAllocator.getCongestionSnapshot(),
                }),
                getTileType: (tileX, tileY) => this._surfaceMaterialAt(tileX, tileY),
                motionClock: this._motionClock,
                getSpeakerTag: (name) => this._speakerTagFor(name),
                getSnowBucket: () => this.propWinter?.bucket || 0,
                onArrive: (arrived) => this._enqueueArrivalRitual(arrived),
                onCelebrationArrived: (celebrant, _pending, until) => notifySquadWatchers(celebrant, this.agentSprites.values(), until),
                isPointWalkable: (x, y) => this._isWorldPointWalkable(x, y),
                chatPositionCost: (sender, target, x, y) => this._chatPositionCost(sender, target, x, y),
                // VB-15 — _beginAgentGateArrival places it below.
                deferInitialTarget: true,
            });
            sprite.setMotionScale(this.motionScale);
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
            sprite.addedAt = performance.now();
            // Registered first: the gate entry queue lets in live sprites only.
            this.agentSprites.set(agent.id, sprite);
            this._updateSummaryBucket(sprite);
            this._beginAgentGateArrival(agent, sprite);
            this._primeNickname(sprite);
            this._markSpritesDirty();
        }
    },

    /** 4.8 / W3-D — push cached earned nicknames and patina onto every live sprite. */
    _applyNicknames() {
        if (!this._nicknames) return;
        for (const sprite of this.agentSprites.values()) {
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            sprite.setNickname?.(identityKey ? this._nicknames.get(identityKey) || null : null);
            sprite._patina = identityKey ? this._patinaByIdentity?.get(identityKey) || null : null;
        }
    },

    _cachePatina(identityKey, biography) {
        if (!identityKey) return;
        this._patinaByIdentity ||= new Map();
        this._benchClaimsByIdentity ||= new Map();
        this._benchPatinaBySeat ||= new Map();
        const collaborators = this.affinityService?.collaboratorsFor?.(identityKey) ?? [];
        const patina = biography ? patinaFor(biography, collaborators) : null;
        this._patinaByIdentity.delete(identityKey);
        if (patina) this._patinaByIdentity.set(identityKey, patina);
        const bench = patina?.theirBench?.seatId ? patina.theirBench : null;
        this._benchClaimsByIdentity.delete(identityKey);
        if (bench) this._benchClaimsByIdentity.set(identityKey, bench);
        rebuildBenchPatina(this);
        this._pruneNicknameCache?.();
    },

    _cacheNickname(identityKey, nickname) {
        if (!identityKey) return;
        this._nicknames.delete(identityKey);
        if (nickname) this._nicknames.set(identityKey, nickname);
        this._pruneNicknameCache();
    },

    _pruneNicknameCache() {
        const overNicknames = (this._nicknames?.size || 0) > NICKNAME_CACHE_LIMIT;
        const overPatina = (this._patinaByIdentity?.size || 0) > NICKNAME_CACHE_LIMIT;
        const overBench = (this._benchClaimsByIdentity?.size || 0) > NICKNAME_CACHE_LIMIT;
        if (!overNicknames && !overPatina && !overBench) return;
        const liveIdentityKeys = new Set();
        for (const sprite of this.agentSprites?.values?.() || []) {
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            if (identityKey) liveIdentityKeys.add(identityKey);
        }
        if (overNicknames) {
            for (const identityKey of this._nicknames.keys()) {
                if (this._nicknames.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) this._nicknames.delete(identityKey);
            }
        }
        if (overPatina) {
            for (const identityKey of this._patinaByIdentity.keys()) {
                if (this._patinaByIdentity.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) this._patinaByIdentity.delete(identityKey);
            }
        }
        if (overBench) {
            let benchChanged = false;
            for (const identityKey of this._benchClaimsByIdentity.keys()) {
                if (this._benchClaimsByIdentity.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) {
                    this._benchClaimsByIdentity.delete(identityKey);
                    benchChanged = true;
                }
            }
            if (benchChanged) rebuildBenchPatina(this);
        }
    },

    /** 4.8 — seed a new sprite's nickname from its persisted biography. */
    _primeNickname(sprite) {
        if (!this.biographyService || !sprite?.agent) return;
        const identityKey = AgentBiography.identityKeyFor(sprite.agent);
        if (!identityKey) return;
        if (this._nicknames.has(identityKey)) {
            const nickname = this._nicknames.get(identityKey);
            this._cacheNickname(identityKey, nickname);
            sprite.setNickname?.(nickname);
            if (this._patinaByIdentity?.has(identityKey)) {
                sprite._patina = this._patinaByIdentity.get(identityKey) || null;
            }
            return;
        }
        const biographyService = this.biographyService;
        const generation = this._biographyReadGeneration;
        const agentId = sprite.agent.id;
        biographyService.getBiography(identityKey).then((biography) => {
            if (
                this._disposed
                || generation !== this._biographyReadGeneration
                || this.agentSprites.get(agentId) !== sprite
                || AgentBiography.identityKeyFor(sprite.agent) !== identityKey
            ) return;
            const nickname = biography?.nickname || null;
            this._cachePatina(identityKey, biography || null);
            sprite._patina = this._patinaByIdentity.get(identityKey) || null;
            if (!nickname) return;
            this._cacheNickname(identityKey, nickname);
            sprite.setNickname?.(nickname);
        }).catch(() => {});
    },

    /**
     * 2.4 — affinity-driven proximity: the warmest 'allies' pairs of idle
     * villagers share a plaza preference (same 30 s TTL mechanism as
     * parent/child clustering), so long-standing collaborators idle together
     * while strangers keep their default spread.
     */
    _applyAffinityProximity(now = Date.now()) {
        this._allyTetherPairs = [];
        const snapshot = this.affinityService?.getSnapshot?.();
        if (!snapshot?.size) return;
        const spriteByIdentity = new Map();
        for (const sprite of this.agentSprites.values()) {
            if (sprite.agent?.status !== AgentStatus.IDLE) continue;
            if (sprite.isArrivalPending?.() || this._isGateTransit(sprite)) continue;
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            if (identityKey && !spriteByIdentity.has(identityKey)) {
                spriteByIdentity.set(identityKey, sprite);
            }
        }
        if (spriteByIdentity.size < 2) return;
        const pairs = [];
        for (const affinity of snapshot.values()) {
            if (affinity?.tier?.(now) !== 'allies') continue;
            const a = spriteByIdentity.get(affinity.identityA);
            const b = spriteByIdentity.get(affinity.identityB);
            if (!a || !b || a === b) continue;
            pairs.push({ a, b, score: affinity.decayedScore?.(now) || 0 });
        }
        if (!pairs.length) return;
        pairs.sort((x, y) => y.score - x.score);
        const top = pairs.slice(0, MAX_AFFINITY_PROXIMITY_PAIRS);
        // Hold the warmest idle pairs so the frame renderer can draw their
        // tethers; the sprite refs stay live, so endpoints track movement.
        this._allyTetherPairs = top;
        for (const { a, b } of top) {
            const tileA = worldToTile(a.x, a.y);
            const tileB = worldToTile(b.x, b.y);
            const midX = (tileA.tileX + tileB.tileX) / 2;
            const midY = (tileA.tileY + tileB.tileY) / 2;
            a.setFamilyPlazaPreference?.(midX, midY);
            b.setFamilyPlazaPreference?.(midX, midY);
        }
    },

    _removeAgentSprite(agentId, { fade = true } = {}) {
        const sprite = this.agentSprites.get(agentId);
        if (!sprite) return;
        for (const other of this.agentSprites.values()) {
            if (other.chatPartner === sprite) other.endChat?.();
        }
        this._chatApproachClaims?.delete(sprite);
        if (sprite.chatPartner) this._chatApproachClaims?.delete(sprite.chatPartner);
        if (sprite.chatPartner || sprite.chatting) sprite.endChat?.();
        if (this.selectedAgent?.id === agentId) {
            this.selectedAgent = null;
            this.camera?.stopFollow?.();
        }
        this.gateTransits.delete(agentId);
        if (this._gateEntryQueue?.length) {
            this._gateEntryQueue = this._gateEntryQueue.filter(entry => entry.sprite !== sprite);
        }
        if (this._portalEntryQueue?.length) {
            this._portalEntryQueue = this._portalEntryQueue.filter(entry => entry.sprite !== sprite);
        }
        this.visitTileAllocator?.release?.(agentId);
        // Archive fade: defer the actual sprite disposal by
        // ARCHIVE_FADE_DURATION_MS so AgentSprite.draw() fade alpha + sparkle
        // puff can play. The sprite stays in agentSprites and is collected by
        // _pruneArchiveFadedSprites(). Reduced motion (motionScale === 0)
        // short-circuits to immediate disposal — there is no fade to play —
        // and so does a departure long over when the world is shown again
        // (`fade: false`, VB-4).
        const motionScale = this.motionScale ?? 1;
        if (fade && motionScale > 0 && !sprite._archiveAnim) {
            sprite._lastReservationId = null;
            sprite._archiveAnim = {
                startedAt: Date.now(),
                total: ARCHIVE_FADE_DURATION_MS,
                agent: sprite.agent,
            };
            sprite.selected = false;
            this._markSpritesDirty();
            return;
        }
        sprite.releaseRenderResources?.();
        this.agentSprites.delete(agentId);
        this._updateSummaryBucket(sprite, true);
        this._markSpritesDirty();
    },

    // Sweep archive-fading sprites whose fade window has elapsed.
    // Called once per frame from `_update`.
    _pruneArchiveFadedSprites(nowMs = Date.now()) {
        let removed = false;
        for (const [agentId, sprite] of this.agentSprites) {
            const anim = sprite._archiveAnim;
            if (!anim) continue;
            if (nowMs - anim.startedAt >= anim.total) {
                this.gateTransits.delete(agentId);
                this.visitTileAllocator?.release?.(agentId);
                if (this.selectedAgent?.id === agentId) {
                    this.selectedAgent = null;
                    this._inspectionPose = null;
                }
                if (this.camera?.followTarget === sprite) this.camera.stopFollow();
                sprite.releaseRenderResources?.();
                this.agentSprites.delete(agentId);
                this._updateSummaryBucket(sprite, true);
                removed = true;
            }
        }
        if (removed) this._markSpritesDirty();
    },

    _updateChatMatching() {
        const senders = new Set();
        const senderMsgKeys = new Map();
        const spriteByRecipient = new Map();
        const scopedAlias = (team, alias) => `${team || ''}\0${alias}`;
        const recipientFor = (sender, alias) => this.agentSprites.get(alias)
            || spriteByRecipient.get(alias)
            || spriteByRecipient.get(scopedAlias(sender.agent.teamName, alias));

        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite) || sprite._archiveAnim || sprite.agent?.isDeparted) continue;
            const agent = sprite.agent;
            if (!agent) continue;
            // A lead can address a teamless child by id or spawn path.
            // Only human-readable names belong to the team's namespace.
            const keys = [
                agent.name && scopedAlias(agent.teamName, agent.name),
                agent.agentName && scopedAlias(agent.teamName, agent.agentName),
                agent.agentId,
                agent.id,
                agentPathAlias(agent),
            ];
            for (const key of keys) {
                if (!key) continue;
                if (!spriteByRecipient.has(key)) spriteByRecipient.set(key, sprite);
                else if (spriteByRecipient.get(key) !== sprite) spriteByRecipient.set(key, null);
            }
        }

        // AP-2 — a recipient an approach already targets stays claimed by it
        // until that approach ends, so a pile of senders naming the same body
        // sends one walker, not a crowd.
        const claims = this._chatApproachClaims ||= new Map();
        for (const [claimed, claimant] of claims) {
            if (claimant.chatPartner !== claimed || !this.agentSprites.has(claimant.agent?.id)) {
                claims.delete(claimed);
            }
        }

        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite) || sprite._archiveAnim || sprite.agent?.isDeparted) continue;
            const agent = sprite.agent;
            if (!agent) continue;
            if (agent.status === AgentStatus.WORKING && agent.currentToolInput
                && isAgentMessageTool(agent.currentTool, agent.currentToolInput)) {
                const rawInput = typeof agent.currentToolInput === 'string'
                    ? agent.currentToolInput
                    : JSON.stringify(agent.currentToolInput);
                const msgKey = `${agent.currentTool || ''}|${rawInput}`;
                if (sprite._exhaustedChatMsgKey && sprite._exhaustedChatMsgKey !== msgKey) {
                    sprite._exhaustedChatMsgKey = null;
                }
                if (sprite._exhaustedChatMsgKey === msgKey) continue;
                senders.add(sprite);
                senderMsgKeys.set(sprite, msgKey);

                if (sprite.chatPartner) continue;

                const recipient = extractRecipientName(rawInput);
                if (!recipient) continue;
                const target = recipientFor(sprite, recipient);
                const claimant = target ? claims.get(target) : null;
                // AP-2 — start a chat only when the target has no partner and
                // is not chatting (nor under another sender's live approach):
                // a busy recipient is skipped and the sender retries on a later
                // matching pass instead of stacking on it. BR-5 — an approach
                // starts once neither body stands on a bridge deck, landing or
                // the gatehouse apron.
                if (target && target !== sprite && !target.chatPartner && !target.chatting
                    && !target._archiveAnim && !target.agent?.isDeparted && !this._isGateTransit(target)
                    && (!claimant || claimant === sprite)
                    && !sprite.standsOnCrossing?.() && !target.standsOnCrossing?.()
                    && !sprite.standsOnGateApron?.() && !target.standsOnGateApron?.()) {
                    claims.set(target, sprite);
                    sprite._chatStartMsgKey = msgKey;
                    target._chatStartMsgKey = senderMsgKeys.get(target) ?? null;
                    sprite._chatApproachAt = Date.now();
                    sprite.startChat(target);
                }
            } else if (sprite._exhaustedChatMsgKey) {
                sprite._exhaustedChatMsgKey = null;
            }
        }

        // Clear chat state for agents not using SendMessage
        const now = Date.now();
        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite)) continue;
            if (sprite.chatPartner && !sprite.chatting) {
                sprite._chatApproachAt ??= now;
                if (now - sprite._chatApproachAt > MUTUAL_CHAT_MAX_MS) {
                    sprite._exhaustedChatMsgKey = sprite._chatStartMsgKey;
                    sprite.endChat();
                    continue;
                }
            } else sprite._chatApproachAt = null;
            // AP-2 — a chat that has been one-sided for the grace period ends:
            // the body stops facing a partner that never answered and resumes
            // its route.
            if (sprite.chatting && sprite.chatPartner?.chatPartner !== sprite
                && now - (sprite.chatSinceMs || 0) > ONE_SIDED_CHAT_GRACE_MS) {
                sprite.endChat();
                continue;
            }
            // Cap mutual chats on unchanged static messaging tool calls at
            // MUTUAL_CHAT_MAX_MS so a static SendMessage never traps a pair.
            // Exhaust only when a participant's tool call still matches the
            // key recorded at chat start; a fresh message during an older chat
            // either re-anchors the cap window (same partner) or ends the old
            // chat without exhausting the fresh key.
            if (sprite.chatting && sprite.chatPartner?.chatPartner === sprite
                && sprite.chatSinceMs
                && now - sprite.chatSinceMs > MUTUAL_CHAT_MAX_MS) {
                const partner = sprite.chatPartner;
                const spriteKey = senderMsgKeys.get(sprite) ?? null;
                const partnerKey = senderMsgKeys.get(partner) ?? null;
                const spriteMatches = Boolean(spriteKey && sprite._chatStartMsgKey === spriteKey);
                const partnerMatches = Boolean(partnerKey && partner._chatStartMsgKey === partnerKey);
                if (spriteMatches || partnerMatches) {
                    if (spriteMatches) sprite._exhaustedChatMsgKey = spriteKey;
                    if (partnerMatches) partner._exhaustedChatMsgKey = partnerKey;
                    sprite.endChat();
                    if (partner.chatPartner === sprite) partner.endChat();
                    continue;
                }
                const spriteTarget = spriteKey ? recipientFor(sprite, extractRecipientName(sprite.agent?.currentToolInput)) : null;
                const partnerTarget = partnerKey ? recipientFor(partner, extractRecipientName(partner.agent?.currentToolInput)) : null;
                const freshForOther = (spriteKey && sprite._chatStartMsgKey !== spriteKey && spriteTarget && spriteTarget !== partner)
                    || (partnerKey && partner._chatStartMsgKey !== partnerKey && partnerTarget && partnerTarget !== sprite);
                if (freshForOther) {
                    sprite.endChat();
                    if (partner.chatPartner === sprite) partner.endChat();
                    continue;
                }
                if (spriteKey && sprite._chatStartMsgKey !== spriteKey) {
                    sprite._chatStartMsgKey = spriteKey;
                    sprite.chatSinceMs = now;
                    partner.chatSinceMs = now;
                }
                if (partnerKey && partner._chatStartMsgKey !== partnerKey) {
                    partner._chatStartMsgKey = partnerKey;
                    sprite.chatSinceMs = now;
                    partner.chatSinceMs = now;
                }
            }
            if (sprite.chatPartner && !senders.has(sprite)) {
                // Keep it if the other side is still using SendMessage
                if (senders.has(sprite.chatPartner)) continue;
                const partner = sprite.chatPartner;
                sprite.endChat();
                if (partner.chatPartner === sprite) partner.endChat();
            }
        }
    },

    setPinnedAgentIds(ids) {
        const seen = new Set();
        this._pinnedAgentIds = Array.isArray(ids)
            ? ids.flatMap((id) => {
                const normalized = typeof id === 'string' ? id.trim() : '';
                if (!normalized || seen.has(normalized)) return [];
                seen.add(normalized);
                return [normalized];
            }).slice(0, 2)
            : [];
        this._forwardTaskboardCandidates();
        this._invalidateIdleFrame();
    },

    getPinnedAgentIds() {
        return [...(this._pinnedAgentIds || [])];
    },

    _forwardTaskboardCandidates() {
        this.buildingRenderer?.setTaskboardCandidates?.([
            this.selectedAgent?.id,
            ...(this._pinnedAgentIds || []),
        ].filter(Boolean));
    },

    selectAgentById(agentId) {
        if (agentId && this.selectedAgent?.id === agentId) {
            const sprite = this.agentSprites.get(agentId);
            if (this.camera.followTarget !== sprite && isSelectableSprite(this, sprite)) {
                this._invalidateIdleFrame();
                this.camera.followAgent(sprite);
            }
            return;
        }
        if (this.focusedSquadIds && !this.focusedSquadIds.has(agentId)) this._clearCouncilFocus();
        this._invalidateIdleFrame();
        if (agentId && !this.selectedAgent) this._inspectionPose = this.camera.capturePose?.();
        for (const sprite of this.agentSprites.values()) {
            sprite.selected = false;
        }
        if (agentId) {
            const sprite = this.agentSprites.get(agentId);
            if (isSelectableSprite(this, sprite)) {
                sprite.selected = true;
                this.selectedAgent = sprite.agent;
                this.camera.followAgent(sprite);
                this._forwardTaskboardCandidates();
                return;
            }
        }
        this.selectedAgent = null;
        this._forwardTaskboardCandidates();
        this.camera.stopFollow();
        if (this._inspectionPose && this.camera._panZoomEpoch === this._inspectionPose.panZoomEpoch) this.camera.restorePose(this._inspectionPose);
        this._inspectionPose = null;
    },

    _syncAllyNods(sprites, now, nodNow) {
        // Only walkers probe the nine cells within reach. Store roster indices
        // so the first sprite still owns the patina fallback, even if planted.
        const heads = this._allyNodHeads ||= new Map();
        const next = this._allyNodNext ||= [];
        const keys = this._allyNodKeys ||= [];
        heads.clear();
        keys.length = next.length = sprites.length;
        const radius = ALLY_NOD_RADIUS;
        const rowStride = 65536; // Much wider than the island in 38 px cells.
        for (let i = 0; i < sprites.length; i++) {
            const sprite = sprites[i];
            keys[i] = AgentBiography.identityKeyFor(sprite?.agent);
            if (!keys[i]) continue;
            const cell = Math.floor(sprite.y / radius) * rowStride + Math.floor(sprite.x / radius);
            next[i] = heads.get(cell) ?? -1;
            heads.set(cell, i);
        }

        let isAlly;
        for (let i = 0; i < sprites.length; i++) {
            const walker = sprites[i];
            if (!keys[i] || !walker.moving) continue;
            const cell = Math.floor(walker.y / radius) * rowStride + Math.floor(walker.x / radius);
            for (let y = -1; y <= 1; y++) {
                for (let x = -1; x <= 1; x++) {
                    const head = heads.get(cell + y * rowStride + x) ?? -1;
                    for (let j = head; j >= 0; j = next[j]) {
                        const other = sprites[j];
                        if ((j <= i && other.moving) || keys[i] === keys[j]) continue;
                        const dx = walker.x - other.x;
                        const dy = walker.y - other.y;
                        if (dx * dx + dy * dy > radius * radius) continue;
                        const a = Math.min(i, j);
                        const b = Math.max(i, j);
                        const keyA = keys[a];
                        const keyB = keys[b];
                        if (isAlly === undefined) isAlly = allyLookup(this.affinityService, now);
                        if (!(isAlly ? isAlly(keyA, keyB) : sprites[a]._patina?.allyNodEligible?.(keyB))) continue;
                        const pairKey = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
                        if (now < (this._allyNodCooldowns.get(pairKey) || 0)) continue;
                        this._allyNodCooldowns.set(pairKey, now + 30_000);
                        sprites[a].triggerAllyNod?.(nodNow);
                        sprites[b].triggerAllyNod?.(nodNow);
                    }
                }
            }
        }
    },

    // Keep live alerts and roster changes visible between periodic snapshots.
    _updateSummaryBucket(sprite, removed = false) {
        const summary = this._occupancySummary;
        if (!summary) return;
        const before = sprite._summaryBucket;
        const after = removed ? null : bucketForAgent(sprite.agent);
        if (before === after) return;
        if (before) summary.counts[before]--;
        if (after) summary.counts[after]++;
        if (!before) summary.counts.total++;
        if (!after) summary.counts.total--;
        summary.dirty = true;
        summary.size = this.agentSprites.size;
        sprite._summaryBucket = after;
    },

    _refreshOccupancySummary() {
        const returnedByParent = this.relationshipState?._returnedByParent;
        const rollupRows = this.relationshipState?.getSquadRollups?.()
            || this.relationshipState?.getSnapshot?.()?.squads
            || [];
        const childTrims = this._childTrimById ||= new Map();
        const summary = this._occupancySummary ||= {
            counts: {}, squadsByParent: new Map(), squads: [], children: new Map(),
            retainedChildIds: new Set(), rollupByParent: new Map(),
        };
        const { counts, squadsByParent, squads, children, retainedChildIds, rollupByParent } = summary;
        squadsByParent.clear();
        retainedChildIds.clear();
        rollupByParent.clear();
        summary.dirty = true;
        counts.total = 0;
        for (const name of SIGNAL_BUCKETS) counts[name] = 0;
        summary.size = this.agentSprites.size;

        // World order includes children without a visible body. A fading sprite
        // can outlive its world entry, so append those children in roster order.
        for (const agent of this.world?.agents?.values?.() || []) {
            if (agent?.id && agent.parentSessionId) children.set(agent.id, agent);
        }
        for (const sprite of this.agentSprites.values()) {
            const agent = sprite?.agent;
            if (!agent) continue;
            sprite._summaryBucket = bucketForAgent(agent);
            counts[sprite._summaryBucket]++;
            counts.total++;
            if (agent.id && agent.parentSessionId && !this.world?.agents?.has?.(agent.id)) {
                children.set(agent.id, agent);
            }
        }

        const ensureSquad = (parentId) => {
            let entry = squadsByParent.get(parentId);
            if (!entry) {
                const index = squadsByParent.size;
                entry = squads[index] ||= {
                    outstandingIds: new Set(),
                    completedLiveIds: new Set(),
                    departedOrRetainedIds: new Set(),
                    returnedOrder: [],
                    returnedSeen: new Set(),
                };
                entry.outstandingIds.clear();
                entry.completedLiveIds.clear();
                entry.departedOrRetainedIds.clear();
                entry.returnedOrder.length = 0;
                entry.returnedSeen.clear();
                squadsByParent.set(parentId, entry);
            }
            return entry;
        };
        const recordReturned = (entry, childId) => {
            if (!entry.returnedSeen.has(childId)) {
                entry.returnedSeen.add(childId);
                entry.returnedOrder.push(childId);
            }
        };

        for (const agent of children.values()) {
            const parentId = agent.parentSessionId || null;
            if (!parentId) continue;
            const childSprite = this.agentSprites.get(agent.id) || null;
            const trim = childSprite?._providerTrimColor?.() || null;
            if (trim) childTrims.set(agent.id, trim);
            retainedChildIds.add(agent.id);

            const entry = ensureSquad(parentId);
            if (isAgentDeparted(agent)) {
                entry.departedOrRetainedIds.add(agent.id);
                recordReturned(entry, agent.id);
            } else if (agent.status === AgentStatus.COMPLETED) {
                entry.completedLiveIds.add(agent.id);
                recordReturned(entry, agent.id);
            } else {
                entry.outstandingIds.add(agent.id);
            }
        }

        const returnedByParentMap = returnedByParent;
        if (returnedByParentMap && typeof returnedByParentMap.entries === 'function') {
            for (const [parentId, childIds] of returnedByParentMap.entries()) {
                const entry = ensureSquad(parentId);
                for (const childId of childIds || []) {
                    retainedChildIds.add(childId);
                    if (entry.outstandingIds.has(childId) || entry.completedLiveIds.has(childId)) continue;
                    entry.departedOrRetainedIds.add(childId);
                    recordReturned(entry, childId);
                }
            }
        }

        for (const row of rollupRows) {
            if (row?.parentId) rollupByParent.set(row.parentId, row);
        }

        for (const childId of childTrims.keys()) {
            if (!retainedChildIds.has(childId)) childTrims.delete(childId);
        }

        children.clear();
        return summary;
    },
};

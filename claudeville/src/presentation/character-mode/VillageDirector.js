import { normalizeBuildingType } from '../../config/buildings.js';
import { QUOTA_THROTTLE_RATIO } from '../../config/constants.js';
import { BUILDING_EVENTS, eventBus } from '../../domain/events/DomainEvent.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { buildingCenterToWorld } from './Projection.js';
import { parseResetTimestamp, shortProjectName } from '../shared/Formatters.js';
import { gitEventSources } from '../shared/GitEventIdentity.js';
import { presentWorker } from './GuildWork.js';
import { DIRECTIONS } from './SpriteSheet.js';
import { noteMoment } from './MomentTally.js';

const SCENE_LIMIT = 8;
const TOOL_EVENT_LIMIT = 40;
const REPLAY_RETENTION_MS = 60_000;
const REPLAY_SAMPLE_INTERVAL_MS = 750;
const SNAPSHOT_EMIT_INTERVAL_MS = 650;
// The roster scan (agent facts, cohorts, building signals, incident chapter)
// runs at the World's slow-systems cadence. Positions, incidents and every
// staged scene stay per frame, and an incident status forces a scan at once.
const SEMANTIC_SCAN_INTERVAL_MS = 250;
const BUILDING_SIGNAL_TTL_MS = 45_000;
const SOCIAL_TTL_MS = 14_000;
const INCIDENT_TTL_MS = 18_000;
const RELEASE_TTL_MS = 26_000;
// 5.2 — how long a reported push failure can still earn a chapter. Matches the
// harbor's own failure summary window (SCREEN_SUMMARY_MS + FINALE_EFFECT_MS),
// so the camera and the harbor chrome talk about the same recent failures.
const PUSH_FAILURE_WINDOW_MS = 25_000;
const BIOGRAPHY_BANNER_TTL_MS = 9_000;
const LIFE_TTL_MS = 12_000;
// #40 — how long a recovery relief cue stays on the snapshot so the overlay
// can fire one straighten-and-spark beat per healed incident.
const RECOVERY_TTL_MS = 2_400;
const MAX_REPLAY_AGENTS = 72;
const MAX_SELECTED_ROUTES = 9;
const MAX_HOVER_ROUTES = 3;
const MAX_INCIDENTS = 6;
// Far beyond a session's milestones; a banner holds the stage nine seconds.
const MAX_SEEN_BIOGRAPHY_MILESTONES = 1024;
const MAX_PENDING_BIOGRAPHY_BANNERS = 24;

function clamp(value, min = 0, max = 1) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, n));
}

function nowMs() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
}

function displayName(agent) {
    return agent?.agentName
        || agent?.name
        || agent?.displayName
        || agent?.agentId
        || agent?.id
        || 'Agent';
}

function compactToolName(tool) {
    const text = String(tool || '').trim();
    if (!text) return '';
    const parts = text.split(/[.:/]/).filter(Boolean);
    return (parts.at(-1) || text).replace(/_/g, ' ').slice(0, 28);
}

function agentBuilding(agent) {
    return normalizeBuildingType(
        agent?.targetBuildingType
        || agent?.lastKnownBuildingType
        || agent?.buildingType
        || agent?.building,
    );
}

function sceneId(prefix, payload = {}) {
    return `${prefix}:${payload.agentId || payload.parentId || payload.childId || payload.building || payload.kind || 'scene'}:${payload.ts || Date.now()}`;
}

function sceneProgress(scene, now) {
    if (!scene) return 1;
    const start = scene.startedAt || scene.ts || now;
    const end = scene.expiresAt || (start + 1);
    return clamp((now - start) / Math.max(1, end - start));
}

function isIncidentStatus(status) {
    return status === AgentStatus.RATE_LIMITED
        || status === AgentStatus.WAITING_ON_USER
        || status === AgentStatus.ERRORED;
}

function incidentLabel(status) {
    if (status === AgentStatus.WAITING_ON_USER) return 'Needs you';
    if (status === AgentStatus.RATE_LIMITED) return 'Rate limited';
    if (status === AgentStatus.ERRORED) return 'Error';
    return String(status || 'Incident').replace(/_/g, ' ');
}

// 5.1 — a cohort reads as its place: the authored short label, title-cased so
// a caption is a sentence ("Forge · 4 working"), never a shout.
function cohortLabel(building, type) {
    const raw = String(building?.shortLabel || building?.label || type || '').trim();
    if (!raw) return 'Village';
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

// 5.2 — coalesced incidents keep an exact count, never a vague plural.
function chapterCaption(text, count) {
    return count > 1 ? `${text} · ${count} incidents` : text;
}

export class VillageDirector {
    constructor(world) {
        this.world = world;
        this.motionScale = 1;
        this.selectedBuilding = null;
        this.hoveredBuilding = null;
        this.quotaState = null;
        this.quotaResetsAt = null;
        this.quotaScene = null;
        this.harborState = null;
        this.replayActive = false;
        this.replaySamples = [];
        this.toolEvents = [];
        this.scenes = [];
        // #40 — agents currently storming the watchtower (errored / rate-limited),
        // and short-lived relief cues for ones that just recovered. Keyed by id.
        this._distressedAgents = new Map();
        this._recoveries = new Map();
        this.buildingPresence = new Map();
        this.lastSnapshot = this._emptySnapshot(Date.now());
        // The last roster scan: its agent facts by id (positions refreshed
        // every frame) and what was derived from them.
        this._snapshotById = new Map();
        this._scan = null;
        this._scanAt = 0;
        this._scanDirty = true;
        // Scenes beyond SCENE_LIMIT are dropped by salience; the count feeds
        // the debug overlay only (SM-7 retired the on-screen overflow chip).
        this._sceneDropCount = 0;
        // Biography rewards share the release-parade stage, one batch at a
        // time. The queue is not render state and never bypasses SCENE_LIMIT.
        this._pendingBiographyBanners = [];
        this._seenBiographyMilestones = new Set();
        this._lastReplaySampleAt = 0;
        this._lastSnapshotEmitAt = 0;
        this._lastSceneSignatures = new Set();
        this._unsubscribers = [
            eventBus.on('agent:added', (agent) => this._onAgentAdded(agent)),
            eventBus.on('agent:updated', (agent) => this._onAgentUpdated(agent)),
            eventBus.on('agent:removed', (agent) => this._onAgentRemoved(agent)),
            eventBus.on('tool:invoked', (event) => this._onToolInvoked(event)),
            eventBus.on('subagent:dispatched', (event) => this._onSubagentDispatched(event)),
            eventBus.on('subagent:completed', (event) => this._onSubagentCompleted(event)),
            eventBus.on('team:joined', (event) => this._onTeamJoined(event)),
            eventBus.on('chat:started', (event) => this._onChatStarted(event)),
            eventBus.on('quota:throttled', ({ fiveHour, fiveHourResetsAt } = {}) =>
                this.setQuotaState({ ...this.quotaState, fiveHour, fiveHourResetsAt })),
            eventBus.on('harbor:updated', (repos) => this._onHarborUpdated(repos)),
            eventBus.on('harbor:release-burst', (event) => this.triggerReleaseParade(event)),
            eventBus.on('chronicle:milestone', (event) => {
                if (event?.kind === 'release') this.triggerReleaseParade(event);
            }),
            eventBus.on('biography:updated', (event) => this._onBiographyUpdated(event)),
            eventBus.on(BUILDING_EVENTS.SELECTED, (building) => this.setSelectedBuilding(building)),
            eventBus.on(BUILDING_EVENTS.DESELECTED, () => this.setSelectedBuilding(null)),
            eventBus.on(BUILDING_EVENTS.ACTIVE_AGENTS, (payload) => this._onBuildingPresence(payload)),
        ];
    }

    dispose() {
        for (const off of this._unsubscribers) off?.();
        this._unsubscribers = [];
        this.replaySamples = [];
        this.toolEvents = [];
        this.scenes = [];
        this.quotaScene = null;
        this._pendingBiographyBanners = [];
        this._seenBiographyMilestones.clear();
        this._distressedAgents.clear();
        this._recoveries.clear();
        this.buildingPresence.clear();
        this.hoveredBuilding = null;
        this._lastCueSignatures?.clear?.();
        this._snapshotById.clear();
        this._scan = null;
        this._scanDirty = true;
    }

    setMotionScale(scale) {
        this.motionScale = scale === 0 ? 0 : 1;
    }

    setQuotaState(state) {
        this.quotaState = state?.quotaAvailable === false ? null : (state?.quota || state || null);
        this.quotaResetsAt = parseResetTimestamp(this.quotaState?.fiveHourResetsAt);
        const now = Date.now();
        const ratio = this._quotaRatio(this.quotaState);
        if (ratio <= QUOTA_THROTTLE_RATIO || (this.quotaResetsAt !== null && now >= this.quotaResetsAt)) {
            this.quotaScene = null;
            return;
        }

        const previous = this.quotaScene;
        const startedAt = previous?.startedAt ?? now;
        this.quotaScene = {
            id: `incident:mine:${startedAt}`,
            type: 'incident',
            kind: 'quota',
            building: 'mine',
            label: ratio >= 0.95 ? 'Quota storm' : 'Quota watch',
            intensity: clamp((ratio - 0.78) / 0.22),
            startedAt,
            progress: 0,
        };
        if (!previous) eventBus.emit('village:scene', this.quotaScene);
    }

    // The failed-push incident scene itself comes from `harbor:updated`
    // (_onHarborUpdated), which knows the pushing agent; adding a second,
    // agentless scene here logged every failure twice as "— someone".
    setHarborState(state = null) {
        this.harborState = state || null;
    }

    setSelectedBuilding(building) {
        this.selectedBuilding = building || null;
        this._scanDirty = true;
        if (building?.type) {
            this._touchBuildingSignal(building.type, {
                reason: 'selected',
                label: 'Inspected',
                intensity: 0.55,
            });
        }
    }

    setHoveredBuilding(building) {
        this.hoveredBuilding = building || null;
    }

    setReplayActive(active) {
        const next = Boolean(active);
        if (this.replayActive === next) return this.replayActive;
        this.replayActive = next;
        this._scanDirty = true;
        return this.replayActive;
    }

    toggleReplay() {
        return this.setReplayActive(!this.replayActive);
    }

    triggerReleaseParade(payload = {}) {
        const label = payload?.label || payload?.release || payload?.targetRef || payload?.ref || payload?.version || 'Release';
        this._addScene({
            type: 'release',
            kind: 'parade',
            building: 'harbor',
            label: String(label).replace(/^refs\/tags\//, '').slice(0, 34),
            intensity: clamp(payload?.weight === 'major' ? 1 : 0.78, 0.45, 1),
            startedAt: Date.now(),
            expiresAt: Date.now() + RELEASE_TTL_MS,
        });
    }

    _onBiographyUpdated(payload = {}) {
        const identityKey = String(payload?.identityKey || '').trim();
        if (!identityKey) return;
        const earned = [];
        for (const milestone of Array.isArray(payload?.milestones) ? payload.milestones : []) {
            const id = String(milestone?.id || '').trim();
            if (!id) continue;
            const key = `${identityKey}:${id}`;
            if (this._seenBiographyMilestones.has(key)) continue;
            this._seenBiographyMilestones.add(key);
            earned.push(milestone);
        }
        for (const key of this._seenBiographyMilestones) {
            if (this._seenBiographyMilestones.size <= MAX_SEEN_BIOGRAPHY_MILESTONES) break;
            this._seenBiographyMilestones.delete(key);
        }
        if (!earned.length) return;

        const agent = this._agentForBiography(identityKey);
        const nickname = [...earned].reverse().find(entry => entry?.nickname)?.nickname;
        const featured = nickname
            ? String(nickname)
            : String(earned.at(-1)?.label || 'Milestone earned');
        const name = agent ? displayName(agent) : this._nameFromIdentityKey(identityKey);
        this._queueBanner({
            identityKey,
            milestoneIds: earned.map(entry => String(entry.id)),
            agentId: agent?.id || null,
            building: agentBuilding(agent) || 'command',
            label: `${name} · ${featured}`.slice(0, 42),
        });
    }

    // A full queue sheds its oldest milestone, and a return only when nothing
    // else waits (V8 caption priority).
    _queueBanner(banner) {
        const queue = this._pendingBiographyBanners;
        queue.push(banner);
        while (queue.length > MAX_PENDING_BIOGRAPHY_BANNERS) {
            queue.splice(Math.max(0, queue.findIndex(entry => entry.kind !== 'return-banner')), 1);
        }
    }

    _agentForBiography(identityKey) {
        const agents = this.world?.agents?.values ? this.world.agents.values() : [];
        for (const agent of agents) {
            if (AgentBiography.identityKeyFor(agent) === identityKey) return agent;
        }
        return null;
    }

    _nameFromIdentityKey(identityKey) {
        const value = String(identityKey || '').split(':').at(-1) || 'Villager';
        return value.split('-').filter(Boolean).map(part => part[0]?.toUpperCase() + part.slice(1)).join(' ') || 'Villager';
    }

    // V8 — caption priority (incident > verified release > returned >
    // milestone): a pending RETURNED line stages before any biography
    // banner, and pre-empts one already up — that banner goes back to the head
    // of the queue and keeps its full time. A release parade is never
    // displaced; banners wait behind it.
    _stageNextBiographyBanner(now) {
        const queue = this._pendingBiographyBanners;
        if (!queue.length) return;
        let returnIndex = queue.findIndex(entry => entry.kind === 'return-banner');
        const standing = this.scenes.filter(scene => scene.type === 'release');
        if (standing.length) {
            if (returnIndex < 0 || standing.some(scene => (scene.kind || 'biography-banner') !== 'biography-banner')) return;
            for (const scene of standing) {
                this.scenes.splice(this.scenes.indexOf(scene), 1);
                const { id, type, intensity, startedAt, expiresAt, ...banner } = scene;
                queue.unshift(banner);
                returnIndex += 1;
            }
        }
        if (this.scenes.length >= SCENE_LIMIT) return;
        const banner = queue.splice(returnIndex >= 0 ? returnIndex : 0, 1)[0];
        this._addScene({
            ...banner,
            type: 'release',
            kind: banner.kind || 'biography-banner',
            intensity: 0.68,
            startedAt: now,
            expiresAt: now + BIOGRAPHY_BANNER_TTL_MS,
        });
    }

    update(renderer, dt = 16, now = Date.now()) {
        const perfNow = nowMs();
        this._sampleReplay(renderer, now);
        this._prune(now);
        this._stageNextBiographyBanner(now);
        const emitDue = now - this._lastSnapshotEmitAt >= SNAPSHOT_EMIT_INTERVAL_MS;
        const byId = this._snapshotById;
        // Every emitted payload is scanned fresh; between scans the same facts
        // follow their sprites.
        const scanDue = this._scanDirty || !this._scan || emitDue
            || now < this._scanAt || now - this._scanAt >= SEMANTIC_SCAN_INTERVAL_MS
            || !this._followSprites(renderer?.agentSprites);
        if (scanDue) this._scanRoster(renderer, now);
        const {
            agents, attentionAgents, incidentAgents,
            workCohorts, buildingSignals, incidentChapter,
            replaySamples, replayAgentCount,
        } = this._scan;
        const handoffs = this._handoffScenes(byId, now, renderer?.agentSprites);
        const incidents = this._incidentScenes(incidentAgents, now, byId);
        const recoveries = this._recoveryScenes(byId, now);
        const lifecycle = this._lifecycleScenes(byId, now);
        const selectedBuildingSignal = this._selectedBuildingSignal(agents, buildingSignals);
        const hoverBuildingSignal = this._hoverBuildingSignal(agents, buildingSignals);
        const releaseParade = this._releaseScene(now, byId);

        this.lastSnapshot = {
            now,
            perfNow,
            dt,
            motionScale: this.motionScale,
            replayActive: this.replayActive,
            replaySamples,
            replayAgentCount,
            selectedAgentId: renderer?.selectedAgent?.id || null,
            attentionAgents,
            handoffs,
            incidents,
            recoveries,
            lifecycle,
            buildingSignals,
            selectedBuildingSignal,
            hoverBuildingSignal,
            releaseParade,
            activeSceneCount: this.scenes.length + Number(Boolean(this.quotaScene)),
            workCohorts,
            // W7.5 — the Command plaque's muster rows: one exact out ▸ returned
            // rollup per live parent (RelationshipState, slow-systems tick).
            squads: renderer?.relationshipState?.getSnapshot?.()?.squads || [],
            incidentChapter,
        };

        if (emitDue) {
            this._lastSnapshotEmitAt = now;
            eventBus.emit('village:director', this.lastSnapshot);
            // #21 — surface the frame-worthy moments to the CameraDirector. The
            // camera layer owns cooldowns/abort; here we only resolve targets.
            this._emitCameraCues(this.lastSnapshot, now);
        }

        return this.lastSnapshot;
    }

    getSnapshot() {
        return this.lastSnapshot;
    }

    _scanRoster(renderer, now) {
        const byId = this._snapshotById;
        byId.clear();
        const agents = this._agentSnapshots(renderer, byId);
        const attentionAgents = agents.filter(agent => isIncidentStatus(agent.status));
        // `_incidentScenes` keeps the last MAX_INCIDENTS and skips agents whose
        // scene is already staged (at most SCENE_LIMIT), so this tail is enough.
        const incidentAgents = attentionAgents.slice(-(MAX_INCIDENTS + SCENE_LIMIT));
        const replaySamples = this.replayActive ? this._recentReplaySamples(now) : [];
        this._scan = {
            agents,
            attentionAgents,
            incidentAgents,
            // 5.1/5.2 — the two facts Ambient composes from: where real work is
            // concentrated right now, and whether an incident has earned a chapter.
            workCohorts: this._workCohorts(agents),
            incidentChapter: this._incidentChapter(agents, this._incidentScenes(incidentAgents, now, byId), now),
            buildingSignals: this._buildingSignals(agents, now),
            replaySamples,
            replayAgentCount: this._replayAgentCount(replaySamples),
        };
        this._scanAt = now;
        this._scanDirty = false;
    }

    // Move the scanned agents to where their sprites stand now. False when the
    // scan no longer holds: a body came or went, or an agent entered or left
    // an incident status, which never waits for the next scan.
    _followSprites(sprites) {
        const byId = this._snapshotById;
        let followed = 0;
        for (const sprite of sprites?.values?.() || []) {
            const agent = sprite?.agent;
            if (!agent?.id) continue;
            const snapshot = byId.get(agent.id);
            if (!snapshot) return false;
            const status = agent.status || '';
            if (status !== snapshot.status && (isIncidentStatus(status) || isIncidentStatus(snapshot.status))) return false;
            snapshot.x = Number(sprite.x) || 0;
            snapshot.y = Number(sprite.y) || 0;
            snapshot.moving = Boolean(sprite.moving);
            followed += 1;
        }
        return followed === byId.size;
    }

    // 5.1 — group live agents into work cohorts by the building they are at.
    // A hundred agents produce at most one cohort per building, never one shot
    // per agent, and a cohort with nobody working is not a cohort at all: the
    // broadcast never visits an empty building to fill time. `contextKey` is
    // the real-context test Ambient uses before it replaces a settled shot.
    _workCohorts(agents) {
        const groups = new Map();
        for (const agent of agents || []) {
            const type = agent.building;
            if (!type || !Number.isFinite(agent.x) || !Number.isFinite(agent.y)) continue;
            let group = groups.get(type);
            if (!group) {
                group = {
                    type, members: [], working: 0, waiting: 0, errored: 0,
                    tools: new Set(), teams: new Set(),
                };
                groups.set(type, group);
            }
            group.members.push(agent);
            if (agent.status === AgentStatus.WORKING) group.working += 1;
            else if (agent.status === AgentStatus.WAITING || agent.status === AgentStatus.WAITING_ON_USER) group.waiting += 1;
            else if (agent.status === AgentStatus.ERRORED || agent.status === AgentStatus.RATE_LIMITED) group.errored += 1;
            if (agent.currentTool) group.tools.add(agent.currentTool);
            const team = agent.teamName || (agent.parentSessionId ? `parent:${agent.parentSessionId}` : null);
            if (team) group.teams.add(team);
        }

        const out = [];
        for (const group of groups.values()) {
            if (group.working < 1) continue;
            const building = this._buildingFor(group.type);
            const center = building ? buildingCenterToWorld(building) : null;
            const points = center ? [...group.members, center] : group.members;
            out.push({
                id: group.type,
                type: group.type,
                label: cohortLabel(building, group.type),
                working: group.working,
                waiting: group.waiting,
                errored: group.errored,
                total: group.members.length,
                teamCount: group.teams.size,
                toolCount: group.tools.size,
                agentIds: group.members.map(agent => agent.id).sort(),
                center: center || { x: group.members[0].x, y: group.members[0].y },
                box: this._boxForPoints(points, 150),
                contextKey: [
                    group.type,
                    group.working,
                    group.waiting,
                    group.members.map(agent => `${agent.id}:${agent.status}:${agent.currentTool || ''}`).sort().join(','),
                ].join('|'),
            });
        }
        return out.sort((a, b) => (
            b.working - a.working
            || b.total - a.total
            || a.type.localeCompare(b.type)
        ));
    }

    // 5.2 — the incident chapter Ambient may earn: a real rejected/failed push
    // carried by the git payload the harbor itself reads, or a real
    // errored/rate-limited worker. Identity is stable across snapshots so one
    // failure earns one chapter, and concurrent incidents coalesce into this
    // single chapter with an exact count. Waiting agents are deliberately
    // absent: the attention frame already owns them.
    _incidentChapter(agents, incidents, now) {
        const errored = (agents || []).filter(agent => (
            (agent.status === AgentStatus.ERRORED || agent.status === AgentStatus.RATE_LIMITED)
            && Number.isFinite(agent.x)
            && Number.isFinite(agent.y)
        ));
        const pushes = this._recentPushFailures(now);
        const count = errored.length + pushes.length;
        if (!count) return null;

        const push = pushes[0] || null;
        if (push) {
            // The alert lands where the shipped failed-push scene lands.
            const scene = (incidents || []).find(entry => entry.kind === 'failed-push');
            const building = this._buildingFor(scene?.building || 'watchtower');
            const center = scene?.center || (building ? buildingCenterToWorld(building) : null);
            if (center) {
                const project = push.project ? shortProjectName(push.project, '') : '';
                const label = push.status === 'rejected' ? 'Push rejected' : 'Push failed';
                return {
                    id: `push-failure:${push.id}`,
                    kind: 'failed-push',
                    caption: chapterCaption(project ? `${label} · ${project}` : label, count),
                    count,
                    building: scene?.building || 'watchtower',
                    center,
                    box: this._boxForPoints([center], 200),
                    startedAt: push.ts || now,
                };
            }
        }

        const worst = errored.find(agent => agent.status === AgentStatus.ERRORED) || errored[0];
        if (!worst) return null;
        return {
            id: `${worst.status}:${worst.id}`,
            kind: worst.status,
            caption: chapterCaption(`${incidentLabel(worst.status)} · ${worst.name}`, count),
            count,
            building: worst.building || null,
            center: { x: worst.x, y: worst.y },
            box: this._boxForPoints([{ x: worst.x, y: worst.y }], 190),
            startedAt: now,
        };
    }

    // The real push records the harbor reads: `Agent.gitEvents` push entries
    // whose reported outcome is a failure, inside the same recency window the
    // harbor's own failure summary uses. Never an outcome the payload did not
    // state — an unknown result stays unknown and earns nothing.
    _recentPushFailures(now) {
        const source = this.world?.agents?.values ? this.world.agents.values() : [];
        const failures = new Map();
        for (const agent of gitEventSources(source, this.world?.repositoryGitSources)) {
            for (const event of agent?.gitEvents || []) {
                if (String(event?.type || '') !== 'push') continue;
                const status = String(
                    event.status
                    || (event.success === false ? 'failed' : event.success === true ? 'success' : 'unknown'),
                ).toLowerCase();
                if (status !== 'failed' && status !== 'rejected') continue;
                const ts = Number(event.timestamp) || 0;
                if (!ts || now - ts > PUSH_FAILURE_WINDOW_MS) continue;
                const id = String(event.id || `${event.project || ''}:${ts}`);
                if (failures.has(id)) continue;
                failures.set(id, { id, status, project: event.project || '', ts });
            }
        }
        return [...failures.values()].sort((a, b) => b.ts - a.ts);
    }

    // #21 — resolve frame-worthy moments into camera cues. We dedupe per cue
    // signature so a long-lived scene only fires once; the CameraDirector
    // applies cooldown/priority/abort. Cues carry a world box, whether the
    // move owns letterbox bars, and the edge-marker tint. Nothing here grades
    // or tints the frame (V3).
    _emitCameraCues(snapshot, now) {
        if (!snapshot) return;
        if (!this._lastCueSignatures) this._lastCueSignatures = new Map();

        // Cohort identity, not incident count: the scene list is capped at six
        // for drawing, so a seventh waiting agent — or a swap that leaves the
        // count unchanged — must still reach the camera and the edge cues.
        const cohort = (snapshot.attentionAgents || []).filter(agent => Number.isFinite(agent.x) && Number.isFinite(agent.y));
        if (cohort.length) {
            const sig = cohort
                .map(agent => `${agent.id}:${agent.status}`)
                .sort()
                .join('|');
            this._fireCue('incident', sig, now, {
                box: this._boxForPoints(cohort, 90),
                letterbox: true,
                tint: '#c0392b',
            });
        } else {
            this._lastCueSignatures.delete('incident');
        }

        // Release parade: frame the harbor as a ship sets sail.
        const release = snapshot.releaseParade;
        if (release?.kind === 'parade' && release.center && Number.isFinite(release.center.x)) {
            const sig = `release:${release.id || release.label || ''}`;
            this._fireCue('release', sig, now, {
                box: this._boxForPoints([release.center], 120),
                letterbox: true,
                tint: '#f5c451',
            });
        }

        // Arrival: a gentle nudge toward the freshest new villager.
        const arrival = (snapshot.lifecycle || [])
            .filter(scene => scene.kind === 'arrival' && scene.center && (scene.progress ?? 1) < 0.5)
            .at(-1);
        if (arrival?.center && Number.isFinite(arrival.center.x)) {
            const sig = `arrival:${arrival.id || arrival.agentId || ''}`;
            this._fireCue('arrival', sig, now, {
                box: this._boxForPoints([arrival.center], 80),
                tint: '#7fc7c0',
            });
        }
    }

    _fireCue(kind, signature, now, payload) {
        const last = this._lastCueSignatures.get(kind);
        if (last === signature) return;
        this._lastCueSignatures.set(kind, signature);
        eventBus.emit('village:camera-cue', { kind, ts: now, ...payload });
    }

    _boxForPoints(points, halfExtent = 90) {
        const xs = points.map(p => p.x);
        const ys = points.map(p => p.y);
        return {
            minX: Math.min(...xs) - halfExtent,
            maxX: Math.max(...xs) + halfExtent,
            minY: Math.min(...ys) - halfExtent,
            maxY: Math.max(...ys) + halfExtent,
        };
    }

    getStats() {
        return this._statsForSnapshot(this.lastSnapshot);
    }

    _emptySnapshot(now) {
        return {
            now,
            perfNow: nowMs(),
            dt: 16,
            motionScale: this.motionScale,
            replayActive: false,
            replaySamples: [],
            replayAgentCount: 0,
            selectedAgentId: null,
            handoffs: [],
            incidents: [],
            recoveries: [],
            lifecycle: [],
            buildingSignals: [],
            squads: [],
            selectedBuildingSignal: null,
            hoverBuildingSignal: null,
            releaseParade: null,
            activeSceneCount: 0,
            workCohorts: [],
            incidentChapter: null,
        };
    }

    _onAgentAdded(agent) {
        const building = agentBuilding(agent) || 'command';
        this._touchBuildingSignal(building, {
            reason: 'arrival',
            label: 'Arrived',
            intensity: 0.56,
            agentId: agent?.id,
        });
        this._addScene({
            type: 'lifecycle',
            kind: 'arrival',
            agentId: agent?.id,
            building,
            label: displayName(agent),
            startedAt: Date.now(),
            expiresAt: Date.now() + LIFE_TTL_MS,
        });
    }

    _onAgentUpdated(agent) {
        const status = String(agent?.status || '');
        const building = agentBuilding(agent) || 'command';
        if (isIncidentStatus(status)) {
            this._addScene({
                type: 'incident',
                kind: status,
                agentId: agent?.id,
                building,
                label: incidentLabel(status),
                intensity: status === AgentStatus.ERRORED ? 0.92 : 0.7,
                startedAt: Date.now(),
                expiresAt: Date.now() + INCIDENT_TTL_MS,
            });
        }
        this._trackDistressTransition(agent, status);
    }

    // #40 — error/recovery story. An agent entering ERRORED or RATE_LIMITED is
    // logged as storming the Pharos and announced via `distress:watchtower` so
    // the watchtower beam can flare; when it leaves that state we emit a relief
    // cue (consumed by the overlay's straighten-and-spark on recovery) and clear
    // the distress flag. WAITING_ON_USER is an incident but not a Pharos storm.
    _trackDistressTransition(agent, status) {
        const id = agent?.id;
        if (!id) return;
        const distressed = status === AgentStatus.ERRORED || status === AgentStatus.RATE_LIMITED;
        const was = this._distressedAgents.has(id);
        if (distressed) {
            if (!was) {
                this._distressedAgents.set(id, { kind: status, since: Date.now() });
                eventBus.emit('distress:watchtower', {
                    agentId: id,
                    kind: status,
                    label: incidentLabel(status),
                    ts: Date.now(),
                });
            }
        } else if (was) {
            this._distressedAgents.delete(id);
            this._recoveries.set(id, { recoveredAt: Date.now() });
            noteMoment('relief');
            eventBus.emit('distress:watchtower', {
                agentId: id,
                kind: 'recovered',
                ts: Date.now(),
            });
        }
    }

    _onAgentRemoved(agent) {
        if (agent?.id) {
            this.scenes = this.scenes.filter(s => s.kind !== 'summon'
                || (s.parentId !== agent.id && s.childId !== agent.id));
            this._distressedAgents.delete(agent.id);
            this._recoveries.delete(agent.id);
        }
        const building = agentBuilding(agent) || 'gate';
        this._addScene({
            type: 'lifecycle',
            kind: 'departure',
            agentId: agent?.id,
            building,
            lastTile: agent?.position || null,
            label: displayName(agent),
            startedAt: Date.now(),
            expiresAt: Date.now() + LIFE_TTL_MS,
        });
    }

    _onToolInvoked(event) {
        if (!event) return;
        const now = Date.now();
        const building = normalizeBuildingType(event.building) || 'command';
        const record = {
            ...event,
            ts: Number(event.ts) || now,
            building,
            label: event.label || compactToolName(event.tool),
        };
        this.toolEvents.push(record);
        if (this.toolEvents.length > TOOL_EVENT_LIMIT) {
            this.toolEvents.splice(0, this.toolEvents.length - TOOL_EVENT_LIMIT);
        }
        this._touchBuildingSignal(building, {
            reason: record.reason || 'tool',
            label: record.label || 'Tool',
            intensity: 0.48,
            agentId: record.agentId,
        });

        const lifecycle = record.commandLifecycle || null;
        if (lifecycle?.kind === 'send_input' || lifecycle?.kind === 'resume') {
            this._addScene({
                type: 'social',
                kind: 'handoff',
                agentId: record.agentId,
                targetAgentId: lifecycle.targetAgentId || null,
                targetRef: lifecycle.targetRef || null,
                building,
                label: lifecycle.kind.replace(/_/g, ' '),
                startedAt: now,
                expiresAt: now + SOCIAL_TTL_MS,
            });
        }
    }

    _onSubagentDispatched(event) {
        if (!event?.parentId || !event.childId || event.childId === event.parentId) return;
        const startedAt = Number.isFinite(event.ts) ? event.ts : Date.now();
        this._addScene({
            type: 'social',
            kind: 'summon',
            // Distinguish two identically named children in the same fan-out
            // within the existing eight-scene budget.
            id: `summon:${event.parentId}:${event.childId}:${startedAt}`,
            agentId: event.parentId,
            targetAgentId: event.childId,
            parentId: event.parentId,
            childId: event.childId,
            building: 'command',
            label: event.childSubagentType || event.childAgentName || 'Subagent',
            startedAt,
            expiresAt: startedAt + SOCIAL_TTL_MS,
        });
    }

    _onSubagentCompleted(event) {
        this._addScene({
            type: 'social',
            kind: 'return',
            parentId: event?.parentId,
            childId: event?.childId,
            building: 'taskboard',
            label: 'Returned',
            startedAt: Date.now(),
            expiresAt: Date.now() + SOCIAL_TTL_MS,
        });
        // S7 / plan 5.5 — a sub-agent's return is neutral stone: the caption
        // names who came back to whom (`RETURNED — Review → Prime`) and claims
        // no success; the execution tree owns whether the work was done.
        const child = this.world?.agents?.get?.(event?.childId)
            || this.scenes.find(scene => scene.kind === 'departure' && scene.agentId === event?.childId)
            || null;
        const parent = this.world?.agents?.get?.(event?.parentId) || null;
        const childName = child ? (child.label || displayName(child)) : '';
        if (!childName || !parent) return;
        this._queueBanner({
            kind: 'return-banner',
            agentId: parent.id,
            building: agentBuilding(parent) || 'command',
            label: `${childName} → ${displayName(parent)}`.slice(0, 42),
        });
    }

    _onTeamJoined(event) {
        this._addScene({
            type: 'social',
            kind: 'team-huddle',
            agentId: event?.agentId,
            teamName: event?.teamName,
            building: 'command',
            label: event?.teamName || 'Team',
            startedAt: Date.now(),
            expiresAt: Date.now() + SOCIAL_TTL_MS,
        });
    }

    _onChatStarted(event) {
        this._addScene({
            type: 'social',
            kind: 'handoff',
            agentId: event?.aId,
            targetAgentId: event?.bId,
            building: 'command',
            label: 'handoff',
            startedAt: Date.now(),
            expiresAt: Date.now() + SOCIAL_TTL_MS,
        });
    }

    _onHarborUpdated(repos = []) {
        const failing = (Array.isArray(repos) ? repos : [])
            .filter(repo => Number(repo?.failedPushes || 0) > 0)
            .sort((a, b) => (Number(b.latestFailureAt) || 0) - (Number(a.latestFailureAt) || 0));
        const latest = failing[0];
        if (!latest) return;
        const label = latest.failureStatus === 'rejected' ? 'Push rejected' : 'Push failed';
        this._touchBuildingSignal('harbor', {
            reason: 'failed-push',
            label,
            intensity: 0.9,
        });
        // One scene per failing agent (the signature dedupes repeats); an
        // agentless failure names its repo instead of "someone".
        this._addScene({
            type: 'incident',
            kind: 'failed-push',
            building: 'watchtower',
            label,
            agentId: latest.agentId || null,
            subject: latest.project ? shortProjectName(latest.project, '') : '',
            intensity: 0.9,
            startedAt: Date.now(),
            expiresAt: Date.now() + INCIDENT_TTL_MS,
        });
    }

    // FP-2 — presence is state, not a timer: only an entry outliving
    // BUILDING_SIGNAL_TTL_MS (pruned by the next update) changes what the
    // village shows on its own.
    presenceExpiryDue(now = Date.now()) {
        for (const entry of this.buildingPresence.values()) {
            if (now - (Number(entry.updatedAt) || 0) > BUILDING_SIGNAL_TTL_MS) return true;
        }
        return false;
    }

    _onBuildingPresence(payload) {
        this.buildingPresence.clear();
        for (const [type, entry] of Object.entries(payload || {})) {
            if (!entry) continue;
            this.buildingPresence.set(normalizeBuildingType(type), {
                ...entry,
                updatedAt: Date.now(),
            });
        }
    }

    _addScene(scene) {
        if (!scene) return;
        const now = Date.now();
        const normalized = {
            ...scene,
            id: scene.id || sceneId(scene.type || 'scene', scene),
            startedAt: scene.startedAt || now,
            expiresAt: scene.expiresAt || now + SOCIAL_TTL_MS,
        };
        const signature = `${normalized.type}:${normalized.kind}:${normalized.agentId || ''}:${normalized.targetAgentId || ''}:${normalized.building || ''}:${normalized.label || ''}`;
        if (this._lastSceneSignatures.has(signature)) {
            const existing = this.scenes.find(item => (
                `${item.type}:${item.kind}:${item.agentId || ''}:${item.targetAgentId || ''}:${item.building || ''}:${item.label || ''}` === signature
            ));
            if (existing) {
                existing.expiresAt = Math.max(existing.expiresAt || 0, normalized.expiresAt || 0);
                existing.intensity = Math.max(existing.intensity || 0, normalized.intensity || 0);
                return;
            }
        }
        this._lastSceneSignatures.add(signature);
        this.scenes.push(normalized);
        // A new failure reaches the chapter and the signals on the next frame.
        if (normalized.type === 'incident') this._scanDirty = true;
        while (this.scenes.length > SCENE_LIMIT) {
            let removeAt = 0;
            for (let index = 1; index < this.scenes.length; index++) {
                if (this._sceneSalience(this.scenes[index]) < this._sceneSalience(this.scenes[removeAt])) {
                    removeAt = index;
                }
            }
            this.scenes.splice(removeAt, 1);
            this._sceneDropCount += 1;
        }
        eventBus.emit('village:scene', normalized);
    }

    _sceneSalience(scene) {
        if (scene?.type === 'incident') return 3;
        if (scene?.type === 'release') return 1;
        return 2;
    }

    _touchBuildingSignal(type, patch = {}) {
        const building = normalizeBuildingType(type);
        if (!building) return;
        const current = this.buildingPresence.get(building) || {};
        this.buildingPresence.set(building, {
            ...current,
            ...patch,
            tier: patch.tier || current.tier || (patch.intensity > 0.65 ? 'busy' : 'active'),
            updatedAt: Date.now(),
        });
    }

    _sampleReplay(renderer, now) {
        if (!renderer?.agentSprites?.size) return;
        if (now - this._lastReplaySampleAt < REPLAY_SAMPLE_INTERVAL_MS) return;
        this._lastReplaySampleAt = now;
        const points = [];
        for (const sprite of renderer.agentSprites.values()) {
            const agent = sprite?.agent;
            if (!agent?.id) continue;
            points.push({
                id: agent.id,
                provider: agent.provider || '',
                status: agent.status || '',
                teamName: agent.teamName || null,
                tool: compactToolName(agent.currentTool),
                x: Number(sprite.x) || 0,
                y: Number(sprite.y) || 0,
            });
            if (points.length >= MAX_REPLAY_AGENTS) break;
        }
        if (points.length) this.replaySamples.push({ ts: now, points });
        this._pruneReplay(now);
    }

    _prune(now) {
        this._pruneReplay(now);
        if (this.quotaResetsAt !== null && now >= this.quotaResetsAt) this.quotaScene = null;
        for (const [id, entry] of this._recoveries) {
            if (now - (entry.recoveredAt || 0) > RECOVERY_TTL_MS) this._recoveries.delete(id);
        }
        this.scenes = this.scenes.filter(scene => (scene.expiresAt || 0) > now);
        this.toolEvents = this.toolEvents.filter(event => now - (Number(event.ts) || 0) <= BUILDING_SIGNAL_TTL_MS);
        for (const [type, entry] of this.buildingPresence.entries()) {
            if (now - (Number(entry.updatedAt) || 0) > BUILDING_SIGNAL_TTL_MS) {
                this.buildingPresence.delete(type);
                this._scanDirty = true;
            }
        }
        if (this._lastSceneSignatures.size > SCENE_LIMIT * 2) {
            this._lastSceneSignatures = new Set(this.scenes.map(scene => (
                `${scene.type}:${scene.kind}:${scene.agentId || ''}:${scene.targetAgentId || ''}:${scene.building || ''}:${scene.label || ''}`
            )));
        }
    }

    _pruneReplay(now) {
        while (this.replaySamples.length && now - this.replaySamples[0].ts > REPLAY_RETENTION_MS) {
            this.replaySamples.shift();
        }
    }

    _recentReplaySamples(now) {
        return this.replaySamples.filter(sample => now - sample.ts <= REPLAY_RETENTION_MS);
    }

    _replayAgentCount(samples = []) {
        const ids = new Set();
        for (const sample of samples) {
            for (const point of sample.points || []) {
                if (point?.id) ids.add(point.id);
            }
        }
        return ids.size;
    }

    _agentSnapshots(renderer, byId) {
        const out = [];
        const sprites = renderer?.agentSprites?.values ? renderer.agentSprites.values() : [];
        for (const sprite of sprites) {
            const agent = sprite?.agent;
            if (!agent?.id) continue;
            const snapshot = {
                id: agent.id,
                name: displayName(agent),
                provider: agent.provider || '',
                status: agent.status || '',
                teamName: agent.teamName || null,
                parentSessionId: agent.parentSessionId || null,
                currentTool: compactToolName(agent.currentTool),
                lastSessionActivity: agent.lastSessionActivity,
                lastActive: agent.lastActive,
                awaitingSince: agent.awaitingSince || agent.lastSessionActivity || null,
                building: agentBuilding(agent) || null,
                x: Number(sprite.x) || 0,
                y: Number(sprite.y) || 0,
                moving: Boolean(sprite.moving),
            };
            byId?.set(agent.id, snapshot);
            out.push(snapshot);
        }
        return out;
    }

    _handoffScenes(byId, now, sprites) {
        const out = [];
        for (const scene of this.scenes) {
            if (scene.type !== 'social' || (scene.kind !== 'handoff' && scene.kind !== 'summon' && scene.kind !== 'return')) continue;
            const from = byId.get(scene.agentId || scene.parentId);
            const to = byId.get(scene.targetAgentId || scene.childId);
            if (!from && !to) continue;
            if (scene.kind === 'summon') {
                const parent = sprites?.get(scene.parentId), child = sprites?.get(scene.childId);
                if (!from || !to || !presentWorker(parent) || !presentWorker(child)
                    || parent.agent.id !== scene.parentId || child.agent.id !== scene.childId
                    || !this.world?.agents?.has(scene.parentId) || !this.world.agents.has(scene.childId)
                    || child.agent.parentSessionId !== parent.agent.id || child.agent.status !== AgentStatus.WORKING
                    || child.chatPartner || child.chatting || child.visitRole || child.agent.subagentKind === 'mcp'
                    || child.agent.isAdvisor || child._lowZoomImpostor || now < scene.startedAt) continue;
                const parentY = parent._visualAnchorY?.() ?? parent.y;
                const childY = child._visualAnchorY?.() ?? child.y;
                if (Math.abs(parent.x - child.x) < 24 && Math.abs(parentY - childY) < 44) continue;
                // The dispatch comet owns the hidden body. Once visible, use
                // its actual lifted shoulder and free hand, even mid-stride.
                const box = child._bodyBox || { left: -16, right: 16, top: -56, bottom: 0 };
                const facing = /w$/.test(DIRECTIONS[child.direction]) ? -1 : 1;
                const lantern = child.moving && child.lanternCarried;
                if (lantern && child.carriedArtifact) continue;
                const side = lantern ? -facing : facing;
                const handX = child.x + box.left + (box.right - box.left) * (0.5 + side * 0.24);
                const handY = childY + box.top + (box.bottom - box.top) * 0.62;
                out.push({
                    ...scene, progress: sceneProgress(scene, now),
                    from: { id: from.id, label: from.name, x: parent.x, y: parentY },
                    to: { id: to.id, label: to.name, x: child.x, y: childY },
                    letter: { x: handX, y: handY },
                });
                continue;
            }
            out.push({
                ...scene,
                progress: sceneProgress(scene, now),
                from: from ? { id: from.id, x: from.x, y: from.y, label: from.name } : null,
                to: to ? { id: to.id, x: to.x, y: to.y, label: to.name } : null,
            });
        }
        return out.slice(-8);
    }

    _incidentScenes(agents, now, byId = new Map(agents.map(agent => [agent.id, agent]))) {
        const out = [];
        const explicitKeys = new Set();
        for (const scene of this.scenes) {
            if (scene.type !== 'incident') continue;
            const agent = byId.get(scene.agentId);
            const building = this._buildingFor(scene.building);
            if (scene.agentId && scene.kind) explicitKeys.add(`${scene.agentId}:${scene.kind}`);
            out.push({
                ...scene,
                progress: sceneProgress(scene, now),
                agent: agent ? { id: agent.id, x: agent.x, y: agent.y, label: agent.name } : null,
                center: building ? buildingCenterToWorld(building) : null,
            });
        }
        for (const agent of agents) {
            if (!agent?.id || !isIncidentStatus(agent.status)) continue;
            const key = `${agent.id}:${agent.status}`;
            if (explicitKeys.has(key)) continue;
            const buildingType = agent.building || agentBuilding(agent) || 'command';
            const building = this._buildingFor(buildingType);
            // The session's own activity time, so the scene id holds while the
            // incident stands; `lastActive` is restamped by every message (VB-14).
            const startedAt = Number(agent.lastSessionActivity || agent.lastActive || agent.awaitingSince || now);
            out.push({
                id: sceneId('incident-live', { agentId: agent.id, kind: agent.status, ts: startedAt }),
                type: 'incident',
                kind: agent.status,
                agentId: agent.id,
                building: buildingType,
                label: incidentLabel(agent.status),
                intensity: agent.status === AgentStatus.ERRORED ? 0.88 : 0.68,
                synthetic: true,
                startedAt,
                expiresAt: now + INCIDENT_TTL_MS,
                progress: 0.25,
                agent: { id: agent.id, x: agent.x, y: agent.y, label: agent.name },
                center: building ? buildingCenterToWorld(building) : null,
            });
        }
        if (this.quotaScene) {
            const mine = this._buildingFor('mine');
            out.push({ ...this.quotaScene, center: mine ? buildingCenterToWorld(mine) : null });
        }
        return out.slice(-MAX_INCIDENTS);
    }

    // #40 — short-lived relief cues for agents that just left an incident
    // state. The overlay reads `progress` (0→1 over RECOVERY_TTL_MS) to fade a
    // green straighten-and-spark beat at the agent's current position.
    _recoveryScenes(byId, now) {
        if (!this._recoveries.size) return [];
        const out = [];
        for (const [id, entry] of this._recoveries) {
            const age = now - (entry.recoveredAt || now);
            if (age > RECOVERY_TTL_MS) continue;
            const agent = byId.get(id);
            if (!agent) continue;
            out.push({
                agentId: id,
                progress: clamp(age / RECOVERY_TTL_MS),
                center: { x: agent.x, y: agent.y },
            });
        }
        return out;
    }

    _lifecycleScenes(byId, now) {
        const out = [];
        for (const scene of this.scenes) {
            if (scene.type !== 'lifecycle') continue;
            const agent = byId.get(scene.agentId);
            const center = agent
                ? { x: agent.x, y: agent.y }
                : scene.lastTile
                    ? buildingCenterToWorld({ position: scene.lastTile, width: 1, height: 1 })
                    : null;
            out.push({
                ...scene,
                progress: sceneProgress(scene, now),
                center,
            });
        }
        return out.slice(-8);
    }

    _buildingSignals(agents, now) {
        const counts = new Map();
        for (const agent of agents) {
            const building = agent.building;
            if (!building) continue;
            const entry = counts.get(building) || { occupied: 0, working: 0, waiting: 0, errored: 0 };
            entry.occupied += 1;
            if (agent.status === AgentStatus.WORKING) entry.working += 1;
            else if (agent.status === AgentStatus.WAITING || agent.status === AgentStatus.WAITING_ON_USER) entry.waiting += 1;
            else if (agent.status === AgentStatus.ERRORED || agent.status === AgentStatus.RATE_LIMITED) entry.errored += 1;
            counts.set(building, entry);
        }

        const out = [];
        const types = new Set([...this.buildingPresence.keys(), ...counts.keys()]);
        for (const type of types) {
            const building = this._buildingFor(type);
            if (!building) continue;
            const presence = this.buildingPresence.get(type) || {};
            const count = counts.get(type) || {};
            const recentTools = this.toolEvents
                .filter(event => event.building === type && now - (Number(event.ts) || 0) <= 25_000)
                .slice(-4);
            const heat = clamp(
                (presence.recencyScore || 0) * 0.52
                + (count.working || 0) * 0.14
                + (count.errored || 0) * 0.22
                + recentTools.length * 0.08
                + (presence.intensity || 0) * 0.36,
                0,
                1,
            );
            if (heat <= 0.05 && !recentTools.length) continue;
            out.push({
                type,
                label: this._buildingSignalLabel(type, presence, count, recentTools),
                reason: presence.reason || recentTools.at(-1)?.reason || null,
                tier: presence.tier || (heat > 0.66 ? 'busy' : heat > 0.28 ? 'active' : 'dormant'),
                heat,
                counts: count,
                recentTools: recentTools.map(event => ({
                    agentId: event.agentId,
                    label: event.label || compactToolName(event.tool),
                    reason: event.reason || null,
                    ts: event.ts,
                })),
                center: buildingCenterToWorld(building),
                updatedAt: presence.updatedAt || now,
            });
        }
        return out.sort((a, b) => b.heat - a.heat).slice(0, 12);
    }

    _routesTo(type, center, agents, limit) {
        const routes = [];
        for (const agent of agents) {
            if (agent.building !== type) continue;
            routes.push({
                agentId: agent.id,
                label: agent.name,
                status: agent.status,
                from: { x: agent.x, y: agent.y },
                to: center,
            });
            if (routes.length >= limit) break;
        }
        return routes;
    }

    _selectedBuildingSignal(agents, buildingSignals) {
        if (!this.selectedBuilding?.type) return null;
        const type = normalizeBuildingType(this.selectedBuilding.type);
        const building = this._buildingFor(type) || this.selectedBuilding;
        const center = buildingCenterToWorld(building);
        const signal = buildingSignals.find(entry => entry.type === type) || {
            type,
            label: this.selectedBuilding.shortLabel || this.selectedBuilding.label || type,
            heat: 0.35,
            counts: {},
            recentTools: [],
            center,
        };
        const routes = this._routesTo(type, center, agents, MAX_SELECTED_ROUTES);
        return {
            ...signal,
            selected: true,
            routes,
            center,
        };
    }

    _hoverBuildingSignal(agents, buildingSignals) {
        if (!this.hoveredBuilding?.type) return null;
        const type = normalizeBuildingType(this.hoveredBuilding.type);
        if (!type) return null;
        if (this.selectedBuilding?.type && normalizeBuildingType(this.selectedBuilding.type) === type) return null;
        const building = this._buildingFor(type) || this.hoveredBuilding;
        const center = buildingCenterToWorld(building);
        const signal = buildingSignals.find(entry => entry.type === type) || {
            type,
            label: this.hoveredBuilding.shortLabel || this.hoveredBuilding.label || type,
            heat: 0.22,
            counts: {},
            recentTools: [],
            center,
        };
        const routes = this._routesTo(type, center, agents, MAX_HOVER_ROUTES);
        return {
            ...signal,
            hover: true,
            heat: Math.max(0.28, Math.min(0.58, signal.heat || 0.28)),
            routes,
            center,
        };
    }

    _releaseScene(now, byId) {
        const scene = this.scenes.findLast(item => item.type === 'release');
        if (!scene) return null;
        const agent = scene.agentId ? byId.get(scene.agentId) : null;
        const building = this._buildingFor(scene.building || 'harbor');
        return {
            ...scene,
            progress: sceneProgress(scene, now),
            center: agent
                ? { x: agent.x, y: agent.y }
                : building ? buildingCenterToWorld(building) : null,
        };
    }

    _buildingFor(type) {
        const normalized = normalizeBuildingType(type);
        if (!normalized || !this.world?.buildings?.get) return null;
        return this.world.buildings.get(normalized) || null;
    }

    _buildingSignalLabel(type, presence, count, recentTools) {
        if (presence?.label) return presence.label;
        if ((count?.errored || 0) > 0) return 'Needs attention';
        if (type === 'mine' && this.quotaScene) return 'Low reserves';
        if (type === 'watchtower' && this.harborState?.hasFailedPush) return 'Alert lit';
        if ((count?.waiting || 0) > 0) return 'Queue forming';
        if (recentTools.length) return recentTools.at(-1)?.label || 'Tool work';
        if ((count?.working || 0) > 1) return 'Busy';
        return 'Active';
    }

    _statsForSnapshot(snapshot) {
        const replayPoints = (snapshot.replaySamples || []).reduce((sum, sample) => (
            sum + (Array.isArray(sample.points) ? sample.points.length : 0)
        ), 0);
        return {
            activeScenes: snapshot.activeSceneCount || 0,
            sceneDrops: this._sceneDropCount,
            buildingSignals: snapshot.buildingSignals?.length || 0,
            hoverPreview: snapshot.hoverBuildingSignal ? 1 : 0,
            selectedRoutes: snapshot.selectedBuildingSignal?.routes?.length || 0,
            replaySamples: snapshot.replaySamples?.length || 0,
            replayPoints,
            replayAgents: snapshot.replayAgentCount || 0,
            replayActive: Boolean(snapshot.replayActive),
            handoffs: snapshot.handoffs?.length || 0,
            incidents: snapshot.incidents?.length || 0,
        };
    }

    _quotaRatio(quota) {
        return clamp(quota?.fiveHour ?? quota?.fiveHourRatio ?? quota?.usageRatio ?? 0, 0, 1);
    }
}

// #47 — translate a `village:director` snapshot into normalized narrative
// entries for the Activity Panel chronicle ribbon. Each entry is
// `{ id, kind, label, ts }`; `id` is stable per scene so the panel can dedupe
// across the 650ms snapshot cadence. Phrasing lives here, in the director's
// own module, so the panel only buffers and renders.
function narrativeLabelPair(label) {
    const text = String(label || '').trim();
    return text || 'someone';
}

export function narrativeFeedEntries(snapshot) {
    if (!snapshot) return [];
    const out = [];

    const release = snapshot.releaseParade;
    if (release?.label && release.kind === 'parade') {
        out.push({
            id: release.id || `parade:${release.label}`,
            kind: 'parade',
            label: `Parade — ${narrativeLabelPair(release.label)} sets sail`,
            ts: Number(release.startedAt) || snapshot.now || Date.now(),
        });
    }

    for (const scene of snapshot.handoffs || []) {
        if (scene.kind !== 'handoff' || scene.label === 'wait' || scene.label === 'close') continue;
        const from = narrativeLabelPair(scene.from?.label);
        const to = narrativeLabelPair(scene.to?.label);
        out.push({
            id: scene.id || `handoff:${scene.agentId || from}:${to}`,
            kind: 'handoff',
            label: `Handoff — ${from} → ${to}`,
            ts: Number(scene.startedAt) || snapshot.now || Date.now(),
        });
    }

    for (const scene of snapshot.incidents || []) {
        const who = narrativeLabelPair(scene.agent?.label || scene.subject);
        const what = scene.kind === 'failed-push' ? (scene.label || 'Push failed') : incidentLabel(scene.kind);
        out.push({
            id: scene.id || `incident:${scene.agentId}:${scene.kind}`,
            kind: 'incident',
            label: `${what} — ${who}`,
            ts: Number(scene.startedAt) || snapshot.now || Date.now(),
        });
    }

    for (const scene of snapshot.lifecycle || []) {
        if (scene.kind !== 'arrival' && scene.kind !== 'departure') continue;
        const who = narrativeLabelPair(scene.label);
        out.push({
            id: scene.id || `${scene.kind}:${scene.agentId}`,
            kind: scene.kind,
            label: scene.kind === 'arrival' ? `Arrival — ${who}` : `Departure — ${who}`,
            ts: Number(scene.startedAt) || snapshot.now || Date.now(),
        });
    }

    return out;
}

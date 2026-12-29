import { normalizeBuildingType } from '../../config/buildings.js';
import { MAP_SIZE } from '../../config/constants.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { buildingCenterToWorld, tileToWorld } from './Projection.js';

// Shared point-cloud to world-box builder used by World framing and CameraDirector.
export function worldBoxForPoints(points, pad = 0) {
    const finite = (points || []).filter(point => Number.isFinite(point?.x) && Number.isFinite(point?.y));
    if (!finite.length) return null;
    const xs = finite.map(point => point.x);
    const ys = finite.map(point => point.y);
    return {
        minX: Math.min(...xs) - pad,
        minY: Math.min(...ys) - pad,
        maxX: Math.max(...xs) + pad,
        maxY: Math.max(...ys) + pad,
    };
}

// Camera framing subject selection and pose commands installed onto
// IsometricRenderer.prototype.
export const framingSubjects = {
    frameWorldAgent(id) {
        const sprite = this.agentSprites.get(id);
        if (!sprite || sprite.agent?.isDeparted) return false;
        if (isAttentionStatus(sprite.agent?.status) && this.cameraDirector?.frameAttention([sprite])) return true;
        this.camera.noteUserInput?.();
        return this.camera.glideToWorld(
            { minX: sprite.x, maxX: sprite.x, minY: sprite.y - 60, maxY: sprite.y },
            { owner: 'user', maxZoom: this.camera.shotTier?.('medium') || 2, userAdjustedOnComplete: true },
        );
    },

    setCameraPose({ x, y, camX, camY, zoom } = {}) {
        if (!this.camera) return false;
        // An explicit pose (scenario metadata, capture tooling) ends any glide
        // in flight, such as the opening shot, instead of being overwritten.
        this.camera.abortDirectorGlide?.();
        const nextZoom = Number(zoom);
        if (Number.isFinite(nextZoom) && nextZoom > 0) {
            this.camera.zoom = this.camera.resolveRestingZoom?.(nextZoom)
                ?? Math.max(this.camera.minZoom || 1, Math.min(this.camera.maxZoom || 3, nextZoom));
            this.camera._zoomAnimation = null;
        }

        const centerX = Number.isFinite(Number(x)) ? Number(x) : Number(camX);
        const centerY = Number.isFinite(Number(y)) ? Number(y) : Number(camY);
        if (Number.isFinite(centerX) && Number.isFinite(centerY)) {
            const viewportWidth = this.camera.canvas?._claudeVilleCssWidth
                || this.camera.canvas?.clientWidth
                || this.camera.canvas?.width
                || 0;
            const viewportHeight = this.camera.canvas?._claudeVilleCssHeight
                || this.camera.canvas?.clientHeight
                || this.camera.canvas?.height
                || 0;
            this.camera.stopFollow?.();
            this.camera.x = -centerX + viewportWidth / (2 * this.camera.zoom);
            this.camera.y = -centerY + viewportHeight / (2 * this.camera.zoom);
        }

        this.camera._clampToBounds?.();
        if (this._worldModeActive) this._startLoop();
        return {
            x: this.camera.x,
            y: this.camera.y,
            zoom: this.camera.zoom,
        };
    },

    _cameraAgentFrameWeight(sprite) {
        const agent = sprite?.agent;
        if (!agent) return 0;
        let weight = isAttentionStatus(agent.status) ? 4 : 0;
        if (agent.status === AgentStatus.WAITING) weight = 3;
        if (agent.status === AgentStatus.WORKING) weight = 2;
        if (sprite?.moving) weight += 1;
        if (agent.currentTool) weight += 1;
        return weight;
    },

    _agentBuildingFramePoint(agent) {
        const type = normalizeBuildingType(
            agent?.targetBuildingType
            || agent?.lastKnownBuildingType
            || agent?.buildingType
            || agent?.building,
        );
        if (!type) return null;
        const building = this.world?.buildings?.get?.(type);
        const center = building ? buildingCenterToWorld(building) : null;
        return Number.isFinite(center?.x) && Number.isFinite(center?.y) ? center : null;
    },

    _worldBoxForCameraPoints(points) {
        return worldBoxForPoints(points, 0);
    },

    _contentFrameBox() {
        const activePoints = [];
        const settledAgentPoints = [];
        const snapshot = this.villageDirector?.getSnapshot?.() || null;
        for (const cohort of snapshot?.workCohorts || []) {
            if (Number.isFinite(cohort?.center?.x) && Number.isFinite(cohort?.center?.y)) {
                activePoints.push({ x: cohort.center.x, y: cohort.center.y });
            }
        }
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || this._isGateTransit(sprite, 'departure')) {
                continue;
            }
            const enteringAtGate = Boolean(sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'arrival'));
            const hasPoint = Number.isFinite(sprite.x) && Number.isFinite(sprite.y);
            if (hasPoint && !enteringAtGate) {
                settledAgentPoints.push({ x: sprite.x, y: sprite.y });
            }
            if (this._cameraAgentFrameWeight(sprite) > 0) {
                const buildingPoint = this._agentBuildingFramePoint(sprite.agent);
                if (buildingPoint) activePoints.push(buildingPoint);
                if (hasPoint && !enteringAtGate) activePoints.push({ x: sprite.x, y: sprite.y });
            }
        }

        const hotBuildingPoints = [];
        const buildingSignals = snapshot?.buildingSignals || [];
        for (const signal of buildingSignals.slice(0, 3)) {
            if ((Number(signal?.heat) || 0) < 0.18) continue;
            if (Number.isFinite(signal?.center?.x) && Number.isFinite(signal?.center?.y)) {
                hotBuildingPoints.push({ x: signal.center.x, y: signal.center.y });
            }
        }

        if (activePoints.length) {
            return this._worldBoxForCameraPoints([...activePoints, ...hotBuildingPoints.slice(0, 2)]);
        }
        if (hotBuildingPoints.length) return this._worldBoxForCameraPoints(hotBuildingPoints);
        if (settledAgentPoints.length) return this._worldBoxForCameraPoints(settledAgentPoints);

        const buildingPoints = [];
        if (this.world?.buildings) {
            for (const building of this.world.buildings.values()) {
                const center = buildingCenterToWorld(building);
                if (Number.isFinite(center?.x) && Number.isFinite(center?.y)) {
                    buildingPoints.push(center);
                }
            }
        }
        return this._worldBoxForCameraPoints(buildingPoints);
    },

    // Densest active district cluster sized to fit the medium shot scale (z2 at
    // 1920 × 1080 and 1440 × 900) for the opening establishing shot. Excludes
    // walkers entering at the gate or Portal so live boots never drift SW.
    _openingContentFrameBox() {
        const snapshot = this.villageDirector?.getSnapshot?.() || null;
        const clusters = new Map();
        const addCluster = (key, center, weight, extraPoint = null) => {
            if (!Number.isFinite(center?.x) || !Number.isFinite(center?.y)) return;
            const entry = clusters.get(key) || { key, center: { x: center.x, y: center.y }, weight: 0, points: [] };
            entry.weight += weight;
            if (extraPoint && Number.isFinite(extraPoint.x) && Number.isFinite(extraPoint.y)) {
                entry.points.push(extraPoint);
            }
            clusters.set(key, entry);
        };

        for (const cohort of snapshot?.workCohorts || []) {
            if (!cohort?.type || !cohort?.center) continue;
            const weight = (Number(cohort.working) || 0) * 3 + (Number(cohort.waiting) || 0) * 2 + (Number(cohort.total) || 0);
            addCluster(`b:${cohort.type}`, cohort.center, Math.max(1, weight));
        }
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || this._isGateTransit(sprite, 'departure')) {
                continue;
            }
            const weight = this._cameraAgentFrameWeight(sprite);
            if (!(weight > 0)) continue;
            const enteringAtGate = Boolean(sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'arrival'));
            const point = !enteringAtGate && Number.isFinite(sprite.x) && Number.isFinite(sprite.y)
                ? { x: sprite.x, y: sprite.y }
                : null;
            const bType = normalizeBuildingType(
                sprite.agent?.targetBuildingType
                || sprite.agent?.lastKnownBuildingType
                || sprite.agent?.buildingType
                || sprite.agent?.building,
            );
            const buildingPoint = this._agentBuildingFramePoint(sprite.agent);
            if (bType && buildingPoint) {
                addCluster(`b:${bType}`, buildingPoint, weight, point);
            } else if (point) {
                addCluster(`a:${sprite.agent?.id || clusters.size}`, point, weight, point);
            }
        }
        for (const signal of (snapshot?.buildingSignals || []).slice(0, 3)) {
            if ((Number(signal?.heat) || 0) < 0.18 || !signal?.type || !signal?.center) continue;
            addCluster(`b:${signal.type}`, signal.center, Number(signal.heat) || 0.2);
        }

        const ranked = [...clusters.values()].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
        if (!ranked.length) return this._contentFrameBox();

        const camera = this.camera;
        const w = camera?._viewportWidth?.() || 0;
        const h = camera?._viewportHeight?.() || 0;
        const mediumZoom = camera?.shotZoom?.('medium') || camera?.tierZoom?.(2) || 2;
        const padPx = 96;
        const maxW = w > 0 ? Math.max(160, (w - padPx * 2) / mediumZoom) : Infinity;
        const maxH = h > 0 ? Math.max(160, (h - padPx * 2) / mediumZoom) : Infinity;

        const lead = ranked[0];
        const box = {
            minX: lead.center.x - 40,
            maxX: lead.center.x + 40,
            minY: lead.center.y - 60,
            maxY: lead.center.y + 40,
        };
        const tryMerge = (pt, rx = 40, ryUp = 60, ryDown = 40) => {
            const minX = Math.min(box.minX, pt.x - rx);
            const maxX = Math.max(box.maxX, pt.x + rx);
            const minY = Math.min(box.minY, pt.y - ryUp);
            const maxY = Math.max(box.maxY, pt.y + ryDown);
            if ((maxX - minX) <= maxW && (maxY - minY) <= maxH) {
                box.minX = minX;
                box.maxX = maxX;
                box.minY = minY;
                box.maxY = maxY;
                return true;
            }
            return false;
        };
        for (const pt of lead.points) tryMerge(pt, 20, 76, 6);
        for (const cluster of ranked.slice(1)) {
            if (tryMerge(cluster.center)) {
                for (const pt of cluster.points) tryMerge(pt, 20, 76, 6);
            }
        }
        return box;
    },

    // Frame the camera on live work first (fallback: hot buildings, all agents,
    // building centers, then map core) so ClaudeVille opens on the village story
    // rather than a diluted all-sprite overview.
    frameContent({ explicit = false } = {}) {
        if (!this.camera) return;
        if (!explicit && this.cameraDirector?.frameVillage?.(this.agentSprites, this.gateTransits, {
            opening: !this._didEstablishingShot,
            island: this._fullIslandWorldBox(),
            pendingBox: () => this._openingContentFrameBox(),
        })) {
            this._didEstablishingShot = true;
            return;
        }
        const targetBox = this._contentFrameBox();
        if (!targetBox) {
            this.camera.centerOnMap();
            this.camera._userAdjusted = false;
            return;
        }

        // #45/8.3 — the first World paint opens on the whole island. The flag
        // is set only when the shot actually starts (5.7), so a failed attempt
        // (e.g. missing viewport) retries on the next re-frame.
        if (!this._didEstablishingShot && this.playOpeningShot({ targetBox: this._openingContentFrameBox() })) return;

        // 5.7/8.1/4.1 — later re-frames (relayout, the F key) glide in the
        // director vocabulary and settle on the default frame tier (3, or the
        // closest rung that fits, DPR-2 half rungs included), land-weighted
        // (4.2); a box spanning most of the island widens to the survey shot
        // (`scales.survey`, z1 on the DPR-1 ultrawide) instead of being cropped.
        const maxZoom = this.camera.defaultFrameTier;
        const minZoom = this.camera.frameTierFloorForBox(targetBox);
        if (this.camera.glideToWorld(targetBox, { owner: 'system', maxZoom, minZoom })) return;
        this.camera.fitToWorldBox(targetBox, { maxZoom, minZoom });
        this.camera._userAdjusted = false;
    },

    // 8.3 — the opening shot: whole island at the survey tier, hold, then one
    // move onto the content box or an authored pose (scenario metadata). Never
    // fights a follow that already owns the frame.
    playOpeningShot({ targetBox = null, targetPose = null } = {}) {
        if (this._didEstablishingShot || !this.camera || this.camera.followTarget) return false;
        const started = this.camera.establishingShot(this._fullIslandWorldBox(), { targetBox, targetPose });
        if (started) this._didEstablishingShot = true;
        return started;
    },

    // #45 — the full island's axis-aligned world box, framing the whole iso
    // diamond for the opening overview hold.
    _fullIslandWorldBox() {
        const corners = [
            tileToWorld(0, 0),
            tileToWorld(MAP_SIZE, 0),
            tileToWorld(MAP_SIZE, MAP_SIZE),
            tileToWorld(0, MAP_SIZE),
        ];
        const xs = corners.map(c => c.x);
        const ys = corners.map(c => c.y);
        return {
            minX: Math.min(...xs),
            maxX: Math.max(...xs),
            minY: Math.min(...ys),
            maxY: Math.max(...ys),
        };
    },
};

import { eventBus } from '../../domain/events/DomainEvent.js';
import { getReservedRects } from '../shared/ReservedRects.js';
import { HarborFleetCard, isInFleetCard } from '../shared/HarborFleetCard.js';
import { QuotaLedgerCard, buildQuotaLedgerModel, isInQuotaLedgerCard } from '../shared/QuotaLedgerCard.js';
import { WorldHoverPlate, villagerHoverLine } from '../shared/WorldHoverPlate.js';
import { dialogueSourceLabel } from '../../config/dialogue.js';
import { emitAgentSelected } from '../shared/AgentSelection.js';
import { overlayOpen, shortcutBlocked } from '../shared/ShortcutGuard.js';
import { BUILDING_EVENTS } from '../../domain/events/DomainEvent.js';
import { worldToTile, pickSurfaceAtWorld } from './Projection.js';
import { attentionAgentAt } from './AttentionPlates.js';

// XP-4 — the hover plate re-reads a still pointer's target at this cadence,
// and keeps this many CSS px clear round a point hit with no drawn bounds.
const HOVER_PLATE_RESAMPLE_MS = 100;

const HOVER_PLATE_POINTER_PAD = 24;

// Phase 3.3 — a pinned fleet card showing a hull under way re-reads its
// voyage progress (elapsed / remaining) once a second.
const FLEET_CARD_VOYAGE_REFRESH_MS = 1000;

const KEYBOARD_PAN_STEP = 90;

function inputRect(renderer, canvas = renderer.canvas) {
    return renderer._worldInputRect ??= canvas.getBoundingClientRect();
}

function pickList(renderer) {
    // Prefer the last rendered depth-sorted drawables so hit-testing matches
    // DrawablePass paint order (adjusted depth and equal-Y stable tie-breaks).
    const drawables = renderer._drawables;
    if (Array.isArray(drawables) && drawables.length > 0) {
        const agents = renderer._pickAgentList || (renderer._pickAgentList = []);
        agents.length = 0;
        for (let i = 0; i < drawables.length; i++) {
            const drawable = drawables[i];
            if (drawable?.kind === 'agent' && drawable.payload) agents.push(drawable.payload);
        }
        if (agents.length > 0) return agents;
    }
    if (Array.isArray(renderer._sortedSprites) && renderer._sortedSprites.length > 0) return renderer._sortedSprites;
    if (Array.isArray(renderer._visibleSortedSprites) && renderer._visibleSortedSprites.length > 0) return renderer._visibleSortedSprites;
    // Before first paint or on a standalone input host: sort ascending by Y so
    // reverse iteration checks front-most sprites first.
    const sprites = renderer.agentSprites ? [...renderer.agentSprites.values()] : [];
    if (sprites.length > 1) sprites.sort((a, b) => (a?.y ?? 0) - (b?.y ?? 0));
    return sprites;
}

export function isSelectableSprite(renderer, sprite) {
    return Boolean(sprite && !sprite._archiveAnim && !renderer._isGateTransit(sprite, 'departure'));
}

// Pick in reverse paint order, including the renderer's tie-break for equal Y.
// A sprite can be removed between the last paint and a pointer event.
function agentAt(renderer, worldX, worldY, surface) {
    const visible = pickList(renderer);
    for (let i = visible.length - 1; i >= 0; i--) {
        const sprite = visible[i];
        if (!isSelectableSprite(renderer, sprite)) continue;
        if (sprite.hitTest(worldX, worldY) && renderer.agentSprites.get(sprite.agent.id) === sprite
            && !surfaceHidesBody(surface, sprite)) return sprite;
    }
    return null;
}

export const worldInput = {
    _bindWorldInput(canvas) {
        canvas.tabIndex = 0;
        this._worldInputRect = null;
        this._invalidateWorldInputRect = () => { this._worldInputRect = null; };
        if (typeof ResizeObserver === 'function') {
            this._worldInputObserver = new ResizeObserver(this._invalidateWorldInputRect);
            this._worldInputObserver.observe(canvas);
        }
        // Scrollable ancestors, window resize, and visualViewport zoom/pan can
        // move the canvas without triggering a ResizeObserver callback.
        window.addEventListener('scroll', this._invalidateWorldInputRect, true);
        window.addEventListener('resize', this._invalidateWorldInputRect);
        window.visualViewport?.addEventListener?.('resize', this._invalidateWorldInputRect);
        window.visualViewport?.addEventListener?.('scroll', this._invalidateWorldInputRect);
        // Click handler for agent selection
        this._onClick = (e) => {
            this._worldInputRect = null;
            const rect = inputRect(this, canvas);
            const screenX = e.clientX - rect.left;
            const screenY = e.clientY - rect.top;
            const worldPos = this.camera.screenToWorld(screenX, screenY);
            if (this.councilRibbon?.onClick(screenX, screenY, id => this.frameWorldAgent(id))) return;
            if (this.stripProfile && this._showTouchInfo(e.clientX, e.clientY)) return;
            this._handleClick(worldPos.x, worldPos.y, e.pointerType
                ? e.pointerType !== 'mouse'
                : e.sourceCapabilities?.firesTouchEvents === true);
        };
        canvas.addEventListener('click', this._onClick);
        // An attention plate or beacon wins over everything under the pointer.
        // Capture, and bound before the frame's edge-cue listener, so it runs first.
        let plateClicked = false;
        this._onAttentionClick = (e) => {
            // The rest of a double click that opened an agent does nothing: the
            // panel or the camera may have moved the plate off the pointer.
            plateClicked = plateClicked && e.detail > 1;
            if (plateClicked) {
                e.stopImmediatePropagation();
                return;
            }
            this._worldInputRect = null;
            const rect = inputRect(this, canvas);
            const id = attentionAgentAt(this._attentionLayout, e.clientX - rect.left, e.clientY - rect.top, this.inspectionGlass);
            if (!id) return;
            e.stopImmediatePropagation();
            // An agent walking out cannot be opened; its plate leaves the selection alone.
            const sprite = this.agentSprites.get(id);
            if (!isSelectableSprite(this, sprite)) return;
            plateClicked = true;
            this._invalidateIdleFrame();
            this._closeFleetCard();
            this._closeQuotaLedgerCard();
            this.selectAgentById(id);
            this.onAgentSelect?.(this.selectedAgent);
        };
        canvas.addEventListener('click', this._onAttentionClick, true);

        // Sample buildings and bodies together once per animation frame.
        this._hoveredAgentSprite = null;
        this._agentHoverRafId = null;
        this._onMouseMoveMain = (e) => {
            this._invalidateIdleFrame();
            const rect = inputRect(this, canvas);
            const screenX = e.clientX - rect.left;
            const screenY = e.clientY - rect.top;
            this._hoverPoint = { x: screenX, y: screenY };
            this._scheduleAgentHoverTest();
        };
        canvas.addEventListener('mousemove', this._onMouseMoveMain);
        // FP-1b — any pointer input holds 60 fps for a second.
        this._onPointerInputMain = event => {
            if (event.type === 'pointerdown') this._worldInputRect = null;
            this._pointerInputAt = performance.now();
            this._wakeLoop();
            const glass = this.inspectionGlass;
            if (event.type === 'wheel') return;
            const mouseMove = event.type === 'pointermove' && event.pointerType === 'mouse';
            if (!glass.enabled && !mouseMove) return;
            const rect = inputRect(this, canvas);
            const x = event.clientX - rect.left;
            const y = event.clientY - rect.top;
            if (event.type === 'pointerdown') glass.onPointerDown(x, y, event);
            if (event.type === 'pointermove' && glass.onPointerMove(x, y, event)) {
                // Keep Camera's contact current for a second finger, without panning on the first.
                const contact = this.camera._touchPointers.get(event.pointerId);
                if (contact) Object.assign(contact, { x: event.clientX, y: event.clientY });
                this.camera._clearTouchHold();
                if (this.camera._touchGesture) this.camera._touchGesture.consumed = true;
                event.stopImmediatePropagation();
            }
            if (event.type === 'pointerup' || event.type === 'pointercancel') glass.onPointerUp(x, y, event);
            this._invalidateIdleFrame();
        };
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']) {
            canvas.addEventListener(type, this._onPointerInputMain, { passive: true, capture: true });
        }
        this._onMouseLeaveMain = () => {
            if (this._agentHoverRafId !== null) {
                cancelAnimationFrame(this._agentHoverRafId);
                this._agentHoverRafId = null;
            }
            setHoveredAgentSprite(this, null);
            this.buildingRenderer?.setHovered(null);
            this.villageDirector?.setHoveredBuilding?.(null);
            this.harborTraffic?.setHoveredShip?.(null);
            this.bridgeLanterns?.setHovered?.(null);
            if (canvas.style && !this.camera.dragging) canvas.style.cursor = 'grab';
            this._hoverLore = null;
            this._hoverPoint = null;
            this._hoverPlate?.hide();
        };
        canvas.addEventListener('mouseleave', this._onMouseLeaveMain);
        this.camera.onTouchStart = this._onMouseLeaveMain;
        this.camera.onTouchLongPress = (x, y) => this._showTouchInfo(x, y);
        this.camera.onTouchDismiss = () => this._dismissTouchInfo();
        this._onKeyDown = (e) => {
            const prevented = e.defaultPrevented;
            const debug = this._handleDebugShortcut(e);
            this._handleWorldKeyboardCommand(e);
            if (debug || (!prevented && e.defaultPrevented)) this._wakeLoop();
        };
        window.addEventListener('keydown', this._onKeyDown);
        this._onReadKeyUp = event => this._releaseWorldKeys(event);
        this._onReadBlur = () => this._releaseWorldKeys();
        this._onWorldFocus = () => this._wakeLoop();
        window.addEventListener('focus', this._onWorldFocus);
        window.addEventListener('keyup', this._onReadKeyUp);
        window.addEventListener('blur', this._onReadBlur);
    },

    _bindTheatreWhisper() {
        const whisper = document.getElementById('theatreWhisper');
        const enter = () => this._scheduleWhisper(true, 150);
        const leave = () => this._scheduleWhisper(false, 1500);
        whisper?.addEventListener('pointerenter', enter);
        whisper?.addEventListener('pointerleave', leave);
        this._unsubscribers.push(() => {
            whisper?.removeEventListener('pointerenter', enter);
            whisper?.removeEventListener('pointerleave', leave);
        });
    },

    _unbindWorldInput() {
        this._worldInputObserver?.disconnect();
        this._worldInputObserver = null;
        window.removeEventListener('scroll', this._invalidateWorldInputRect, true);
        window.removeEventListener('resize', this._invalidateWorldInputRect);
        window.visualViewport?.removeEventListener?.('resize', this._invalidateWorldInputRect);
        window.visualViewport?.removeEventListener?.('scroll', this._invalidateWorldInputRect);
        this._invalidateWorldInputRect = null;
        this._worldInputRect = null;
        this._pickAgentList = null;
        if (this.canvas) {
            this.canvas.removeEventListener('click', this._onClick);
            this.canvas.removeEventListener('click', this._onAttentionClick, true);
            this.canvas.removeEventListener('mousemove', this._onMouseMoveMain);
            for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']) {
                this.canvas.removeEventListener(type, this._onPointerInputMain, { capture: true });
            }
            this.canvas.removeEventListener('mouseleave', this._onMouseLeaveMain);
        }
        this._hoverPlate?.dispose();
        this._hoverPlate = null;
        if (this._agentHoverRafId !== null) {
            cancelAnimationFrame(this._agentHoverRafId);
            this._agentHoverRafId = null;
        }
        setHoveredAgentSprite(this, null);
        if (this._onKeyDown) window.removeEventListener('keydown', this._onKeyDown);
        this._onKeyDown = null;
        this._fleetCard?.close();
        this._fleetCard = null;
        this._quotaLedgerCard?.close();
        this._quotaLedgerCard = null;
        this._quotaLedgerProvider = null;
        this._quotaLedgerVersion = -1;
        window.removeEventListener('keyup', this._onReadKeyUp);
        window.removeEventListener('blur', this._onReadBlur);
        window.removeEventListener('focus', this._onWorldFocus);
        this._onWorldFocus = null;
        this.setReadMode(false);
    },

    _handleDebugShortcut(event, { doc } = {}) {
        if (!event || !this._worldModeActive) return false;
        if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
        if (shortcutBlocked(event, doc ? { doc } : undefined)) return false;
        if (event.code === 'KeyD') {
            void this._toggleDebugOverlay('toggle');
            return true;
        }
        if (event.code === 'KeyO') {
            void this._toggleDebugOverlay('togglePathDebug');
            return true;
        }
        return false;
    },

    _releaseWorldKeys(event) {
        this.camera?.setPanKey?.(event?.code, false);
        if (!event || event.code === 'KeyB') this.setReadMode(false);
        if (!event) this.inspectionGlass?.onBlur();
        else if (!this.inspectionGlass?.onKeyUp(event)) return;
        this._invalidateIdleFrame();
    },

    _scheduleWhisper(visible, delay) {
        clearTimeout(this._whisperTimer);
        this._whisperTimer = setTimeout(() => {
            document.getElementById('theatreWhisper')?.toggleAttribute('data-visible', visible);
        }, delay);
    },

    _handleWorldKeyboardCommand(event) {
        if (!event || !this._worldModeActive || !this.camera) return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
        if (this._isKeyboardEditTarget(activeElement)) return;
        if (this._isModalOpen()) return;
        // #7 — inside the fleet card or quota ledger card, the keyboard belongs to the card.
        if (isInFleetCard(activeElement) || isInQuotaLedgerCard(activeElement)) return;
        if (event.defaultPrevented) return;
        const blocked = shortcutBlocked(event);
        if (event.code === 'KeyB') {
            if (blocked) return;
            if (event.shiftKey) this.setReadLock(!this._readLocked);
            else this.setReadMode(true);
            event.preventDefault();
            return;
        }

        if (!blocked && event.code === 'KeyH' && !this.stripProfile) {
            this.setTheatreMode(!this.theatreMode);
        } else if (!blocked && event.code === 'KeyG' && this.inspectionGlass?.onKeyDown(event)) {
            this._invalidateIdleFrame();
        } else if (!blocked && event.code === 'KeyC') {
            if (this.focusedSquadIds) this._clearCouncilFocus();
            else this._refreshCouncilFocus();
        } else if (!blocked && event.code === 'KeyP' && event.shiftKey) {
            this.togglePostcardStudio?.();
        } else if (event.code === 'Escape') {
            if (this.postcardStudio?.isOpen()) this.postcardStudio.close();
            else if (this._quotaLedgerCard?.isOpen) this._closeQuotaLedgerCard({ restoreFocus: true });
            else if (this._fleetCard?.isOpen) this._closeFleetCard();
            else if (this.focusedSquadIds) this._clearCouncilFocus();
            else if (this._readLocked) this.setReadLock(false);
            else if (this.selectedAgent) {
                this.selectAgentById(null);
                this.onAgentSelect?.(null);
            } else if (this.theatreMode) this.setTheatreMode(false);
            else return;
        } else {
            return this._handleCameraKeyboardCommand(event, activeElement);
        }
        event.preventDefault();
    },

    _handleCameraKeyboardCommand(event, activeElement) {
        // Tab cycles agents only while focus rests on the World itself; from
        // the top bar or any other control it moves focus as usual (7.6).
        if (event.code === 'Tab') {
            if (!this._worldOwnsFocus(activeElement)) return;
            if (this._cycleAgentSelection(event.shiftKey ? -1 : 1)) event.preventDefault();
            return;
        }

        const panDeltas = {
            ArrowLeft: { x: KEYBOARD_PAN_STEP, y: 0 },
            ArrowRight: { x: -KEYBOARD_PAN_STEP, y: 0 },
            ArrowUp: { x: 0, y: KEYBOARD_PAN_STEP },
            ArrowDown: { x: 0, y: -KEYBOARD_PAN_STEP },
        };
        const delta = panDeltas[event.code];
        if (delta) {
            // A clicked mode tab or dock button keeps focus and still pans.
            if (activeElement?.closest?.('#sidebar, #activityPanel, [popover]')) return;
            if (this.camera.setPanKey) {
                this.camera.setPanKey(event.code, true);
                event.preventDefault();
                return;
            }
            this.camera.abortDirectorGlide?.();
            this.camera.stopFollow();
            this.camera.noteUserInput?.();
            this.camera.x += delta.x / Math.max(0.1, this.camera.zoom || 1);
            this.camera.y += delta.y / Math.max(0.1, this.camera.zoom || 1);
            this.camera._clampToBounds?.();
            event.preventDefault();
            return;
        }

        if (event.code === 'Equal' || event.code === 'NumpadAdd') {
            if (zoomByKeyboard(this, 1)) event.preventDefault();
            return;
        }
        if (event.code === 'Minus' || event.code === 'NumpadSubtract') {
            if (zoomByKeyboard(this, -1)) event.preventDefault();
            return;
        }
        if (event.code === 'KeyF') {
            // C6 — an explicit frame command is a genuine operator action: it
            // hands Ambient back without touching the auto idle clock.
            this.camera.revokeClaim?.('navigation');
            this.camera.stopFollow();
            this.frameContent({ explicit: true });
            event.preventDefault();
            return;
        }
        if (event.code === 'KeyR') {
            this.villageDirector?.toggleReplay?.();
            event.preventDefault();
            return;
        }
        // XP-5 — P strikes a postcard of the current view (Postcard.js).
        if (event.code === 'KeyP' && !event.shiftKey && !event.repeat) {
            this.strikePostcard();
            event.preventDefault();
            return;
        }
    },

    _isKeyboardEditTarget(element) {
        if (!element) return false;
        const tagName = String(element.tagName || '').toUpperCase();
        return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || element.isContentEditable;
    },

    _worldOwnsFocus(element) {
        if (typeof document === 'undefined') return true;
        if (!element || element === document.body || element === document.documentElement) return false;
        if (element === this.canvas) return true;
        // The World dock and its popover live inside #characterMode (9.1), but
        // their controls are ordinary Tab stops: only the World surface itself
        // turns Tab into agent cycling.
        if (element.closest?.('#worldDock, [popover], button, a[href], [role="button"]')) return false;
        if (isInFleetCard(element) || isInQuotaLedgerCard(element)) return false;
        return Boolean(document.getElementById('characterMode')?.contains?.(element));
    },

    _isModalOpen() {
        return this.modal?.overlay?.style?.display === 'flex' || overlayOpen();
    },

    _cycleAgentSelection(direction = 1) {
        const ids = Array.from(this.agentSprites.entries())
            .filter(([, sprite]) => isSelectableSprite(this, sprite) && !sprite.isArrivalPending?.())
            .map(([id]) => id);
        if (!ids.length) return false;
        const currentIndex = this.selectedAgent?.id ? ids.indexOf(this.selectedAgent.id) : -1;
        const nextIndex = currentIndex >= 0
            ? currentIndex + direction
            : (direction < 0 ? ids.length - 1 : 0);
        // Leave the browser in charge of focus at both ends of the list.
        if (nextIndex < 0 || nextIndex >= ids.length) return false;
        this.selectAgentById(ids[nextIndex]);
        this.onAgentSelect?.(this.selectedAgent || null);
        return Boolean(this.selectedAgent);
    },

    _handleClick(worldX, worldY, touch = false) {
        if (!this.agentSprites.size && !this.buildingRenderer) return;
        this._invalidateIdleFrame();

        const surface = pickSurfaceAtWorld(worldX, worldY, this.surfaceRegistry, this.waterTiles);
        let clicked = agentAt(this, worldX, worldY, surface);

        // 4.4 / 4.7 — a selectable building instrument (a Forge result tile, a
        // task-board plan tab) selects the session it belongs to through the
        // ordinary selection flow, so the panel opens that session's existing
        // detail record. Agents still win: a body in front of a tile is the
        // thing the operator clicked.
        if (!clicked) {
            const instrument = this.buildingRenderer?.hitTestInstrument?.(worldX, worldY) ?? null;
            const instrumentSprite = instrument?.agentId && this.agentSprites.get(instrument.agentId);
            if (instrumentSprite && !isSelectableSprite(this, instrumentSprite)) return;
            const instrumentAgent = instrument?.agentId
                ? (instrumentSprite?.agent
                    || this.world?.agents?.get?.(instrument.agentId)
                    || null)
                : null;
            if (instrumentAgent) {
                this.selectAgentById(instrumentAgent.id);
                if (this.onAgentSelect) this.onAgentSelect(instrumentAgent);
                return;
            }
        }
        // Exact instruments and buildings keep their precedence.
        // Only a miss gains the finger-sized margin around a selectable body.
        if (!clicked && touch && !this.buildingRenderer?.hitTest(worldX, worldY)) {
            const radius = 22 / this.camera.zoom;
            let nearest = radius * radius;
            const visible = pickList(this);
            for (let i = visible.length - 1; i >= 0; i--) {
                const sprite = visible[i];
                if (!isSelectableSprite(this, sprite) || sprite.isArrivalPending() || surfaceHidesBody(surface, sprite)) continue;
                const box = sprite._bodyBox;
                const x = sprite._placeX ?? sprite.x;
                const y = sprite._placeY ?? sprite.y;
                const dx = Math.max(x + (box?.left ?? -17) - worldX, 0, worldX - x - (box?.right ?? 17));
                const dy = Math.max(y + (box?.top ?? -58) - worldY, 0, worldY - y - Math.max(box?.bottom ?? 3, 4));
                const distance = dx * dx + dy * dy;
                if (distance < nearest && this.agentSprites.get(sprite.agent.id) === sprite) {
                    nearest = distance;
                    clicked = sprite;
                }
            }
        }

        // U-P3 — a ship opens its fleet card and leaves the selection alone:
        // the operator is reading cargo, not dismissing the agent.
        if (!clicked) {
            // Phase 3.3 — hull-local mask hit, a finger's ~22 screen px of slop.
            const ship = this.harborTraffic?.hitTestShip?.(worldX, worldY, { slop: this._shipHitSlop(touch) }) ?? null;
            if (ship) {
                this._closeQuotaLedgerCard();
                this._openFleetCard({ project: ship.project, branch: ship.branch || '', shipId: ship.id });
                return;
            }
            // v0.69 E2 — clicking any Runic Tide-Terrace pillar opens the
            // 4-provider weekly Quota Ledger card beside that pillar without
            // disturbing the selected agent.
            const pillar = this.isleLandmarks?.hitTestQuotaPillar?.(worldX, worldY) ?? null;
            if (pillar) {
                this._closeFleetCard();
                openQuotaLedgerCard(this, pillar.provider, { focus: true });
                return;
            }
        }
        this._closeFleetCard();
        this._closeQuotaLedgerCard();

        this.selectAgentById(clicked?.agent.id ?? null);
        this.onAgentSelect?.(this.selectedAgent);
        if (clicked) return;

        // No agent hit; fall through to building selection. Renderer state for
        // building selection is owned downstream; we only emit.
        const building = this.buildingRenderer?.hitTest(worldX, worldY) ?? null;
        if (building) {
            eventBus.emit(BUILDING_EVENTS.SELECTED, building);
        } else {
            eventBus.emit(BUILDING_EVENTS.DESELECTED);
        }
    },

    _scheduleAgentHoverTest() {
        if (this._agentHoverRafId !== null) return;
        this._agentHoverRafId = requestAnimationFrame(() => {
            this._agentHoverRafId = null;
            if (this._disposed) return;
            const plate = this._sampleHoverPlate();
            if (!plate) return;
            if (this._hoverPoint) ensureHoverPlate(this)?.update(plate.text, this._hoverPoint, plate.target, plate.key ?? plate.text);
        });
    },

    // XP-4 — what is under the resting pointer now: the plate re-reads it when
    // it reveals and while the scene moves beneath a still pointer, so a
    // villager that walked off takes its plate with it.
    _sampleHoverPlate() {
        const point = this._hoverPoint;
        if (!point || !this.camera) return null;
        const world = this.camera.screenToWorld(point.x, point.y);
        const attention = attentionAgentAt(this._attentionLayout, point.x, point.y, this.inspectionGlass);
        const hit = attention ? null : applyAgentHover(this, world.x, world.y);
        const lore = attention || hit ? null : this._worldHoverInfo(world.x, world.y);
        if (attention) {
            setHoveredAgentSprite(this, null);
            this.buildingRenderer?.setHovered(null);
            this.villageDirector?.setHoveredBuilding?.(null);
            this.harborTraffic?.setHoveredShip?.(null);
        }
        if (attention || hit) this.bridgeLanterns?.setHovered?.(null);
        if (this.canvas?.style && !this.camera.dragging) {
            const clickable = attention || hit || lore?.clickable
                || this.buildingRenderer?.hitTestInstrument?.(world.x, world.y)?.agentId;
            this.canvas.style.cursor = clickable ? 'pointer' : 'grab';
        }
        this._hoverLore = lore;
        return this._hoverPlateContent(hit, lore);
    },

    _refreshHoverPlate(now = performance.now()) {
        const plate = this._hoverPlate;
        if (!plate?.tracking || !this._hoverPoint || now - (this._hoverPlateSampledAt || 0) < HOVER_PLATE_RESAMPLE_MS) return;
        this._hoverPlateSampledAt = now;
        const sample = this._sampleHoverPlate();
        if (sample) plate.update(sample.text, this._hoverPoint, sample.target, sample.key ?? sample.text);
    },

    // XP-4 — the plate's text and the screen rect it must not cover. A
    // villager gets its `name · building · tool · age` line beside its body,
    // the building only once it has arrived there and stands still, and a
    // second line naming where its last words came from (dialogueSourceLabel:
    // source, excerpt, redaction, held), never the words themselves. Else the
    // scenery's lore beside the scenery's own bounds.
    _hoverPlateContent(hit, lore = null) {
        if (!hit) return { text: lore?.text || '', target: lore?.target || null, key: lore?.key ?? null };
        const box = hit._bodyBox;
        const anchorY = hit._visualAnchorY?.() ?? hit.y;
        const target = box
            ? screenRectForWorld(this, hit.x + box.left, anchorY + box.top, hit.x + box.right, anchorY + Math.max(box.bottom, 4))
            : null;
        const behavior = hit.behavior;
        const arrived = !hit.moving && hit._lastBuildingType
            && behavior?.arrivedAt != null && behavior.building === hit._lastBuildingType
            && standsOnVisitTile(hit, hit._lastBuildingType);
        const line = villagerHoverLine(hit.agent, { buildingType: arrived ? hit._lastBuildingType : null });
        const entry = hit._activitySnapshot;
        const source = entry?.text && entry.source ? dialogueSourceLabel(entry) : '';
        return { text: source ? `${line}\n${source}` : line, target, key: `agent:${hit.agent?.id ?? ''}` };
    },

    // The scenery under a world point as `{ text, target }`: its lore and the
    // screen rect the plate keeps clear of (the hit's drawn bounds where it
    // has them, else a pointer-sized box round the hit), or null for bare ground.
    _worldHoverInfo(worldX, worldY, { touch = false } = {}) {
        // Phase 3.3 — hover agrees with click (_handleClick): the ship is
        // tested first, depth-aware. hitTestShip already drops a hull that
        // sorts behind a building wherever that building's drawn pixels
        // cover it, so a hit here is a hull in front of (or uncovered by)
        // any building at this point, and the building behind it never
        // steals the hover.
        const hoveredShip = this.harborTraffic?.hitTestShip?.(worldX, worldY, { slop: this._shipHitSlop(touch) }) ?? null;
        const hoveredBuilding = hoveredShip ? null : (this.buildingRenderer?.hitTest(worldX, worldY) ?? null);
        this.buildingRenderer?.setHovered(hoveredBuilding);
        this.villageDirector?.setHoveredBuilding?.(hoveredBuilding);
        this.harborTraffic?.setHoveredShip?.(hoveredShip ? hoveredShip.id : null);
        const bridgeLantern = (hoveredBuilding || hoveredShip)
            ? null
            : (this.bridgeLanterns?.hitTest?.(worldX, worldY, Date.now()) ?? null);
        this.bridgeLanterns?.setHovered?.(bridgeLantern);
        const tokenItem = (hoveredBuilding || hoveredShip || bridgeLantern)
            ? null
            : (this.landmarkActivity?.hitTestTokenItem?.(worldX, worldY) ?? null);
        // D5 — a repo standing stone tells its lifetime count and tier.
        const repoStone = (hoveredBuilding || hoveredShip || bridgeLantern || tokenItem)
            ? null
            : (this.chronicleMonuments?.repoStones?.hitTest?.(worldX, worldY) ?? null);
        // The Runic Tide-Terrace pillars read each provider's weekly quota window.
        const quotaPillar = (hoveredBuilding || hoveredShip || bridgeLantern || tokenItem || repoStone)
            ? null
            : (this.isleLandmarks?.hitTestQuotaPillar?.(worldX, worldY) ?? null);
        const text = hoveredBuilding
            ? this._buildingVisitorTooltip(hoveredBuilding)
            : (hoveredShip
                ? this.harborTraffic.shipTooltip(hoveredShip)
                : (bridgeLantern
                    ? this.bridgeLanterns.tooltipFor(bridgeLantern, Date.now())
                    : (tokenItem
                        ? this.landmarkActivity.tokenItemTooltip(tokenItem)
                        : (repoStone
                            ? this.chronicleMonuments.repoStones.tooltipFor(repoStone)
                            : (quotaPillar ? this.isleLandmarks.quotaPillarTooltip(quotaPillar) : '')))));
        const clickable = Boolean(hoveredBuilding || hoveredShip || quotaPillar);
        if (!text && !clickable) return null;
        const key = hoveredBuilding ? `building:${hoveredBuilding.type}`
            : hoveredShip ? `ship:${hoveredShip.id}`
                : repoStone ? `stone:${repoStone.worldX},${repoStone.worldY}`
                    : quotaPillar ? `quota-pillar:${quotaPillar.provider}` : `lore:${text}`;
        // Drawn bounds where the hit has them (buildings, ships, repo stones,
        // quota pillars); small marks (lanterns, token items) take the pad.
        const bounds = hoveredBuilding ? this.buildingRenderer?.worldBounds?.(hoveredBuilding)
            : hoveredShip ? this.harborTraffic?.shipWorldBounds?.(hoveredShip)
                : repoStone ? this.chronicleMonuments?.repoStones?.worldBounds?.(repoStone)
                    : quotaPillar ? this.isleLandmarks?.quotaPillarWorldBounds?.(quotaPillar) : null;
        if (bounds) return { text, key, clickable, target: screenRectForWorld(this, bounds.left, bounds.top, bounds.right, bounds.bottom) };
        const point = this.camera.worldToScreen(worldX, worldY);
        const pad = HOVER_PLATE_POINTER_PAD;
        return { text, key, clickable, target: { left: point.x - pad, top: point.y - pad, right: point.x + pad, bottom: point.y + pad } };
    },

    // Phase 3.3 — a ship hit's slop in world texels: 1 for a mouse, about
    // 22 screen px for a finger at the current zoom.
    _shipHitSlop(touch = false) {
        if (!touch) return 1;
        const zoom = Number(this.camera?.zoom) > 0 ? Number(this.camera.zoom) : 1;
        return Math.ceil(22 / zoom);
    },

    // ─── U-P3 fleet card ────────────────────────────────────────────────
    _agentNameFor(id) {
        const agent = this.world?.agents?.get?.(id) || this.agentSprites.get(id)?.agent || null;
        return agent?.name || '';
    },

    _openFleetCard(query, { focus = false } = {}) {
        const harbor = this.harborTraffic;
        const host = this.canvas?.parentElement;
        if (!harbor || !host) return;
        const model = harbor.fleetCardModel(query, { agentName: id => this._agentNameFor(id) });
        if (!model) return;
        this._fleetCard ||= new HarborFleetCard({
            host,
            onSelectAgent: (id) => {
                const agent = this.world?.agents?.get?.(id) || this.agentSprites.get(id)?.agent;
                if (agent) emitAgentSelected(agent);
            },
            onSelectLane: (lane) => this._openFleetCard({ ...lane, shipId: null }),
            onClose: () => { this._fleetCardQuery = null; },
        });
        this._fleetCardQuery = query;
        this._fleetCardVersion = harbor._stateVersion;
        this._fleetCardChecksVersion = harbor.getChecksVersion?.() ?? 0;
        this._fleetCardMode = model.mode || 'lane';
        this._fleetCardRefreshedAt = Date.now();
        this._fleetCard.open(model, query, { focus });
        this._updateFleetCard();
        this._invalidateIdleFrame();
    },

    _closeFleetCard() {
        this._fleetCard?.close();
    },

    _closeQuotaLedgerCard(opts) {
        this._quotaLedgerCard?.close(opts);
    },

    _updateQuotaLedgerCard() {
        const card = this._quotaLedgerCard;
        const landmarks = this.isleLandmarks;
        if (!card?.isOpen || !landmarks) return;
        const snap = landmarks.usageSnapshot?.() || { usage: null, version: 0 };
        if (snap.version !== this._quotaLedgerVersion) {
            this._quotaLedgerVersion = snap.version;
            card.refresh(buildQuotaLedgerModel(snap.usage, { activeProvider: this._quotaLedgerProvider }));
        }
        const anchor = landmarks.quotaTerraceAnchor?.(this._quotaLedgerProvider);
        const point = anchor ? this.camera?.worldToScreen?.(anchor.x, anchor.y) : null;
        if (point) card.position(point, getReservedRects());
    },

    // Each frame the card follows its fleet on screen; when the harbor's
    // state changes it re-reads its data (a push departs, a commit docks).
    // Phase 3.3 — it also re-reads on a checks-only change (the harbor's
    // checks version: a pinned `pr-cutter` card), once a second while it
    // shows a hull under way (its voyage progress), and a card pinned to a
    // leaving hull hands off to its lane card at the hull's dissolve (or
    // closes when the lane has nothing docked).
    _updateFleetCard() {
        const card = this._fleetCard;
        let query = this._fleetCardQuery;
        const harbor = this.harborTraffic;
        if (!card?.isOpen || !query || !harbor) return;
        const now = Date.now();
        const handoff = harbor.fleetCardHandoff ? harbor.fleetCardHandoff(query, now) : query;
        if (!handoff) {
            card.close();
            return;
        }
        const retargeted = handoff !== query;
        if (retargeted) {
            query = handoff;
            this._fleetCardQuery = query;
            card.query = query;
        }
        const checksVersion = harbor.getChecksVersion?.() ?? 0;
        const voyageTick = this._fleetCardMode === 'under-way' && now - (this._fleetCardRefreshedAt || 0) >= FLEET_CARD_VOYAGE_REFRESH_MS;
        if (retargeted || voyageTick || harbor._stateVersion !== this._fleetCardVersion || checksVersion !== this._fleetCardChecksVersion) {
            this._fleetCardVersion = harbor._stateVersion;
            this._fleetCardChecksVersion = checksVersion;
            this._fleetCardRefreshedAt = now;
            const model = harbor.fleetCardModel(query, { agentName: id => this._agentNameFor(id), now });
            if (!model) {
                card.close();
                return;
            }
            this._fleetCardMode = model.mode || 'lane';
            card.refresh(model);
        }
        const anchor = harbor.fleetAnchor(query);
        const point = anchor ? this.camera.worldToScreen(anchor.x, anchor.y) : null;
        if (point) card.position(point, getReservedRects());
    },

    // A ledger row: glide to the fleet (medium scale) and open its card,
    // focused, so the keyboard lands inside it.
    _focusFleet(query) {
        const anchor = this.harborTraffic?.fleetAnchor?.(query);
        if (anchor && this.camera) {
            this.camera.noteSelectionInput?.();
            const box = { minX: anchor.x - 200, maxX: anchor.x + 200, minY: anchor.y - 150, maxY: anchor.y + 90 };
            const pose = this.camera._poseForWorldBox?.(box, { maxZoom: 2, minZoom: 1 });
            if (pose) this.camera.glideToPose(pose, { owner: 'system' });
        }
        this._openFleetCard({ ...query, shipId: null }, { focus: true });
    },

    _showTouchInfo(clientX, clientY) {
        const rect = inputRect(this);
        const world = this.camera.screenToWorld(clientX - rect.left, clientY - rect.top);
        // A held finger reads the same plate as mouse hover, ships included
        // (a tap still opens the fleet card). The agent pass uses the same
        // front-most/arrival filters, and a villager wins over the scenery.
        const lore = this._worldHoverInfo(world.x, world.y, { touch: true });
        const plate = this._hoverPlateContent(applyAgentHover(this, world.x, world.y), lore);
        this._onMouseLeaveMain();
        if (!plate.text) return false;
        return ensureHoverPlate(this)?.showNow(plate.text, { x: clientX - rect.left, y: clientY - rect.top }, { target: plate.target }) || false;
    },

    _dismissTouchInfo() {
        this._hoverPlate?.hide();
    },

    _buildingVisitorTooltip(building) {
        if (!building?.type) return '';
        const type = building.type;
        const stats = this.visitTileAllocator?.getBuildingLoads?.()?.[type] || null;
        const intents = stats && !this.debugOverlay?.enabled ? [] : this.visitIntentManager?.snapshot?.()?.intents
            ?.filter((intent) => intent.building === type)
            ?.slice(0, 4) || [];
        const label = building.shortLabel || building.label || type;
        const enRoute = stats ? Math.max(0, (stats.reserved || 0) - (stats.occupied || 0)) : intents.length;
        const count = stats ? `${stats.occupied} visiting, ${enRoute} en route` : `${intents.length} active`;
        if (!this.debugOverlay?.enabled) return `${label}: ${count}`;
        const reasons = intents.map((intent) => intent.reason).filter(Boolean);
        return reasons.length ? `${label}: ${count} - ${reasons.join(', ')}` : `${label}: ${count}`;
    },
};

function zoomByKeyboard(renderer, direction = 1) {
    const camera = renderer.camera;
    if (!camera) return false;
    if (typeof camera.zoomByStep === 'function') return camera.zoomByStep(direction);
    const steps = Array.isArray(camera.zoomSteps) && camera.zoomSteps.length
        ? camera.zoomSteps
        : [camera.minZoom || 1, camera.maxZoom || 3];
    const zoom = camera.zoom || 1;
    const currentIndex = steps.reduce((bestIndex, step, index) => (
        Math.abs(step - zoom) < Math.abs(steps[bestIndex] - zoom) ? index : bestIndex
    ), 0);
    const nextIndex = Math.max(0, Math.min(steps.length - 1, currentIndex + direction));
    const targetZoom = steps[nextIndex];
    if (targetZoom === zoom) return false;
    camera.abortDirectorGlide?.();
    camera.noteUserInput?.();
    camera._setZoomAboutCenter?.(targetZoom);
    return true;
}

function surfaceHidesBody(surface, sprite) {
    if (!surface || (surface.selectable && surface.h <= 0)) return false;
    const h = sprite._currentBridgeLift?.() || 0;
    // Upright cutout height at the pointer, measured from the lifted foot.
    const bodyH = Math.max(h, sprite.y - surface.y);
    return surface.blockerDepth > 2 * sprite.y + bodyH / 2;
}

function applyAgentHover(renderer, worldX, worldY) {
    const surface = pickSurfaceAtWorld(worldX, worldY, renderer.surfaceRegistry, renderer.waterTiles);
    const hit = agentAt(renderer, worldX, worldY, surface);
    setHoveredAgentSprite(renderer, hit);
    if (hit) {
        // Agents win over buildings/ships/monuments, same precedence as
        // _handleClick: suppress the hover the synchronous pass applied.
        renderer.buildingRenderer?.setHovered(null);
        renderer.villageDirector?.setHoveredBuilding?.(null);
        renderer.harborTraffic?.setHoveredShip?.(null);
    }
    return hit;
}

function ensureHoverPlate(renderer) {
    const host = renderer.canvas?.parentElement;
    if (!host) return null;
    renderer._hoverPlate ||= new WorldHoverPlate({
        host,
        reservedRects: () => [
            ...getReservedRects(),
            ...(renderer._attentionLayout?.plates || []).map(plate => plate.rect),
        ],
        resample: () => renderer._sampleHoverPlate(),
    });
    return renderer._hoverPlate;
}

// An arrival proves the building only where the body stands on one of
// that building's visit tiles (a chat approach records an arrival too,
// wherever the partner stood).
function standsOnVisitTile(sprite, buildingType) {
    const building = sprite._buildingForType?.(buildingType);
    const tiles = building?.visitTiles;
    if (!Array.isArray(tiles) || !tiles.length) return false;
    const at = worldToTile(sprite.x, sprite.y);
    return tiles.some((tile) => tile
        && Math.abs(Number(tile.tileX) - at.tileX) <= 0.5
        && Math.abs(Number(tile.tileY) - at.tileY) <= 0.5);
}

function screenRectForWorld(renderer, left, top, right, bottom) {
    const a = renderer.camera.worldToScreen(left, top);
    const b = renderer.camera.worldToScreen(right, bottom);
    return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

function setHoveredAgentSprite(renderer, sprite) {
    if (renderer._hoveredAgentSprite === sprite) return;
    renderer._invalidateIdleFrame();
    if (renderer._hoveredAgentSprite) renderer._hoveredAgentSprite.setHovered(false);
    renderer._hoveredAgentSprite = sprite || null;
    if (renderer._hoveredAgentSprite) renderer._hoveredAgentSprite.setHovered(true);
}

// ─── v0.69 E2 Runic Tide-Terrace Quota Ledger card ───────────────────
function openQuotaLedgerCard(renderer, provider = null, { focus = false } = {}) {
    const landmarks = renderer.isleLandmarks;
    const host = renderer.canvas?.parentElement;
    if (!landmarks || !host) return;
    const snap = landmarks.usageSnapshot?.() || { usage: null, version: 0 };
    const model = buildQuotaLedgerModel(snap.usage, { activeProvider: provider });
    renderer._quotaLedgerCard ||= new QuotaLedgerCard({
        host,
        onClose: () => {
            renderer._quotaLedgerProvider = null;
            renderer._quotaLedgerVersion = -1;
        },
    });
    renderer._quotaLedgerProvider = provider || null;
    renderer._quotaLedgerVersion = snap.version;
    renderer._quotaLedgerCard.open(model, { activeProvider: provider, focus });
    renderer._updateQuotaLedgerCard();
    renderer._invalidateIdleFrame();
}

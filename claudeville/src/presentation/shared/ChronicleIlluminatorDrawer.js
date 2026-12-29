import {
    ILLUMINATOR_DETAIL_MODES,
    ILLUMINATOR_STYLES,
    compileChronicleStory,
    extractSymbolicSceneFromDay,
} from '../../application/ChronicleStoryCompiler.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { el, replaceChildren } from './DomSafe.js';
import { getModelVisualIdentity } from './ModelVisualIdentity.js';
import { storageGet, storageSet } from './SafeStorage.js';

const ILLUMINATOR_ORIGIN = 'http://claudeville.local';
const ILLUMINATOR_API_PREFIX = '/api/illuminator/';
export const ILLUMINATOR_DETAIL_MODE_STORAGE_KEY = 'claudeville.illuminator.mode.v1';

function resolveIlluminatorStorage(storageOverride = null) {
    if (storageOverride) return storageOverride;
    try {
        return globalThis.window?.localStorage ?? null;
    } catch {
        return null;
    }
}

function readStoredDetailMode(storage) {
    const saved = storageGet(storage, ILLUMINATOR_DETAIL_MODE_STORAGE_KEY);
    return saved && Object.hasOwn(ILLUMINATOR_DETAIL_MODES, saved) ? saved : 'personalized';
}

export const ILLUMINATOR_PERSONALIZED_COPY =
    'In Personalized Day (default), Paint Plate sends Gemini the date, activity counts, peak period, project and villager names, sanitized commit and release themes, milestones, character portraits, and your optional note.';

/**
 * Restrict illuminated plate URLs to same-origin `/api/illuminator/` paths so
 * untrusted or cross-origin image/download targets cannot be injected.
 */
export function safeIlluminatorPlateUrl(url) {
    if (typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(trimmed)) {
        return null;
    }
    try {
        const parsed = new URL(trimmed, ILLUMINATOR_ORIGIN);
        if (parsed.origin !== ILLUMINATOR_ORIGIN) return null;
        if (!parsed.pathname.startsWith(ILLUMINATOR_API_PREFIX)) return null;
        return `${parsed.pathname}${parsed.search}`;
    } catch {
        return null;
    }
}

function extractDayCast(events = []) {
    const countsBySprite = new Map();
    const villagerCountsBySprite = new Map();
    for (const ev of Array.isArray(events) ? events : []) {
        if (!ev || typeof ev !== 'object') continue;
        if (!ev.model && !ev.provider) continue;
        const identity = getModelVisualIdentity(ev.model || null, ev.effort || null, ev.provider || '', ev.agentId || null);
        const spriteId = identity?.spriteId;
        if (typeof spriteId !== 'string') continue;
        const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
        const weight = kind === 'release' ? 6 : (kind === 'push' ? 4 : (kind === 'commit' ? 3 : 1));
        countsBySprite.set(spriteId, (countsBySprite.get(spriteId) || 0) + weight);
        const rawName = typeof ev.agentName === 'string' ? ev.agentName.trim() : '';
        if (rawName) {
            let nameMap = villagerCountsBySprite.get(spriteId);
            if (!nameMap) {
                nameMap = new Map();
                villagerCountsBySprite.set(spriteId, nameMap);
            }
            nameMap.set(rawName, (nameMap.get(rawName) || 0) + weight);
        }
    }
    const ranked = [...countsBySprite.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .slice(0, 4);
    const spriteIds = [];
    const villagers = [];
    for (const [spriteId] of ranked) {
        spriteIds.push(spriteId);
        const nameMap = villagerCountsBySprite.get(spriteId);
        if (nameMap && nameMap.size > 0) {
            const topName = [...nameMap.entries()].sort((a, b) => b[1] - a[1])[0][0];
            villagers.push(topName);
        } else {
            villagers.push('');
        }
    }
    return { spriteIds, villagers };
}

export class ChronicleIlluminatorDrawer {
    constructor({
        fetchImpl = (...args) => globalThis.fetch?.(...args),
        onOpenSettings = null,
        onExportTapestry = null,
        onReportFailure = null,
        getActiveContext = null,
        storage = null,
    } = {}) {
        this._fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
        this._onOpenSettings = typeof onOpenSettings === 'function' ? onOpenSettings : null;
        this._onExportTapestry = typeof onExportTapestry === 'function' ? onExportTapestry : null;
        this._onReportFailure = typeof onReportFailure === 'function' ? onReportFailure : null;
        this._getActiveContext = typeof getActiveContext === 'function' ? getActiveContext : null;
        this._storage = resolveIlluminatorStorage(storage);

        this.open = false;
        this.style = 'storybook';
        this.detailMode = readStoredDetailMode(this._storage);
        this.dayNote = '';
        this.status = null;
        this.plates = [];
        this.painting = false;
        this.message = null;
        this.tone = 'idle';
        this._controller = null;
        this._drawerEl = null;
        this._loadSeq = 0;
    }

    _captureOrigin(dateKeyOverride = null) {
        const active = this._getActiveContext?.() || {};
        return {
            dateKey: dateKeyOverride || active.dateKey || null,
            request: active.request ?? null,
            dateReadSeq: active.dateReadSeq ?? 0,
            viewSeq: active.viewSeq ?? 0,
        };
    }

    _isOriginCurrent(origin, { requireOpen = false } = {}) {
        const active = this._getActiveContext?.() || {};
        if (active.destroyed) return false;
        if (requireOpen && !this.open) return false;
        if (origin.request !== (active.request ?? null)) return false;
        if (origin.dateReadSeq !== (active.dateReadSeq ?? 0)) return false;
        if (origin.viewSeq !== (active.viewSeq ?? 0)) return false;
        if (origin.dateKey && active.dateKey && origin.dateKey !== active.dateKey) return false;
        if (typeof active.isRequestCurrent === 'function' && !active.isRequestCurrent(origin.request)) return false;
        return true;
    }

    abort() {
        this._loadSeq++;
        this._controller?.abort?.();
        this._controller = null;
    }

    resetForDateChange() {
        this.abort();
        this.plates = [];
        this.message = null;
        this.tone = 'idle';
    }

    resetForViewChange() {
        this.abort();
        this._drawerEl = null;
        this.plates = [];
        this.message = null;
        this.tone = 'idle';
    }

    releaseView() {
        this.abort();
        this.open = false;
        this._drawerEl = null;
        this.plates = [];
        this.message = null;
        this.tone = 'idle';
    }

    destroy() {
        this.releaseView();
        this._fetchImpl = null;
        this._onOpenSettings = null;
        this._onExportTapestry = null;
        this._onReportFailure = null;
        this._getActiveContext = null;
        this._storage = null;
    }

    setDetailMode(modeKey) {
        if (!Object.hasOwn(ILLUMINATOR_DETAIL_MODES, modeKey)) return false;
        this.detailMode = modeKey;
        storageSet(this._storage, ILLUMINATOR_DETAIL_MODE_STORAGE_KEY, modeKey);
        return true;
    }

    buildScene({ dateKey, summary, events, sky }) {
        const { spriteIds, villagers } = extractDayCast(events);
        return extractSymbolicSceneFromDay({
            dateKey,
            summary,
            events,
            sky,
            castSpriteIds: spriteIds,
            castVillagers: villagers,
            style: this.style,
            detailMode: this.detailMode,
            dayNote: this.dayNote,
        });
    }

    createDrawer(context) {
        const drawer = el('section', {
            className: ['chronicle__illuminator', 'cv-frame', 'cv-frame--walnut'],
            ariaLabel: 'The Illuminated Chronicle studio',
        });
        drawer._illuminatorContext = context;
        drawer.hidden = !this.open;
        this._drawerEl = drawer;
        if (this.open) {
            replaceChildren(drawer, this._buildContent(context));
        }
        return drawer;
    }

    toggle(button, dateKey) {
        this.open = !this.open;
        button?.setAttribute?.('aria-expanded', String(this.open));
        button?.classList?.toggle?.('chronicle__illuminate-button--active', this.open);
        if (this._drawerEl) this._drawerEl.hidden = !this.open;
        if (this.open) {
            this.refresh();
            void this.load(dateKey);
        } else {
            this.abort();
        }
    }

    refresh() {
        const host = this._drawerEl;
        const active = this._getActiveContext?.() || {};
        if (!host || active.destroyed) return;
        const context = host._illuminatorContext;
        if (!context) return;
        host.hidden = !this.open;
        if (!this.open) return;
        replaceChildren(host, this._buildContent(context));
    }

    async load(dateKey) {
        if (!this.open || typeof this._fetchImpl !== 'function') return;
        const origin = this._captureOrigin(dateKey);
        if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
        this.abort();
        const loadSeq = this._loadSeq;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._controller = controller;
        const signal = controller?.signal;
        try {
            const fetchFn = this._fetchImpl;
            const [statusRes, platesRes] = await Promise.all([
                fetchFn('/api/illuminator/status', { ...(signal ? { signal } : {}) }),
                fetchFn(`/api/illuminator/plates?dateKey=${encodeURIComponent(origin.dateKey)}`, { ...(signal ? { signal } : {}) }),
            ]);
            if (loadSeq !== this._loadSeq || !this._isOriginCurrent(origin, { requireOpen: true })) return;
            const [statusJson, platesJson] = await Promise.all([
                statusRes?.ok ? statusRes.json().catch(() => null) : null,
                platesRes?.ok ? platesRes.json().catch(() => null) : null,
            ]);
            if (loadSeq !== this._loadSeq || !this._isOriginCurrent(origin, { requireOpen: true })) return;
            if (statusJson) this.status = statusJson;
            if (platesJson) {
                const rawPlates = Array.isArray(platesJson)
                    ? platesJson
                    : (Array.isArray(platesJson?.plates) ? platesJson.plates : []);
                this.plates = rawPlates.filter(plate => (
                    plate && (!plate.dateKey || plate.dateKey === origin.dateKey)
                ));
            }
            this.refresh();
        } catch (err) {
            if (err?.name === 'AbortError' || loadSeq !== this._loadSeq || !this._isOriginCurrent(origin, { requireOpen: true })) return;
            this.message = 'Illuminator service is currently unavailable.';
            this.tone = 'warn';
            this.refresh();
        } finally {
            if (this._controller === controller) this._controller = null;
        }
    }

    async paint(context) {
        if (this.painting || typeof this._fetchImpl !== 'function') return;
        const origin = this._captureOrigin(context?.dateKey);
        if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
        const scene = this.buildScene(context);
        this.painting = true;
        this.message = 'Painting bespoke plate with Nano Banana 3…';
        this.tone = 'idle';
        this.refresh();
        try {
            const fetchFn = this._fetchImpl;
            const response = await fetchFn('/api/illuminator/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(scene),
            });
            const payload = await response.json().catch(() => ({}));
            if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
            if (!response.ok) {
                this.message = payload?.error || 'Could not paint illuminated plate.';
                this.tone = 'warn';
                return;
            }
            if (payload?.dateKey && origin.dateKey && payload.dateKey !== origin.dateKey) return;
            this.plates = [
                payload,
                ...this.plates.filter(p => p.id !== payload.id),
            ];
            if (this.status) {
                this.status = {
                    ...this.status,
                    plateCount: (Number(this.status.plateCount) || 0) + 1,
                };
            }
            this.message = `Painted ${payload.styleLabel || 'plate'} and cached locally.`;
            this.tone = 'ok';
        } catch {
            if (this._isOriginCurrent(origin, { requireOpen: true })) {
                this.message = 'Could not reach local illuminator endpoint.';
                this.tone = 'warn';
            }
        } finally {
            this.painting = false;
            const active = this._getActiveContext?.() || {};
            if (!active.destroyed) this.refresh();
        }
    }

    async deletePlate(plateId, context) {
        if (typeof this._fetchImpl !== 'function') return;
        const origin = this._captureOrigin(context?.dateKey);
        if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
        try {
            const fetchFn = this._fetchImpl;
            const response = await fetchFn('/api/illuminator/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: plateId }),
            });
            if (!response.ok) {
                const payload = await response.json().catch(() => ({}));
                if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
                this.message = payload?.error || 'Could not delete plate.';
                this.tone = 'warn';
                this.refresh();
                return;
            }
            if (!this._isOriginCurrent(origin, { requireOpen: true })) return;
            this.plates = this.plates.filter(p => p.id !== plateId);
            this.message = 'Plate removed from local cache.';
            this.tone = 'idle';
            this.refresh();
        } catch {
            if (this._isOriginCurrent(origin, { requireOpen: true })) {
                this.message = 'Could not delete plate.';
                this.tone = 'warn';
                this.refresh();
            }
        }
    }

    async exportPlateInTapestry(plate, context) {
        if (typeof this._onExportTapestry !== 'function') return null;
        const origin = this._captureOrigin(context?.dateKey);
        if (!this._isOriginCurrent(origin)) return null;
        const safeUrl = safeIlluminatorPlateUrl(plate?.url);
        if (!safeUrl) {
            this._onReportFailure?.(
                EVENTS.CHRONICLE_EXPORT_FAILED,
                'Could not export the Illuminated Plate into Tapestry PNG.',
                { format: 'tapestry', plateId: plate?.id, dateKey: origin.dateKey },
            );
            return null;
        }
        try {
            const img = await new Promise((resolve, reject) => {
                if (typeof globalThis.Image !== 'function') {
                    reject(new Error('Image loader unavailable'));
                    return;
                }
                const image = new globalThis.Image();
                image.decoding = 'async';
                image.onload = () => resolve(image);
                image.onerror = () => reject(new Error('Could not load plate image'));
                image.src = safeUrl;
            });
            if (!this._isOriginCurrent(origin)) return null;
            return await this._onExportTapestry({
                dioramaImage: img,
                dateKey: origin.dateKey,
                request: origin.request,
                readSeq: origin.dateReadSeq,
                viewSeq: origin.viewSeq,
            });
        } catch {
            if (this._isOriginCurrent(origin)) {
                this._onReportFailure?.(
                    EVENTS.CHRONICLE_EXPORT_FAILED,
                    'Could not export the Illuminated Plate into Tapestry PNG.',
                    { format: 'tapestry', plateId: plate?.id, dateKey: origin.dateKey },
                );
            }
            return null;
        }
    }

    _buildContent(context) {
        const scene = this.buildScene(context);
        const compiled = compileChronicleStory(scene);
        const status = this.status;
        const configured = Boolean(status?.configured);
        const busy = Boolean(status?.busy) || this.painting;

        const styleButtons = Object.entries(ILLUMINATOR_STYLES).map(([key, label]) => {
            const active = key === this.style;
            const btn = el('button', {
                className: [
                    'chronicle__illuminator-pill',
                    ...(active ? ['chronicle__illuminator-pill--active'] : []),
                ],
                text: label,
                dataset: { illuminatorStyle: key },
            });
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(active));
            btn.disabled = this.painting;
            btn.addEventListener('click', () => {
                this.style = key;
                this.refresh();
            });
            return btn;
        });

        const paintButton = el('button', {
            className: ['chronicle__export-button', 'chronicle__illuminator-paint'],
            text: this.painting ? 'Painting plate…' : 'Paint Plate',
            ariaLabel: 'Paint an Illuminated Chronicle plate for this day',
        });
        paintButton.type = 'button';
        paintButton.disabled = !configured || busy;
        paintButton.addEventListener('click', () => { void this.paint(context); });

        const actionChildren = [paintButton];
        if (status && !configured) {
            actionChildren.push(el('span', {
                className: 'chronicle__illuminator-hint',
                text: 'Configure a local Gemini API key in Settings to enable painting.',
            }));
            if (this._onOpenSettings) {
                const settingsBtn = el('button', {
                    className: 'chronicle__export-button',
                    text: 'Open Settings',
                });
                settingsBtn.type = 'button';
                settingsBtn.addEventListener('click', () => this._onOpenSettings?.());
                actionChildren.push(settingsBtn);
            }
        } else if (!status) {
            actionChildren.push(el('span', {
                className: 'chronicle__illuminator-hint',
                text: 'Checking local illuminator status…',
            }));
        }

        const modeButtons = Object.entries(ILLUMINATOR_DETAIL_MODES).map(([modeKey, modeLabel]) => {
            const active = modeKey === this.detailMode;
            const btn = el('button', {
                className: [
                    'chronicle__illuminator-mode-pill',
                    ...(active ? ['chronicle__illuminator-mode-pill--active'] : []),
                ],
                text: modeLabel,
                dataset: { illuminatorMode: modeKey },
            });
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(active));
            btn.disabled = this.painting;
            btn.addEventListener('click', () => {
                this.setDetailMode(modeKey);
                this.refresh();
            });
            return btn;
        });

        const fableEl = el('p', { className: 'chronicle__illuminator-fable', text: compiled.fable });
        const promptCodeEl = el('pre', { className: 'chronicle__illuminator-prompt-code', text: compiled.prompt });
        const promptDetails = el('details', { className: 'chronicle__illuminator-prompt-details' }, [
            el('summary', { className: 'chronicle__illuminator-prompt-summary', text: 'Inspect full Nano Banana 3 prompt' }),
            promptCodeEl,
        ]);

        let noteRow = null;
        if (this.detailMode === 'personalized') {
            const noteInput = el('input', {
                className: 'chronicle__illuminator-note-input',
                ariaLabel: 'Optional scene focus or celebration note',
            });
            noteInput.type = 'text';
            noteInput.maxLength = 120;
            noteInput.placeholder = 'Optional day focus (e.g. celebrating v0.74 launch, boss battle at the forge)…';
            noteInput.value = this.dayNote;
            noteInput.disabled = this.painting;
            noteInput.addEventListener('input', () => {
                this.dayNote = noteInput.value;
                const updated = compileChronicleStory(this.buildScene(context));
                fableEl.textContent = updated.fable;
                promptCodeEl.textContent = updated.prompt;
            });
            noteRow = el('div', { className: 'chronicle__illuminator-note-row' }, [noteInput]);
        }

        const isPersonalized = this.detailMode === 'personalized';
        const privacyCopy = isPersonalized
            ? `${ILLUMINATOR_PERSONALIZED_COPY} Choose Strict Zero-PII to omit names, themes, and notes.`
            : 'In Strict Zero-PII, Paint Plate sends Gemini a symbolic scene based on activity counts, sky, and season, plus reference images such as character portraits. It omits the date, project and villager names, commit and release themes, and your note.';

        const nodes = [
            el('div', { className: 'chronicle__illuminator-header' }, [
                el('span', { className: 'chronicle__illuminator-title', text: 'THE ILLUMINATED CHRONICLE' }),
                el('span', { className: 'chronicle__illuminator-mode-group', ariaLabel: 'Story detail mode' }, modeButtons),
            ]),
            el('div', { className: 'chronicle__illuminator-styles', ariaLabel: 'Illustration style' }, styleButtons),
            ...(noteRow ? [noteRow] : []),
            el('div', { className: 'chronicle__illuminator-fable-box' }, [
                el('div', {
                    className: 'chronicle__illuminator-fable-label',
                    text: isPersonalized ? 'LIVE DAY STORY PREVIEW' : 'LIVE ZERO-PII FABLE PREVIEW',
                }),
                fableEl,
                el('p', {
                    className: 'chronicle__illuminator-privacy',
                    text: privacyCopy,
                }),
                promptDetails,
            ]),
            el('div', { className: 'chronicle__illuminator-actions' }, actionChildren),
        ];

        if (this.message) {
            const msg = el('p', {
                className: [
                    'chronicle__illuminator-status',
                    ...(this.tone === 'warn' ? ['chronicle__illuminator-status--warn'] : []),
                    ...(this.tone === 'ok' ? ['chronicle__illuminator-status--ok'] : []),
                ],
                text: this.message,
            });
            msg.setAttribute('role', 'status');
            nodes.push(msg);
        }

        if (this.plates.length > 0) {
            const cards = this.plates.map(plate => {
                const safeUrl = safeIlluminatorPlateUrl(plate?.url);
                const thumb = el('img', { className: 'chronicle__illuminator-thumb' });
                if (safeUrl) thumb.setAttribute('src', safeUrl);
                thumb.setAttribute('alt', plate.styleLabel || 'Illuminated Chronicle plate');
                thumb.setAttribute('decoding', 'async');

                const tapestryBtn = el('button', {
                    className: 'chronicle__export-button',
                    text: 'Export in Tapestry',
                });
                tapestryBtn.type = 'button';
                tapestryBtn.disabled = typeof this._onExportTapestry !== 'function' || !safeUrl;
                tapestryBtn.addEventListener('click', () => { void this.exportPlateInTapestry(plate, context); });

                const ext = plate.ext === 'jpg' || plate.mimeType === 'image/jpeg' ? 'jpg' : 'png';
                const cardActions = [tapestryBtn];
                if (safeUrl) {
                    const downloadLink = el('a', {
                        className: 'chronicle__export-button chronicle__illuminator-download',
                        text: `Download ${ext.toUpperCase()}`,
                    });
                    downloadLink.href = safeUrl;
                    downloadLink.download = `claudeville-plate-${plate.id}.${ext}`;
                    cardActions.push(downloadLink);
                }

                const deleteBtn = el('button', {
                    className: ['chronicle__export-button', 'chronicle__illuminator-delete'],
                    text: 'Delete',
                });
                deleteBtn.type = 'button';
                deleteBtn.addEventListener('click', () => { void this.deletePlate(plate.id, context); });
                cardActions.push(deleteBtn);

                const metaTitle = Array.isArray(plate.projects) && plate.projects.length > 0
                    ? `${plate.styleLabel || plate.style} · ${plate.projects.join(', ')}`
                    : (plate.styleLabel || plate.style);
                return el('article', { className: 'chronicle__illuminator-card', dataset: { plateId: plate.id } }, [
                    thumb,
                    el('div', { className: 'chronicle__illuminator-card-body' }, [
                        el('div', { className: 'chronicle__illuminator-card-meta', text: metaTitle }),
                        el('p', { className: 'chronicle__illuminator-card-fable', text: plate.fable || '' }),
                        el('div', { className: 'chronicle__illuminator-card-actions' }, cardActions),
                    ]),
                ]);
            });
            nodes.push(el('div', { className: 'chronicle__illuminator-gallery' }, [
                el('div', { className: 'chronicle__illuminator-fable-label', text: 'SAVED PLATES FOR THIS DAY' }),
                el('div', { className: 'chronicle__illuminator-cards' }, cards),
            ]));
        }

        return nodes;
    }
}

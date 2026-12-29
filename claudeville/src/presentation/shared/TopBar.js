import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { elapsedTickNow, formatCost, formatNumber, formatWaitAge, shortProjectName, subscribeElapsedText } from './Formatters.js';
import { el, replaceChildren } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { emitAgentSelected } from './AgentSelection.js';
import {
    installReducedMotionOverride,
    readReducedMotionOverride,
    SettingsPanel,
} from './SettingsPanel.js';
import {
    initialVillageState,
    isStale,
    LinkState,
    linkDown,
    linkStatusText,
    snapshotAgeMs,
    staleDeadline,
    VillagePhase,
} from '../../application/VillageState.js';
import { TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { actionableAgents, bucketAgents, bucketForAgent, oldestActionable, waitAnchor } from '../../domain/services/SignalLedger.js';
import { attentionReason } from './AgentPresentation.js';
import { eventShapeSvgPath } from './EventShapes.js';
import { publishReservedRect } from './ReservedRects.js';
import { shortcutBlocked } from './ShortcutGuard.js';
import { OPEN_METEO_URL, VILLAGE_WEATHER_KEY, readVillageWeather, watchVillageWeather, weatherMode } from './VillageWeatherSettings.js';
import {
    HUSH_DURATION_MS,
    RETIRED_SOUND_SETTING_KEYS,
    SOUND_PRESETS,
    SOUND_PRESET_DETAILS,
    SOUND_PRESET_LABELS,
    SOUND_RECALIBRATED_MESSAGE,
    SOUND_SETTING_DEFAULTS,
    SOUND_STEP_MAX,
    presetForMode,
    readPresetVolumeStep,
    readSoundChipSeen,
    readSoundSettings,
    writePresetVolumeStep,
    writeSoundChipSeen,
} from './SoundSettings.js';
import {
    browserStorage,
    SIGNAGE_STORAGE_KEY, SIGNAGE_DEFAULT_MODE, SIGNAGE_EVENT, readSignageMode,
    SPEECH_DISPLAY_STORAGE_KEY, DEFAULT_SPEECH_DISPLAY, SPEECH_DISPLAY_EVENT, readSpeechDisplay,
    HDR_HIGHLIGHTS_DEFAULT,
    HDR_HIGHLIGHTS_EVENT,
    HDR_HIGHLIGHTS_STORAGE_KEY,
    readHdrHighlights,
    writeHdrHighlights,
    SURFACE_RELIEF_DEFAULT,
    SURFACE_RELIEF_EVENT,
    SURFACE_RELIEF_STORAGE_KEY,
    readSurfaceRelief,
} from './DisplaySettings.js';
import { GLASS_STORAGE_KEY, GLASS_DEFAULT_MODE, GLASS_EVENT, readGlassSetting } from '../character-mode/InspectionGlass.js';
import { EVENSONG_EMBLEM_PATH } from './UiAssets.js';

const SETTINGS_MODAL_OWNER = 'topbar-settings';
const UNKNOWN_MODEL_DATE_KEY = 'claudeville.pricing.unknownModelDate';

// The actionable buckets in display precedence (SignalLedger ACTIONABLE_BUCKETS
// order), with the same words and motifs the World's attention plates use,
// and the frame-kit slice (9.5) the lit slot wears when the bucket leads.
export const ATTENTION_PARTS = Object.freeze([
    Object.freeze({ key: 'needsYou', word: 'NEEDS YOU', modifier: 'needs-you', noun: 'waiting for you', motif: 'needs-you', frame: 'cv-frame--attn' }),
    Object.freeze({ key: 'errors', word: 'ERROR', modifier: 'error', noun: 'errored', motif: 'alert', frame: 'cv-frame--attn-error' }),
    Object.freeze({ key: 'quota', word: 'LIMIT', modifier: 'limit', noun: 'rate-limited', motif: 'limit-gate', frame: 'cv-frame--attn-limit' }),
]);
// An 8×8 flake centred on the shared weather icons' 16×16 grid.
const SNOW_PATH = [
    '00011000', '01011010', '00111100', '11100111',
    '11100111', '00111100', '01011010', '00011000',
].map((row, y) => [...row.matchAll(/1+/g)].map(({ 0: run, index }) =>
    `M${index + 4} ${y + 4}h${run.length}v1h-${run.length}Z`).join('')).join('');
const SVG_NS = 'http://www.w3.org/2000/svg';
// The boot-idle build of the sound controller: the idle slot's deadline, and
// the delay where `requestIdleCallback` is missing (Safari).
const AUDIO_ROUTE_IDLE_TIMEOUT_MS = 4000;
const AUDIO_ROUTE_FALLBACK_DELAY_MS = 1500;

const CONNECTION_REASON_COPY = Object.freeze({
    'connection-refused': 'The local session link refused the connection.',
    'econnrefused': 'The local session link refused the connection.',
    'connection-reset': 'The local session link was reset.',
    'econnreset': 'The local session link was reset.',
    'socket-closed': 'The local session link closed unexpectedly.',
    'socket-error': 'The local session link reported a transport problem.',
    'websocket-closed': 'The local session link closed unexpectedly.',
    'initial-sync-failed': 'The initial local session sync did not complete.',
    'message-invalid': 'A session update could not be understood.',
    'delta-baseline-mismatch': 'A session update did not match the last snapshot.',
    'patch-failed': 'A session update could not be applied safely.',
    'watcher-unavailable': 'The local session watcher is unavailable.',
    'watcher-failed': 'The local session watcher could not read session updates.',
    'poll-timeout': 'The local session poll took too long.',
    'session-poll-failed': 'The local session watcher could not refresh sessions.',
    'poll-failed': 'The local session watcher could not complete a refresh.',
    'source-failed': 'A local session source could not be read.',
    'link-silent': 'The local server stopped answering the session link.',
    'resync-timeout': 'A session resync never completed, so the link restarted.',
    'snapshot-unavailable': 'The local server could not send a session snapshot.',
    'timeout': 'The local session link timed out.',
    'timed-out': 'The local session link timed out.',
});

/** Safe operator copy from a normalized code; raw diagnostic text never passes through. */
export function connectionReasonText(code) {
    const normalized = String(code || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    return CONNECTION_REASON_COPY[normalized] || 'Connection interrupted; ClaudeVille will keep retrying locally.';
}

// Every sound key (SoundSettings owns them, the calibration key last, so a
// reset never needs the D5 recalibration) and the view preferences.
export const PERSISTED_SETTING_DEFAULTS = Object.freeze({
    ...SOUND_SETTING_DEFAULTS,
    'cv-auto-camera': '1',
    'cv-ambient-standing': '0',
    'claudeville.alerts.desktop': '0',
    'claudeville.sidebarCollapsed': 'false',
    [HDR_HIGHLIGHTS_STORAGE_KEY]: HDR_HIGHLIGHTS_DEFAULT,
    [SURFACE_RELIEF_STORAGE_KEY]: SURFACE_RELIEF_DEFAULT,
    [SIGNAGE_STORAGE_KEY]: SIGNAGE_DEFAULT_MODE,
    [SPEECH_DISPLAY_STORAGE_KEY]: DEFAULT_SPEECH_DISPLAY,
    [GLASS_STORAGE_KEY]: GLASS_DEFAULT_MODE,
    [VILLAGE_WEATHER_KEY]: 'modeled',
});

function storageValue(storage, key) {
    try { return storage?.getItem(key) ?? null; } catch { return null; }
}

function focusWithoutScroll(element) {
    if (!element?.focus) return;
    try { element.focus({ preventScroll: true }); } catch { element.focus(); }
}

export function readPersistedSettings(storage = browserStorage()) {
    return {
        ...readSoundSettings(storage),
        autoCamera: storageValue(storage, 'cv-auto-camera') !== '0',
        desktopAlerts: storageValue(storage, 'claudeville.alerts.desktop') === '1',
        sidebarCollapsed: storageValue(storage, 'claudeville.sidebarCollapsed') === 'true',
        hdrHighlights: readHdrHighlights(storage),
        surfaceRelief: readSurfaceRelief(storage),
        signage: readSignageMode(storage),
        speechDisplay: readSpeechDisplay(storage),
        glass: readGlassSetting(storage),
        villageWeather: readVillageWeather(storage),
    };
}

// ── Sound chip and popover helpers (plan 7.1–7.3, UX-2/UX-7 copy) ──
const SOUND_PANEL_WIDTH = 308;
const CONNECTION_LEAVE_GRACE_MS = 150;
const SOUND_FIRST_TITLE = 'Sound off — click to choose what you hear';
const SOUND_ARMED_TITLE = 'Sound not started — click anywhere to start it';
const SOUND_ARMED_LINE = 'Waiting for a click — browsers start sound on your first click';

// Before the controller's boot-idle build no context can be running: a
// stored preset reads armed, never playing. The same shape as the
// controller's `soundView()`.
function storedSoundView(storage = browserStorage()) {
    const settings = readSoundSettings(storage);
    const preset = settings.soundPreset;
    const lastPreset = preset !== 'off' ? preset : presetForMode(settings.soundMode);
    const armed = preset !== 'off';
    return {
        available: true,
        preset,
        lastPreset,
        soundState: armed ? 'armed' : 'off',
        volumeStep: readPresetVolumeStep(preset, storage),
        nowLine: armed ? SOUND_ARMED_LINE : '',
        chipTitle: armed ? SOUND_ARMED_TITLE : `Sound off — click to turn on ${SOUND_PRESET_LABELS[lastPreset]}`,
        hushedUntil: null,
        quietActive: false,
        recalibrated: false,
    };
}

// `0.59.0` → `v0.59`; a hotfix keeps its fourth part.
function shortVersion(version) {
    const parts = String(version || '').replace(/^v/i, '').split('.');
    while (parts.length > 2 && parts.at(-1) === '0') parts.pop();
    return `v${parts.join('.')}`;
}

// The agents behind a count, one tip line each; ChromeTooltip keeps newlines.
const TIP_AGENT_LIMIT = 8;
function agentTipLines(agents, factsOf) {
    const lines = agents.slice(0, TIP_AGENT_LIMIT).map(agent => {
        const anchor = waitAnchor(agent);
        return [
            agent.displayName || agent.name || agent.id,
            anchor ? formatWaitAge(Math.max(0, Date.now() - anchor)) : '',
            factsOf(agent),
        ].filter(Boolean).join(' · ');
    });
    if (agents.length > TIP_AGENT_LIMIT) lines.push(`+${agents.length - TIP_AGENT_LIMIT} more`);
    return lines;
}

function unpriced(total) {
    return total?.unpricedTokens > 0 || total?.costState === 'unavailable' || total?.costState === 'partial';
}

function spendLabel(total, day = null) {
    const hourly = Boolean(day);
    const cost = hourly ? total.costPerHour : total.cost;
    const partial = unpriced(total) || (!total.costState && unpriced(day));
    if (partial && !(cost > 0)) return '— unpriced';
    return `~${formatCost(cost)}${hourly ? '/h' : ''}${partial ? ' (partly unpriced)' : ''}`;
}

function attentionGlyph(motif) {
    const glyph = document.createElementNS(SVG_NS, 'svg');
    glyph.setAttribute('class', 'topbar__attn-glyph');
    glyph.setAttribute('viewBox', '4 4 8 8');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.setAttribute('focusable', 'false');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', eventShapeSvgPath(motif));
    glyph.appendChild(path);
    return glyph;
}

// Local wall-clock `HH:MM`.
function clockLabel(ts) {
    const date = new Date(ts);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function stepReadout(step) {
    return `${step} / ${SOUND_STEP_MAX}`;
}

function stepValueText(step) {
    return step > 0 ? `${step} of ${SOUND_STEP_MAX}` : 'Off';
}

// DOM writes only when the value changed (no writes while nothing moved).
function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
}

function setAttr(node, name, value) {
    if (node && node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function setHidden(node, hidden) {
    if (node && node.hidden !== hidden) node.hidden = hidden;
}

function setStyleProperty(node, name, value) {
    const style = node?.style;
    if (style && style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

// The gold share of the volume track (topbar.css `--fill`): Chromium paints
// the track from it, Firefox from ::-moz-range-progress. The fill ends under
// the 8px thumb's centre on a track of any width: 4px + (100% - 8px) × the
// step's share of the range.
export function soundSliderFill(step) {
    const ratio = Math.max(0, Math.min(1, (Number(step) || 0) / SOUND_STEP_MAX));
    return `calc(4px + (100% - 8px) * ${Number(ratio.toFixed(4))})`;
}

function setSliderStep(slider, step) {
    const value = String(step);
    if (slider.input.value !== value) slider.input.value = value;
    setAttr(slider.input, 'aria-valuetext', stepValueText(step));
    setText(slider.value, stepReadout(step));
    setStyleProperty(slider.input, '--fill', soundSliderFill(step));
}

export function resetPersistedSettings(storage = browserStorage()) {
    for (const [key, value] of Object.entries(PERSISTED_SETTING_DEFAULTS)) {
        try { storage?.setItem(key, value); } catch { /* persistence is optional */ }
    }
    for (const key of RETIRED_SOUND_SETTING_KEYS) {
        try { storage?.removeItem?.(key); } catch { /* persistence is optional */ }
    }
    return readPersistedSettings(storage);
}

export function usageCoverage(agents = []) {
    const counts = { observed: 0, partial: 0, unavailable: 0 };
    for (const agent of agents) {
        const availability = TokenUsage.normalize(agent?.tokens).availability;
        counts[availability]++;
    }
    return counts;
}

/**
 * Counts are unknown (not zero) until the first snapshot lands, and stay
 * unknown while a source is unreadable and nothing was read: a failed read
 * is not evidence of an empty village.
 */
function countsPending(state) {
    const phase = state?.phase;
    if (phase === VillagePhase.STARTING || phase === VillagePhase.SYNCING) return true;
    if (phase === VillagePhase.DEGRADED) return !(Number(state?.agentCount) > 0);
    return phase === VillagePhase.FAILED && !state?.link?.lastSnapshotAt;
}

// XP-6 — the doors between the operator's own village and a simulated one:
// the showcase day with its time-lapse, and the plain page back.
export const SIMULATED_VILLAGE_SEARCH = '?sim=1&scenario=readme-showcase&timelapse=1';

export function villageDoorHref(pathname, { simulated = false } = {}) {
    return `${pathname || '/'}${simulated ? SIMULATED_VILLAGE_SEARCH : ''}`;
}

/**
 * The connection chip follows the village phase: it never says LIVE (or
 * lights green) while the village is still syncing, and says DEGRADED while
 * the world says a watchtower is unreadable. A lost or silent link (EN-1)
 * outranks DEGRADED: an outage reads RECONNECTING n or STALE, never as a
 * provider that cannot be read.
 */
export function connectionChip(state, now = Date.now()) {
    // XP-2 — RETOLD sits where SIMULATED does, from the first frame.
    if (state?.retold) return { label: 'RETOLD', state: LinkState.LIVE, stale: false };
    const phase = state?.phase;
    if (phase === VillagePhase.STARTING || phase === VillagePhase.SYNCING) {
        return { label: 'SYNCING', state: LinkState.SYNCING, stale: false };
    }
    if (phase === VillagePhase.DEGRADED && !linkDown(state, now)) {
        return { label: 'DEGRADED', state: LinkState.RECONNECTING, stale: false };
    }
    const stale = isStale(state, now);
    return {
        label: linkStatusText(state, now),
        state: stale ? LinkState.STALE
            : state?.source === 'simulator' ? LinkState.LIVE : state?.link?.state,
        stale,
    };
}

export class TopBar {
    constructor(world, { modal, attention, chronicle, spendLedger, frameAttention, readDashboardAtmosphere, refreshAtmosphere, simulation, onAudioReady, onVisualBeatChange } = {}) {
        this._motionOverride = installReducedMotionOverride();
        this.world = world;
        this.modal = modal || null;
        this.attention = attention || null;
        this.frameAttention = frameAttention;
        this.chronicle = chronicle || null;
        this.spendLedger = spendLedger || null;
        this.readDashboardAtmosphere = readDashboardAtmosphere;
        this.refreshAtmosphere = refreshAtmosphere;
        this._onAudioReady = typeof onAudioReady === 'function' ? onAudioReady : null;
        // V8 — the top bar is chrome over (or above) the World: moments,
        // plates and director framing read its box as occluded screen.
        this._unpublishReservedRect = publishReservedRect('top-bar', document.getElementById('topbar'), {
            frame: document.getElementById('characterMode'),
        });
        this.els = {
            root: document.getElementById('topbar'),
            tokens: document.getElementById('statTokens'),
            clock: document.getElementById('villageClock'),
            working: document.getElementById('badgeWorking'),
            idle: document.getElementById('badgeIdle'),
            waiting: document.getElementById('badgeWaiting'),
            yourMove: document.getElementById('badgeYourMove'),
            connection: document.getElementById('topbarConnection'),
            version: document.querySelector('.topbar__version'),
            soundGroup: document.querySelector('.topbar__sound'),
            soundToggle: document.getElementById('topbarSoundToggle'),
            soundMenu: document.getElementById('topbarSoundMenu'),
            alertsToggle: document.getElementById('topbarAlertsToggle'),
            chronicleBtn: document.getElementById('topbarChronicle'),
            rate: document.getElementById('statRate'),
            rateWrap: document.getElementById('statRateWrap'),
            tokensLabel: document.querySelector('#statRateWrap .topbar__stat-label'),
            fps: document.getElementById('statFps'),
        };
        this.els.center = this.els.root?.querySelector('.topbar__center') || null;
        this._initPopoverCoordination();
        // The centre sits between the brand and the controls on
        // space-between, so an odd free width puts the lit slot (and every
        // tip anchored to it) on a half CSS pixel. One px of right padding,
        // chosen from the unpadded position, keeps its left edge integral.
        this._centerSnap = typeof ResizeObserver === 'function' && this.els.center
            ? new ResizeObserver(() => this._snapCenter())
            : null;
        if (this._centerSnap) {
            this._centerSnap.observe(this.els.root);
            this._centerSnap.observe(this.els.center);
        }
        // The one loud slot counts every agent that needs action — needs-you,
        // errored and rate-limited — one exact numeral per non-zero bucket, in
        // the bucket's status colour, inside a single lit frame. Each numeral
        // rides beside its bucket's motif at 2× (the plates' 8×8 motif).
        this.els.attentionParts = Object.fromEntries(ATTENTION_PARTS.map(({ key, word, modifier, motif }) => {
            const num = el('span', { className: 'topbar__kpi-num', text: '0' });
            const part = el('span', { className: `topbar__attn-part topbar__attn-part--${modifier}` }, [
                el('span', { className: 'topbar__attn-count' }, [attentionGlyph(motif), num]),
                el('span', { className: 'topbar__kpi-cap', text: word }),
            ]);
            part.hidden = true;
            return [key, { part, num }];
        }));
        // W5.5b — the oldest actionable wait (`12m` over `OLDEST`), in the hue
        // of that agent's bucket, aged from `SignalLedger.waitAnchor` (the
        // anchor the plates and sidebar sort by) on the shared 1 Hz tick at
        // minute grain. Hidden with the slot, and when no age is known.
        const ageNum = el('span', { className: 'topbar__kpi-num' });
        const agePart = el('span', { className: 'topbar__attn-part topbar__attn-part--age' }, [
            ageNum,
            el('span', { className: 'topbar__kpi-cap', text: 'OLDEST' }),
        ]);
        agePart.hidden = true;
        this.els.attentionAge = { part: agePart, num: ageNum, modifier: '' };
        this._oldestWaitAnchor = 0;
        this._unsubscribeOldestWait = null;
        this.els.attention = el('span', { className: 'topbar__seg topbar__seg--attention cv-frame cv-frame--attn' },
            [...ATTENTION_PARTS.map(({ key }) => this.els.attentionParts[key].part), agePart]);
        this.els.attention.id = 'badgeAttention';
        this.els.attention.hidden = true;
        this.els.waiting?.parentElement?.parentElement?.prepend(this.els.attention);
        // The tips carry minute-grain ages, so a hover reads them fresh.
        this.els.attention.setAttribute('data-tip', 'Needs action');
        this.els.yourMove?.parentElement?.setAttribute('data-tip', 'Your move');
        this._onCountsEnter = () => this._renderCountTips();
        this.els.center?.addEventListener('pointerenter', this._onCountsEnter);
        this.els.center?.addEventListener('focusin', this._onCountsEnter);
        this._serverChange = null;
        this.timeInterval = null;
        this._lastFps = null;
        this._settingsPanel = null;
        this._hookSeenAtByProvider = new Map();
        for (const agent of world.agents.values()) this._observeHookSignal(agent);
        this._chronicleStatus = 'unknown';
        this._changelogMarkdown = null;
        this._changelogController = null;
        this._destroyed = false;
        this._reactiveFrame = null;
        this._reactiveFrameGeneration = 0;
        this._villageState = initialVillageState();
        this._connectionAnnouncementKey = null;
        this._recoverySweepPending = false;
        this._recoveryBaselineSnapshotAt = null;
        this._lastSweptSnapshotAt = null;
        this._staleTimer = null;
        this.audio = null;
        this._audioLoadPromise = null;
        // The controller is DOM-free (C-UX1): the chip and the popover are
        // this bar's views of its `audio:sound-state`. A click inside them is
        // theirs, never an unlock gesture as well.
        this._audioOptions = {
            simulation,
            onVisualBeatChange,
            world: this._audioWorld(),
            ownsGesture: (target) => Boolean(target && (
                this.els.soundGroup?.contains?.(target) || this._soundEls?.panel?.contains?.(target)
            )),
            reducedMotion: () => this._reducedMotionQuery?.matches === true,
        };
        this._audioIdleHandle = null;
        this._audioIdleTimer = null;
        this.stripProfile = document.documentElement?.dataset?.cvProfile === 'strip';
        this._initSound();
        if (!this.stripProfile) this._scheduleAudioRoute();
        this._bindWorldTools();
        this._initAttentionControls();
        this._initChronicleButton();
        this._initSpendBreakdown();
        this._initSettingsButton();

        this._onUpdate = (agent) => {
            if (this._destroyed) return;
            this._observeHookSignal(agent);
            if (this.world?.agents?.has?.(agent?.id)) this._unknownModelSeenToday(agent);
            this._scheduleReactiveRender();
        };
        eventBus.on(EVENTS.AGENT_ADDED, this._onUpdate);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onUpdate);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onUpdate);

        this._onFps = (fps) => this.renderFps(fps);
        eventBus.on(EVENTS.FPS_UPDATED, this._onFps);
        this._onAtmosphere = snapshot => this._renderWitnessClock(snapshot);
        eventBus.on(EVENTS.ATMOSPHERE_UPDATED, this._onAtmosphere);

        // EN-4: the server came back as another build or boot; this tab
        // still runs the client it loaded. A static chip offers the reload.
        this._onServerChanged = (change) => {
            if (this._destroyed || !change?.to) return;
            this._serverChange = change;
            this._renderServerChange();
        };
        eventBus.on(EVENTS.WS_SERVER_CHANGED, this._onServerChanged);

        this._onVillageState = (state) => {
            if (!state?.link) return;
            this._villageState = state;
            const connected = state.source === 'simulator'
                || (Boolean(state.link.lastSnapshotAt) && !isStale(state)
                    && [LinkState.LIVE, LinkState.POLLING].includes(state.link.state));
            this._applyConnectionChrome(connected);
            this._renderConnection();
            // The first snapshot turns the count placeholders into real numbers.
            if (this._countsPending !== countsPending(state)) this._scheduleReactiveRender();
        };
        eventBus.on(EVENTS.VILLAGE_STATE, this._onVillageState);
        this._onChronicleStatus = (payload = {}) => {
            this._chronicleStatus = String(payload.status || 'unknown');
        };
        eventBus.on(EVENTS.CHRONICLE_STATUS, this._onChronicleStatus);
        this._initConnectionInstrument();

        if (this.modal && this.els.version) {
            this.els.version.dataset.tip = 'View changelog';
            // While the EN-4 chip shows, the version is the reload.
            const activate = () => (this._serverChange ? window.location.reload() : this._openChangelog());
            this._onVersionClick = activate;
            this.els.version.addEventListener('click', this._onVersionClick);
            this._onVersionKeydown = (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    if (e.key === ' ') e.preventDefault();
                    activate();
                }
            };
            this.els.version.addEventListener('keydown', this._onVersionKeydown);
        }

        this._villageWeather = watchVillageWeather({
            simulation,
            onChange: () => this._refreshWitnessClock(),
        });
        this._startTimer();
        this.render();
    }

    _scheduleReactiveRender() {
        if (this._destroyed || this._reactiveFrame !== null) return;
        const generation = ++this._reactiveFrameGeneration;
        const callback = () => {
            if (generation !== this._reactiveFrameGeneration) return;
            this._reactiveFrame = null;
            if (!this._destroyed) this.render();
        };
        const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(callback) : null;
        if (frame === null || frame === undefined) {
            callback();
            return;
        }
        this._reactiveFrame = frame;
    }

    _cancelReactiveFrame() {
        if (this._reactiveFrame === null) return;
        this._reactiveFrameGeneration++;
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._reactiveFrame);
        this._reactiveFrame = null;
    }

    _refreshWitnessClock() {
        const last = this._lastWitnessAtmosphere;
        const snapshot = this.readDashboardAtmosphere?.() ?? (last && this.refreshAtmosphere?.(last));
        this._renderWitnessClock(snapshot);
    }

    _renderWitnessClock(snapshot) {
        const clock = snapshot?.clock;
        const node = this.els.clock;
        if (!node || !clock?.label) return;
        this._lastWitnessAtmosphere = snapshot;
        const weather = snapshot.weather?.frozen ? 'snow' : snapshot.weather?.type || 'clear';
        const source = snapshot.weatherSource;
        const age = source?.ageMinutes == null ? '' : ` · fetched ${formatWaitAge(source.ageMinutes * 60_000)} ago`;
        const usingForecast = source?.kind === 'forecast';
        const sourceLine = usingForecast ? `Real sky · Open-Meteo forecast adapted for the village${age}`
            : source?.kind === 'idyllic' ? 'Idyllic village weather'
                : source?.kind === 'stale' ? `Modeled village weather · Open-Meteo forecast expired${age}`
                    : source ? `Modeled village weather · Open-Meteo forecast unavailable${age}` : 'Modeled village weather';
        const timeline = snapshot.timeline;
        const override = timeline?.hourOverride != null || timeline?.frozen || timeline?.mode === 'fixed'
            ? 'FIXED' : this._villageState.source === 'simulator' ? 'SIM' : '';
        const phase = String(snapshot.phase || '').toUpperCase();
        const signature = `${clock.label}|${phase}|${weather}|${override}|${sourceLine}`;
        if (signature === this._clockSignature) return;
        this._clockSignature = signature;
        node.hidden = false;
        setText(node.querySelector('.topbar__clock-time'), clock.label);
        setText(node.querySelector('.topbar__clock-phase'), phase);
        const tag = node.querySelector('.topbar__clock-override');
        setText(tag, override);
        tag.hidden = !override;
        const glyph = /rain|storm/.test(weather) ? 'weather-rain'
            : /cloud|fog|overcast/.test(weather) ? 'weather-cloud' : 'weather-clear';
        node.querySelector('path').setAttribute('d', weather === 'snow' ? SNOW_PATH : eventShapeSvgPath(glyph));
        const credit = node.querySelector('.topbar__clock-source');
        if (credit && usingForecast) {
            setAttr(credit, 'href', OPEN_METEO_URL);
            node.removeAttribute('tabindex');
        } else if (credit) {
            credit.removeAttribute('href');
            setAttr(node, 'tabindex', '0');
        }
        node.dataset.tip = `${sourceLine} · ${weather}${override ? ` · ${override.toLowerCase()} timeline` : ''}`;
    }

    _bindWorldTools() {
        const lock = document.getElementById('worldReadLock');
        const glass = document.getElementById('worldGlass');
        const controller = new AbortController();
        this._worldToolsController = controller;
        const on = (id, fn) => document.getElementById(id)?.addEventListener('click', fn, { signal: controller.signal });
        on('worldReadLock', () => eventBus.emit(EVENTS.WORLD_READ_UNLOCK));
        on('worldGlass', () => eventBus.emit(EVENTS.WORLD_GLASS_ARM));
        on('theatreWake', () => this.frameAttention?.());
        if (this.stripProfile) {
            const rail = document.getElementById('stripRail');
            if (rail) rail.hidden = false;
            on('stripSound', () => this._toggleSound());
            on('stripAttention', () => this.frameAttention?.());
        }
        if (glass) glass.hidden = readGlassSetting(browserStorage()) !== 'on';
        this._worldToolOff = [
            eventBus.on(EVENTS.WORLD_READ_LOCK, locked => { if (lock) lock.hidden = !locked; }),
            eventBus.on(EVENTS.WORLD_GLASS_ARMED, armed => glass?.setAttribute('aria-pressed', String(armed))),
            eventBus.on(GLASS_EVENT, ({ mode }) => { if (glass) glass.hidden = mode !== 'on'; }),
            eventBus.on(EVENTS.WORLD_THEATRE, () => this._renderWorldRail()),
        ];
    }

    _renderWorldRail(stats) {
        if (!this.stripProfile && !globalThis.document?.documentElement?.dataset?.cvTheatre) return;
        stats ??= this.world.getStats();
        const oldest = this.attention?.list?.()[0] || oldestActionable(this.world.agents);
        const name = oldest && String(oldest.displayName || oldest.name || 'Agent').toUpperCase();
        const wake = document.getElementById(this.stripProfile ? 'stripAttention' : 'theatreWake');
        if (wake) {
            wake.hidden = !oldest;
            if (!oldest) {
                delete wake.dataset.lead;
                if (this.stripProfile) {
                    wake.classList.remove('strip-rail__attention--error', 'strip-rail__attention--limit');
                }
            } else {
                const age = waitAnchor(oldest);
                const detail = this.stripProfile && age ? ' ' + formatWaitAge(Date.now() - age) : '';
                const bucket = bucketForAgent(oldest);
                const part = ATTENTION_PARTS.find(({ key }) => key === bucket) || ATTENTION_PARTS[0];
                const { motif } = part;
                wake.dataset.lead = part.key;
                if (this.stripProfile) {
                    wake.classList.toggle('strip-rail__attention--error', part.key === 'errors');
                    wake.classList.toggle('strip-rail__attention--limit', part.key === 'quota');
                }
                if (wake.dataset.motif !== motif) {
                    const glyph = attentionGlyph(motif);
                    glyph.setAttribute('class', this.stripProfile ? 'strip-rail__attention-icon' : 'topbar__attn-glyph');
                    wake.replaceChildren(glyph, el('span', { className: 'strip-rail__attention-detail' }));
                    wake.dataset.motif = motif;
                }
                const total = Number(stats?.attention) || 0;
                const leadCount = Number(stats?.[part.key]) || 0;
                const headline = leadCount > 0 && leadCount < total
                    ? `${leadCount} ${part.word} (+${total - leadCount})`
                    : `${leadCount || total} ${part.word}`;
                setText(wake.lastElementChild, `${headline} · ${name}${detail}${this.stripProfile ? '' : ' · [A] VIEW'}`);
            }
        }
        if (this.stripProfile) {
            setText(document.getElementById('stripWorking'), this._countsPending ? '–' : String(stats.working));
            const yourMove = document.getElementById('stripYourMove');
            setText(yourMove, this._countsPending ? '–' : String(stats.yourMove || 0));
            if (yourMove?.parentElement) yourMove.parentElement.hidden = !stats.yourMove;
        } else {
            const clock = clockLabel(Date.now());
            const yourMove = stats.yourMove ? ` · ${stats.yourMove} YOUR MOVE` : '';
            setText(document.querySelector('#theatreWhisper span'), `${clock} · ${stats.working} WORKING${yourMove} · PRESS H TO RESTORE`);
        }
    }

    // The `A` hotkey jumps to the longest-waiting actionable agent, and ALERTS
    // opts into desktop notifications from a real user gesture (browsers reject
    // permission prompts otherwise).
    _initAttentionControls() {
        if (!this.attention) return;

        const btn = this.els.alertsToggle;
        if (btn) {
            if (!this.attention.desktopAlertsAvailable) {
                btn.hidden = true;
            } else {
                this._applyAlertsState(this.attention.desktopAlerts);
                this._onAlertsClick = async () => {
                    const on = await this.attention.setDesktopAlerts(!this.attention.desktopAlerts);
                    this._applyAlertsState(on);
                    if (!on && Notification.permission === 'denied') {
                        btn.dataset.tip = 'Blocked by the browser · allow notifications for localhost:4000';
                    }
                };
                btn.addEventListener('click', this._onAlertsClick);
            }
        }

        this._onAttentionKey = (event) => {
            if (event.key !== 'a' && event.key !== 'A') return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (shortcutBlocked(event)) return;
            if (this.frameAttention?.()) {
                event.preventDefault();
                return;
            }
            const agent = this.attention.focusNext();
            if (agent) event.preventDefault();
        };
        document.addEventListener('keydown', this._onAttentionKey);
    }

    _applyAlertsState(on) {
        const btn = this.els.alertsToggle;
        if (!btn) return;
        btn.classList.toggle('topbar__sound-btn--on', Boolean(on));
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.dataset.tip = on ? 'Disable desktop notifications' : 'Enable desktop notifications';
    }

    _initChronicleButton() {
        const btn = this.els.chronicleBtn;
        if (!btn) return;
        if (!this.chronicle) { btn.hidden = true; return; }
        this._onChronicleClick = () => {
            this._closeAllPopovers();
            this.chronicle.open().catch((err) => {
                console.warn('[TopBar] Chronicle unavailable:', err.message);
            });
        };
        btn.addEventListener('click', this._onChronicleClick);
    }

    // Settings sits after the sound group, so the bar's right cluster is
    // the same controls at the same x in World and Dashboard (9.1).
    _initSettingsButton() {
        if (!this.modal || !this.els.root) return;
        const anchor = this.els.soundGroup;
        if (!anchor?.parentElement) return;
        const button = el('button', {
            className: 'topbar__sound-btn topbar__icon-btn topbar__icon-btn--action',
            ariaLabel: 'Open settings',
        });
        button.type = 'button';
        button.dataset.tip = 'Settings and health';
        button.setAttribute('aria-haspopup', 'dialog');
        button.appendChild(el('span', { className: 'topbar__settings-icon' }));
        this._onSettingsClick = () => this._openSettings();
        button.addEventListener('click', this._onSettingsClick);
        anchor.insertAdjacentElement('afterend', button);
        this._settingsButtonEl = button;
    }

    _openSettings({ section = null } = {}) {
        if (!this.modal || this._destroyed) return;
        const fromSound = this._soundPanelOpen?.() === true;
        this._closeAllPopovers();
        // Restore focus to the Sound trigger before Modal.open() snapshots
        // `_previousFocus`, so closing Settings does not drop focus to body.
        if (fromSound && this.els?.soundMenu) focusWithoutScroll(this.els.soundMenu);
        const content = this._buildSettingsContent();
        const panel = this._settingsPanel;
        const onClose = () => {
            if (this._settingsPanel !== panel) return;
            this._settingsPanel = null;
            panel?.destroy();
        };
        if (this.modal.openContent('Settings', content, {
            wide: true,
            owner: SETTINGS_MODAL_OWNER,
            onClose,
        }) === false) return onClose();
        if (section === 'sound') this._settingsPanel?.focusSound?.();
    }

    // SET's SOUND rows and the popover are two views of one controller
    // state (C-UX1): every change goes through the controller, and SET
    // re-reads storage on `audio:sound-state`.
    _buildSettingsContent() {
        this._settingsPanel?.destroy();
        const sound = (apply, stored) => this._soundSetting(apply, stored);
        this._settingsPanel = new SettingsPanel({
            readSettings: () => ({
                ...readPersistedSettings(),
                reducedMotion: readReducedMotionOverride(),
            }),
            onSoundPreset: (preset) => sound(
                audio => audio.setPreset(preset, { fromUser: true }),
                settings => settings.soundPreset,
            ),
            onSoundVolume: (preset, step) => sound(
                audio => (audio.soundView().preset === preset
                    ? audio.setVolumeStep(step)
                    : this._writePresetVolume(preset, step)),
                () => this._writePresetVolume(preset, step),
            ),
            onSoundBackground: (value) => sound(audio => audio.setBackground(value), settings => settings.soundBackground),
            onSoundOutput: (value) => sound(audio => audio.setOutput(value), settings => settings.soundOutput),
            onSoundSoften: (value) => sound(audio => audio.setSoften(value), settings => settings.soundSoften),
            onSoundQuietHours: (value) => sound(audio => audio.setQuietHours(value), settings => settings.soundQuietHours),
            // SND-7: SET's three call previews, at the current volume.
            onSoundTestCall: (kind) => this._withAudio(audio => audio.testCall(kind)),
            onDesktopAlerts: (enabled) => this._setDesktopAlerts(enabled),
            onReducedMotion: (reduced) => this._setReducedMotion(reduced),
            onHdrHighlights: (mode) => this._setHdrHighlights(mode),
            onVillageWeather: (mode) => this._setVillageWeather(mode),
            onReset: () => this._resetSettings(),
            getVillageState: () => this._villageState,
            getChronicleStatus: () => globalThis.window?.__chronicle?.status || this._chronicleStatus,
            getCurrentFps: () => this._lastFps,
            getHookFreshness: (provider, now) => this._hookFreshness(provider, now),
            unknownModelSeenToday: () => this._unknownModelSeenToday(),
            alertsAvailable: this.attention?.desktopAlertsAvailable === true,
        });
        return this._settingsPanel.build();
    }

    // Reset writes every default, then brings the live controller to them:
    // sound Off, every level and listening preference at its default.
    _resetSettings() {
        resetPersistedSettings();
        this._villageWeather.setMode('modeled');
        this._setReducedMotion(false);
        const audio = this.audio;
        if (audio) {
            const defaults = readSoundSettings(browserStorage());
            audio.setPreset('off');
            audio.resetMode?.(defaults.soundMode);
            if (audio.soundView().hushedUntil) audio.resumeFromHush();
            audio.setVolumeStep(readPresetVolumeStep('off', browserStorage()));
            audio.setBackground(defaults.soundBackground);
            audio.setOutput(defaults.soundOutput);
            audio.setSoften(defaults.soundSoften);
            audio.setQuietHours(defaults.soundQuietHours);
        } else {
            this._applySoundView(storedSoundView());
        }
        eventBus.emit(EVENTS.CAMERA_AUTO_CAMERA, { enabled: true });
        eventBus.emit(HDR_HIGHLIGHTS_EVENT, { mode: HDR_HIGHLIGHTS_DEFAULT });
        eventBus.emit(SURFACE_RELIEF_EVENT, { mode: SURFACE_RELIEF_DEFAULT });
        eventBus.emit(SIGNAGE_EVENT, { mode: SIGNAGE_DEFAULT_MODE });
        eventBus.emit(SPEECH_DISPLAY_EVENT, { mode: DEFAULT_SPEECH_DISPLAY });
        eventBus.emit(GLASS_EVENT, { mode: GLASS_DEFAULT_MODE });
        if (this.attention) {
            void this.attention.setDesktopAlerts(false).then((on) => this._applyAlertsState(on));
        }
        const sidebar = document.getElementById('sidebar');
        if (sidebar?.classList.contains('sidebar--collapsed')) {
            document.getElementById('sidebarToggle')?.click();
        }
        this._settingsPanel?.syncControls();
    }

    // One SET sound setter: through the controller once it exists (it
    // persists and applies, returning the stored value), else the stored
    // value as it stands.
    async _soundSetting(apply, stored) {
        try {
            const audio = await this._ensureAudio();
            if (audio && !this._destroyed) return apply(audio);
        } catch (error) {
            console.warn('[TopBar] Audio unavailable:', error.message);
        }
        return stored(readSoundSettings(browserStorage()));
    }

    // A preset that is not the current one keeps its own volume step (7.8);
    // the controller reads it when that preset next plays.
    _writePresetVolume(preset, step) {
        writePresetVolumeStep(preset, step, browserStorage());
        return readPresetVolumeStep(preset, browserStorage());
    }

    async _setDesktopAlerts(enabled) {
        if (!this.attention?.desktopAlertsAvailable) return false;
        const on = await this.attention.setDesktopAlerts(Boolean(enabled));
        this._applyAlertsState(on);
        return on;
    }

    _setReducedMotion(reduced) {
        this._motionOverride = this._motionOverride || installReducedMotionOverride();
        const applied = this._motionOverride?.set(Boolean(reduced)) ?? Boolean(reduced);
        // Soften sudden sounds follows Reduce motion unless set (7.7).
        this.audio?.syncReducedMotion?.();
        return applied;
    }

    // 10.2 — SET persists HDR highlights; the World re-reads it on the event.
    _setHdrHighlights(mode) {
        const kept = writeHdrHighlights(mode);
        eventBus.emit(HDR_HIGHLIGHTS_EVENT, { mode: kept });
        return kept;
    }

    _setVillageWeather(mode) {
        const kept = weatherMode(mode);
        try { window.localStorage?.setItem(VILLAGE_WEATHER_KEY, kept); } catch { /* persistence is optional */ }
        this._villageWeather.setMode(kept);
        return kept;
    }

    _observeHookSignal(agent) {
        if (agent?.signalSource !== 'hook') return;
        const provider = String(agent.provider || '').trim().toLowerCase();
        const at = agent.signalObservedAt;
        if (provider && Number.isFinite(at) && at > (this._hookSeenAtByProvider.get(provider) ?? 0)) {
            this._hookSeenAtByProvider.set(provider, at);
        }
    }

    _hookFreshness(provider, now = Date.now()) {
        const seenAt = this._hookSeenAtByProvider.get(String(provider || '').trim().toLowerCase());
        return Number.isFinite(seenAt) ? Math.max(0, now - seenAt) : null;
    }

    _unknownModelSeenToday(changedAgent = null) {
        const now = Date.now();
        let day = this._unknownModelDay;
        if (!day || now < day.start || now >= day.end) {
            const date = new Date(now);
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const key = `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, '0')}`;
            const start = date.setHours(0, 0, 0, 0);
            const end = date.setHours(24, 0, 0, 0);
            day = this._unknownModelDay = { key, start, end, seen: false };
            try { day.seen = storageValue(globalThis.window?.localStorage, UNKNOWN_MODEL_DATE_KEY) === key; }
            catch { /* Storage may be disabled. */ }
            // Seed once at boot and each local midnight, including agents
            // whose cost did not change in the first poll of the new day.
            if (!day.seen) {
                for (const agent of this.world?.agents?.values?.() || []) {
                    if (agent.cost?.unknownModel === true) {
                        changedAgent = agent;
                        break;
                    }
                }
            }
        }
        if (!day.seen && changedAgent?.cost?.unknownModel === true) {
            day.seen = true;
            queueMicrotask(() => {
                if (this._destroyed || this._unknownModelDay !== day) return;
                try { globalThis.window?.localStorage?.setItem(UNKNOWN_MODEL_DATE_KEY, day.key); }
                catch { /* Keep the in-memory flag even without persistence. */ }
            });
        }
        return day.seen;
    }

    _audioWorld() {
        const { world, attention } = this;
        if (!attention || attention.world !== world) return world;
        // AttentionService replaces its ordered ID set after each refresh.
        // A service attached to a populated world may not have run yet.
        const unprimed = world.agents.size && !attention._known?.size ? attention._known : null;
        return {
            agents: world.agents,
            get actionableIds() {
                return attention._destroyed || attention._known === unprimed ? null : attention._known;
            },
        };
    }

    _closeSettings() {
        if (this.modal?.isOpen(SETTINGS_MODAL_OWNER)) this.modal.close();
    }

    // The signal route (captions, the returning-user unlock, hidden-tab
    // wakes) exists from boot: the controller is built in the first idle
    // slot, at most 4 s after boot. It creates no AudioContext, and the
    // audio modules stay off the critical path (the v0.37 deferral).
    _scheduleAudioRoute() {
        const build = () => {
            this._audioIdleHandle = null;
            this._audioIdleTimer = null;
            if (this._destroyed) return;
            void this._ensureAudio().catch((error) => {
                console.warn('[TopBar] Audio unavailable:', error.message);
                this._applySoundView(storedSoundView());
            });
        };
        if (typeof requestIdleCallback === 'function') {
            this._audioIdleHandle = requestIdleCallback(build, { timeout: AUDIO_ROUTE_IDLE_TIMEOUT_MS });
        } else {
            this._audioIdleTimer = setTimeout(build, AUDIO_ROUTE_FALLBACK_DELAY_MS);
        }
    }

    _cancelAudioRoute() {
        if (this._audioIdleHandle != null && typeof cancelIdleCallback === 'function') {
            cancelIdleCallback(this._audioIdleHandle);
        }
        if (this._audioIdleTimer != null) clearTimeout(this._audioIdleTimer);
        this._audioIdleHandle = null;
        this._audioIdleTimer = null;
    }

    _ensureAudio() {
        if (this.audio) return Promise.resolve(this.audio);
        if (!this._audioLoadPromise) {
            this._audioLoadPromise = import('./AmbientAudioController.js').then((module) => {
                if (this._destroyed) return null;
                this.audio = new module.AmbientAudioController(this._audioOptions);
                // The views start from the controller's state, not only its
                // next change.
                this._applySoundView(this.audio.soundView?.());
                this._onAudioReady?.(this.audio);
                return this.audio;
            }).catch((error) => {
                this._audioLoadPromise = null;
                throw error;
            });
        }
        return this._audioLoadPromise;
    }

    // ── Sound (plan 7.1–7.3, 7.5, 7.6): the note, its chevron and the SOUND
    // popover are views of the controller's one state (`audio:sound-state`,
    // C-UX1); before the boot-idle build they read storage. The group is a
    // constant 44 px, so no sound state moves the bar.
    _initSound() {
        this._soundView = storedSoundView();
        this._soundChipKey = null;
        this._soundTogglePending = false;
        // 7.4: a press on the note (or the presets opening) warms the context
        // and worklets, suspended and silent, ahead of the click that starts
        // sound. Never at boot and never on hover: a pointer passing over the
        // bar must not build an AudioContext and its buffers.
        this._onSoundPrewarm = () => this.audio?.prewarm?.();
        this._buildSoundPanel();
        this._onSoundToggleClick = (event) => {
            event.preventDefault();
            this._onSoundChip();
        };
        this.els.soundToggle?.addEventListener('click', this._onSoundToggleClick);
        this.els.soundGroup?.addEventListener('pointerdown', this._onSoundPrewarm);
        this._onSoundState = (view) => this._applySoundView(view);
        eventBus.on(EVENTS.AUDIO_SOUND_STATE, this._onSoundState);
        // 7.5: the invite's accept runs inside its click, so the activation holds.
        this._onSoundInviteAccepted = ({ bucket } = {}) => this._withAudio((audio) => {
            audio.setPreset('signals', { fromUser: true });
            audio.testCall(bucket);
        });
        eventBus.on(EVENTS.SOUND_INVITE_ACCEPTED, this._onSoundInviteAccepted);
        // SND-2: the armed notice's START SOUND (a click: a user activation).
        this._onSoundStartRequested = () => this._withAudio(audio => audio.startFromUser());
        eventBus.on(EVENTS.SOUND_START_REQUESTED, this._onSoundStartRequested);
        // 7.6: `M` turns sound on and off from anywhere (a key press is a
        // user activation), never from a text field or under a modal.
        this._onSoundKey = (event) => {
            if (event.key !== 'm' && event.key !== 'M') return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (shortcutBlocked(event)) return;
            event.preventDefault();
            this._toggleSound({ announce: true });
        };
        document.addEventListener('keydown', this._onSoundKey);
        this._reducedMotionQuery = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
        this._onReducedMotionChange = () => this.audio?.syncReducedMotion?.();
        this._reducedMotionQuery?.addEventListener?.('change', this._onReducedMotionChange);
        this._renderSoundChip();
    }

    _applySoundView(view) {
        if (!view || this._destroyed) return;
        this._soundView = view;
        this._renderSoundChip();
        if (this._soundPanelOpen()) this._renderSoundPanel();
    }

    // The first-ever click on the note opens the presets instead of picking
    // one (7.1); afterwards it turns sound Off ↔ the last preset.
    _onSoundChip() {
        if (this._destroyed) return;
        if (this._soundView.preset === 'off' && !readSoundChipSeen(browserStorage())) {
            writeSoundChipSeen(browserStorage());
            this._soundChipKey = null;
            this._renderSoundChip();
            this._showSoundPanel();
            return;
        }
        this._toggleSound();
    }

    _toggleSound({ announce = false } = {}) {
        if (this._soundTogglePending) return;
        const toggle = (audio) => {
            audio.toggleFromUser();
            if (!announce) return;
            const { preset } = audio.soundView();
            eventBus.emit(EVENTS.SOUND_STATUS, {
                message: preset === 'off' ? 'Sound off' : `Sound on · ${SOUND_PRESET_LABELS[preset]}`,
            });
        };
        if (this.audio) {
            toggle(this.audio);
            return;
        }
        // A toggle before the boot-idle build waits for the controller; the
        // page's sticky activation carries the gesture across the load.
        this._soundTogglePending = true;
        this.els.soundToggle?.setAttribute('aria-busy', 'true');
        void this._withAudio(toggle).finally(() => {
            this._soundTogglePending = false;
            this.els.soundToggle?.removeAttribute('aria-busy');
        });
    }

    _withAudio(fn) {
        if (this.audio) {
            fn(this.audio);
            return Promise.resolve();
        }
        return this._ensureAudio().then((audio) => {
            if (audio && !this._destroyed) fn(audio);
        }).catch((error) => {
            console.warn('[TopBar] Audio unavailable:', error.message);
        });
    }

    // The chip: `data-sound-state`, its title and pressed state, written
    // only when one of them changed (no DOM writes while nothing moved).
    _renderSoundChip() {
        const button = this.els.soundToggle;
        if (!button) return;
        const view = this._soundView;
        const available = view.available !== false;
        const state = available ? view.soundState : 'off';
        const title = !available
            ? (view.chipTitle || 'Sound unavailable in this browser')
            : (view.preset === 'off' && !readSoundChipSeen(browserStorage()) ? SOUND_FIRST_TITLE : view.chipTitle);
        // SND-2: armed is chosen but not heard, so the toggle reads mixed, never on.
        const pressed = !available || view.preset === 'off' ? 'false' : (state === 'armed' ? 'mixed' : 'true');
        const key = `${state}\u001f${title}\u001f${pressed}\u001f${available}`;
        if (key === this._soundChipKey) return;
        this._soundChipKey = key;
        setAttr(button, 'data-sound-state', state);
        setAttr(button, 'aria-pressed', pressed);
        if (this.stripProfile) document.getElementById('stripSound')?.setAttribute('aria-pressed', pressed);
        button.dataset.tip = title;
        button.disabled = !available;
        if (this.els.soundMenu) this.els.soundMenu.disabled = !available;
    }

    // The SOUND popover (UX-2): heading, the `Listen to` radiogroup, volume,
    // the now line, the recalibration note (D5), the needs-you preview and
    // hush, and a link to SET. Fixed and right-anchored under the chevron, so
    // it escapes the bar's overflow clipping and never covers the NEEDS YOU
    // slot.
    _buildSoundPanel() {
        const trigger = this.els.soundMenu;
        if (!trigger || !document.body) return;
        const panel = el('div', { className: 'topbar__sound-panel cv-frame cv-frame--bg2' });
        panel.id = 'soundPanel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-labelledby', 'soundPanelHeading');
        panel.tabIndex = -1;
        panel.hidden = true;

        const emblem = el('img', { className: 'topbar__sound-emblem' });
        emblem.setAttribute('src', EVENSONG_EMBLEM_PATH);
        emblem.setAttribute('width', '32');
        emblem.setAttribute('height', '32');
        emblem.setAttribute('alt', '');
        emblem.setAttribute('aria-hidden', 'true');
        emblem.setAttribute('decoding', 'async');
        emblem.onerror = () => emblem.remove?.();

        const headingText = el('span', { className: 'topbar__sound-heading-text', text: 'SOUND' });
        headingText.id = 'soundPanelHeading';
        const heading = el('div', { className: 'topbar__sound-heading' }, [emblem, headingText]);

        const presets = el('div', { className: 'topbar__sound-presets' });
        presets.id = 'soundPresets';
        presets.setAttribute('role', 'radiogroup');
        presets.setAttribute('aria-label', 'Listen to');
        const radios = {};
        for (const preset of SOUND_PRESETS) {
            const radio = el('button', { className: 'topbar__sound-preset' }, [
                el('span', { className: 'topbar__sound-preset-name', text: SOUND_PRESET_LABELS[preset] }),
                el('span', { className: 'topbar__sound-preset-detail', text: SOUND_PRESET_DETAILS[preset] }),
            ]);
            radio.type = 'button';
            radio.setAttribute('role', 'radio');
            radio.setAttribute('aria-checked', 'false');
            radio.dataset.preset = preset;
            radio.tabIndex = -1;
            presets.appendChild(radio);
            radios[preset] = radio;
        }

        const volume = this._soundSlider('Volume', 'Volume');
        volume.input.id = 'soundVolume';

        const now = el('div', { className: 'topbar__sound-now' });
        now.id = 'soundNow';
        now.setAttribute('role', 'status');
        const note = el('div', { className: 'topbar__sound-note', text: SOUND_RECALIBRATED_MESSAGE });
        note.hidden = true;

        const preview = this._soundAction('soundPreview', 'PLAY THE NEEDS-YOU BELL');
        const hush = this._soundAction('soundHush', 'HUSH FOR 1 HOUR');
        const actions = el('div', { className: 'topbar__sound-actions' }, [preview, hush]);

        const more = this._soundAction('soundMore', 'MORE IN SETTINGS');
        const footer = el('div', { className: 'topbar__sound-footer' }, [more]);

        panel.append(heading, presets, volume.row, now, note, actions, footer);
        document.body.appendChild(panel);
        this._soundEls = { panel, presets, radios, volume, now, note, actions, preview, hush, more };

        this._onSoundMenuClick = (event) => {
            event.stopPropagation();
            if (this._soundPanelOpen()) this._hideSoundPanel();
            else this._showSoundPanel();
        };
        this._onSoundPanelKeydown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this._hideSoundPanel();
                return;
            }
            if (presets.contains(event.target)) this._onSoundPresetKey(event);
        };
        this._onSoundMenuKeydown = (event) => {
            if (event.key !== 'Escape' || !this._soundPanelOpen()) return;
            event.preventDefault();
            event.stopPropagation();
            this._hideSoundPanel();
        };
        this._onSoundPanelClick = (event) => {
            const radio = event.target?.closest?.('[role="radio"]');
            if (radio && presets.contains(radio)) {
                this._chooseSoundPreset(radio.dataset.preset);
                return;
            }
            if (preview.contains(event.target)) void this._withAudio(audio => audio.playPreviewBell());
            else if (hush.contains(event.target)) this._toggleHush();
            else if (more.contains(event.target)) this._openSettings({ section: 'sound' });
        };
        this._onSoundPanelInput = (event) => this._onSoundSliderInput(event.target);
        this._onSoundFocusOut = (event) => {
            if (!this._soundPanelOpen()) return;
            const next = event.relatedTarget;
            if (next && (panel.contains(next) || this.els.soundGroup?.contains?.(next))) return;
            // Focus that left for elsewhere dismisses the panel without
            // pulling focus back.
            this._hideSoundPanel({ restoreFocus: false });
        };
        this._onSoundOutside = (event) => {
            if (!this._soundPanelOpen()) return;
            if (!panel.contains(event.target) && !this.els.soundGroup?.contains?.(event.target)) {
                this._hideSoundPanel({ restoreFocus: false });
            }
        };
        this._onSoundResize = () => this._hideSoundPanel({ restoreFocus: false });
        const listeners = this._soundPanelListeners = new DisposerRegistry('TopBar sound panel');
        listeners.listen(trigger, 'click', this._onSoundMenuClick);
        listeners.listen(trigger, 'keydown', this._onSoundMenuKeydown);
        listeners.listen(trigger, 'focusout', this._onSoundFocusOut);
        listeners.listen(panel, 'keydown', this._onSoundPanelKeydown);
        listeners.listen(panel, 'click', this._onSoundPanelClick);
        listeners.listen(panel, 'input', this._onSoundPanelInput);
        listeners.listen(panel, 'focusout', this._onSoundFocusOut);
        listeners.listen(document, 'pointerdown', this._onSoundOutside);
        listeners.listen(window, 'resize', this._onSoundResize);
    }

    // A 0–10 step slider row: `n / 10`, `aria-valuetext` `n of 10` or `Off`.
    _soundSlider(name, label) {
        const input = el('input', { className: 'topbar__sound-vol', ariaLabel: name });
        input.type = 'range';
        input.min = '0';
        input.max = String(SOUND_STEP_MAX);
        input.step = '1';
        const value = el('span', { className: 'topbar__sound-value' });
        const row = el('label', { className: 'topbar__sound-row' }, [
            el('span', { className: 'topbar__sound-label', text: label }),
            input,
            value,
        ]);
        return { row, input, value };
    }

    _soundAction(id, text) {
        const button = el('button', { className: 'topbar__sound-btn topbar__sound-action', text });
        button.type = 'button';
        button.id = id;
        return button;
    }

    _soundPanelOpen() {
        return Boolean(this._soundEls && !this._soundEls.panel.hidden);
    }

    _showSoundPanel() {
        if (this._destroyed || !this._soundEls || !this.els.soundMenu) return;
        this._onSoundPrewarm?.();
        this._closeSettings?.();
        this._closeAllPopovers({ except: 'sound' });
        const { panel } = this._soundEls;
        this._positionTopbarPopover(panel, this.els.soundMenu, { width: SOUND_PANEL_WIDTH, align: 'right', gap: 8, avoidDock: true });
        this._renderSoundPanel();
        panel.hidden = false;
        panel.setAttribute?.('data-popover-open', 'true');
        this.els.soundMenu.setAttribute('aria-expanded', 'true');
        focusWithoutScroll(this._soundEls.radios[this._soundView.preset] || panel);
    }

    _hideSoundPanel({ restoreFocus = true } = {}) {
        if (!this._soundPanelOpen()) return;
        this._soundEls.panel.hidden = true;
        this._soundEls.panel.removeAttribute?.('data-popover-open');
        this.els.soundMenu?.setAttribute('aria-expanded', 'false');
        if (restoreFocus) focusWithoutScroll(this.els.soundMenu);
    }

    // Written only while open, and then only what changed.
    _renderSoundPanel() {
        const els = this._soundEls;
        if (!els) return;
        const view = this._soundView;
        const available = view.available !== false;
        const on = available && view.preset !== 'off';
        const hushed = view.soundState === 'hushed';
        const previewable = on && view.preset !== 'townBandOnly';
        this._renderSoundPresets(view.preset);
        setHidden(els.volume.row, !on);
        setSliderStep(els.volume, Number(view.volumeStep) || 0);
        setText(els.now, view.nowLine || '');
        setHidden(els.note, !view.recalibrated);
        setHidden(els.preview, !previewable);
        // Hush drops Town band to Signals (or pauses Town band only) for an
        // hour; while hushed the same button resumes. Quiet hours end on their own.
        const hushable = hushed ? !view.quietActive : on && view.preset !== 'signals';
        setHidden(els.hush, !hushable);
        // Off (or quiet-hours Town band only) with nothing to act on: no empty action row.
        setHidden(els.actions, !previewable && !hushable);
        setText(els.hush, hushed ? 'RESUME NOW' : 'HUSH FOR 1 HOUR');
    }

    // A real radiogroup with a roving tab stop on the checked preset.
    _renderSoundPresets(checked) {
        for (const [preset, radio] of Object.entries(this._soundEls.radios)) {
            const on = preset === checked;
            setAttr(radio, 'aria-checked', on ? 'true' : 'false');
            const tabIndex = on ? 0 : -1;
            if (radio.tabIndex !== tabIndex) radio.tabIndex = tabIndex;
        }
    }

    _onSoundPresetKey(event) {
        const order = SOUND_PRESETS;
        const current = order.indexOf(event.target?.closest?.('[role="radio"]')?.dataset?.preset);
        if (current < 0) return;
        let next = null;
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (current + 1) % order.length;
        else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (current - 1 + order.length) % order.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = order.length - 1;
        if (next == null) return;
        event.preventDefault();
        const preset = order[next];
        focusWithoutScroll(this._soundEls.radios[preset]);
        this._chooseSoundPreset(preset);
    }

    _chooseSoundPreset(preset) {
        if (!SOUND_PRESETS.includes(preset)) return;
        writeSoundChipSeen(browserStorage());
        this._renderSoundPresets(preset);
        void this._withAudio(audio => audio.setPreset(preset, { fromUser: true }));
    }

    _onSoundSliderInput(input) {
        const els = this._soundEls;
        if (!els || input?.type !== 'range') return;
        const step = Math.max(0, Math.min(SOUND_STEP_MAX, Math.round(Number(input.value) || 0)));
        if (input !== els.volume.input) return;
        setSliderStep(els.volume, step);
        void this._withAudio(audio => audio.setVolumeStep(step));
    }

    _toggleHush() {
        void this._withAudio((audio) => {
            if (audio.soundView().soundState === 'hushed') audio.resumeFromHush();
            else audio.hush(HUSH_DURATION_MS);
        });
    }

    // Keep the thin topbar as the glance surface; its TODAY cell opens a
    // stable, inspectable spend map rather than trying to squeeze project names
    // between status badges. Click (rather than hover) also gives keyboard
    // users and operators chasing a spike time to read the rows.
    _initSpendBreakdown() {
        const trigger = this.els.rateWrap;
        if (!trigger || !this.spendLedger) return;
        trigger.tabIndex = 0;
        trigger.setAttribute('role', 'button');
        trigger.setAttribute('aria-haspopup', 'dialog');
        trigger.setAttribute('aria-controls', 'spendBreakdownPanel');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.dataset.tip = 'Open project and provider spend map';
        this._onSpendClick = (event) => {
            event.stopPropagation();
            this._toggleSpendPanel();
        };
        this._onSpendKeydown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this._hideSpendPanel();
            } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                this._toggleSpendPanel();
            }
        };
        this._onSpendPanelKeydown = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            this._hideSpendPanel();
        };
        this._onSpendFocusOut = (event) => {
            if (!this._spendPanelEl || this._spendPanelEl.style.display === 'none') return;
            const next = event.relatedTarget;
            if (next && (this._spendPanelEl.contains?.(next) || trigger.contains?.(next))) return;
            this._hideSpendPanel({ restoreFocus: false });
        };
        this._onSpendOutside = (event) => {
            if (!this._spendPanelEl || this._spendPanelEl.style.display === 'none') return;
            if (!this._spendPanelEl.contains(event.target) && !trigger.contains(event.target)) {
                this._hideSpendPanel({ restoreFocus: false });
            }
        };
        this._onSpendResize = () => this._hideSpendPanel({ restoreFocus: false });
        this._onSpendPanelClick = (event) => {
            const id = event.target?.closest?.('[data-agent-id]')?.dataset.agentId;
            const agent = id ? this.world?.agents?.get?.(id) : null;
            if (!agent) return;
            this._hideSpendPanel({ restoreFocus: false });
            emitAgentSelected(agent);
        };
        trigger.addEventListener('click', this._onSpendClick);
        trigger.addEventListener('keydown', this._onSpendKeydown);
        trigger.addEventListener('focusout', this._onSpendFocusOut);
        document.addEventListener('pointerdown', this._onSpendOutside);
        window.addEventListener('resize', this._onSpendResize);
    }

    render() {
        if (this._destroyed) return;
        this._cancelReactiveFrame();
        const stats = this.world.getStats();
        this._unknownModelSeenToday();

        // Until the first snapshot the counts are unknown, not zero: show '–'.
        const pending = countsPending(this._villageState);
        this._countsPending = pending;
        this.els.center?.classList.toggle('topbar--pending', pending);
        this._renderSpend(pending);
        this._renderCount(this.els.yourMove, stats.yourMove, pending);
        this._renderCount(this.els.working, stats.working, pending);
        this._renderCount(this.els.idle, stats.idle, pending);
        this._renderCount(this.els.waiting, stats.waiting, pending);
        this._renderAttention(stats, pending);
        // Only an open tip needs its agent list rebuilt between pointer entries.
        if (this.els.center?.matches?.(':hover, :focus-within')) this._renderCountTips();
        this._renderWorldRail(stats);

        this._renderActivityRail(stats);
    }

    // Before the first snapshot the slot claims nothing it has not seen. The
    // frame takes the colour of the first lit bucket; every numeral is exact.
    _renderAttention(stats, pending) {
        const frame = this.els.attention;
        if (!frame) return;
        const lit = [];
        for (const { key, noun } of ATTENTION_PARTS) {
            const count = pending ? 0 : Math.max(0, Number(stats?.[key]) || 0);
            const refs = this.els.attentionParts?.[key];
            if (refs) {
                refs.part.hidden = count <= 0;
                setText(refs.num, String(count));
            }
            if (count > 0) lit.push({ key, count, noun });
        }
        frame.hidden = lit.length === 0;
        this._renderOldestWait(lit.length ? this.world : null);
        if (frame.hidden) return;
        const lead = ATTENTION_PARTS.find(({ key }) => key === lit[0].key);
        if (frame.dataset.lead !== lead.key) {
            for (const { frame: slice } of ATTENTION_PARTS) frame.classList.toggle(slice, slice === lead.frame);
            frame.dataset.lead = lead.key;
        }
        frame.dataset.tipKey = 'A';
    }

    // Who the lit slot and the Your-move count hold, longest-waiting first.
    // The counts are exact; the lines say which session to open and why.
    _renderCountTips() {
        const agents = this._countsPending ? [] : this.world?.agents;
        const frame = this.els.attention;
        const urgent = actionableAgents(agents);
        if (frame?.dataset) {
            frame.dataset.tip = [
                `Needs action: ${ATTENTION_PARTS
                    .map(({ key, noun }) => [urgent.filter(agent => bucketForAgent(agent) === key).length, noun])
                    .filter(([count]) => count > 0)
                    .map(([count, noun]) => `${count} ${noun}`)
                    .join(' · ')}`,
                ...agentTipLines(urgent, attentionReason),
                'Frame them',
            ].join('\n');
        }
        const segment = this.els.yourMove?.parentElement;
        if (!segment?.dataset) return;
        const { yourMove } = bucketAgents(agents);
        segment.dataset.tip = [
            yourMove.length ? 'Finished · the next prompt is yours' : 'No finished lead waits for your next prompt',
            ...agentTipLines(yourMove, agent => shortProjectName(agent.repoRoot || agent.projectPath, '')),
        ].join('\n');
    }

    // EN-4 — static, no blink: the version becomes `UPDATED v0.59 · RELOAD`
    // (or `RESTARTED · RELOAD` for the same version), and a press reloads.
    _renderServerChange() {
        const node = this.els.version;
        const change = this._serverChange;
        if (!node || !change) return;
        const version = change.versionChanged && change.to?.version ? shortVersion(change.to.version) : '';
        setText(node, version ? `UPDATED ${version} · RELOAD` : 'RESTARTED · RELOAD');
        node.classList.add('topbar__version--update');
        node.dataset.tip = version
            ? `The server now runs ${version}; this tab still runs the old client. Reload to update.`
            : 'The server restarted; this tab still runs the client it loaded. Reload to pick up any change.';
    }

    // The oldest-wait part: shown only beside lit counts with a known anchor;
    // its text patches on the shared 1 Hz tick, so it never runs ahead of the
    // plate or sidebar age beside it.
    _renderOldestWait(world) {
        const refs = this.els.attentionAge;
        if (!refs) return;
        const agent = world ? oldestActionable(world.agents) : null;
        const anchor = agent ? waitAnchor(agent) : 0;
        this._oldestWaitAnchor = anchor;
        refs.part.hidden = !anchor;
        if (!anchor) {
            this._unsubscribeOldestWait?.();
            this._unsubscribeOldestWait = null;
            return;
        }
        const modifier = ATTENTION_PARTS.find(({ key }) => key === bucketForAgent(agent))?.modifier || '';
        if (refs.modifier !== modifier) {
            if (refs.modifier) refs.part.classList.remove(`topbar__attn-part--${refs.modifier}`);
            if (modifier) refs.part.classList.add(`topbar__attn-part--${modifier}`);
            refs.modifier = modifier;
        }
        if (!this._unsubscribeOldestWait) {
            this._unsubscribeOldestWait = subscribeElapsedText(refs.num, now => (
                this._oldestWaitAnchor ? formatWaitAge(now - this._oldestWaitAnchor) : ''
            ));
        } else {
            setText(refs.num, formatWaitAge(elapsedTickNow() - anchor));
        }
    }

    _renderCount(node, value, pending) {
        if (!node) return;
        const count = Number(value) || 0;
        setText(node, pending ? '–' : String(count));
        node.parentElement?.classList.toggle('topbar__seg--zero', !pending && count === 0);
    }

    // Today's observed spend and the live burn rate — the numbers that answer
    // "am I burning tokens?" (quota headroom stands in the World, on the
    // Runic Tide-Terrace). The old readout summed
    // the lifetime cost of whichever sessions happened to be resident, which
    // moved for reasons that had nothing to do with spending.
    _renderSpend(pending = this._countsPending) {
        const now = Date.now();
        const today = this.spendLedger?.current?.(now) || { tokens: 0, cacheRead: 0, cost: 0 };
        const coverage = usageCoverage(this.world?.agents?.values?.() || []);
        const incomplete = coverage.partial + coverage.unavailable;
        this._coverageNote = [
            incomplete ? `Partial coverage: ${coverage.partial} partial, ${coverage.unavailable} unavailable among current sessions.` : '',
            unpriced(today) ? 'Some observed tokens have no price.' : '',
        ].filter(Boolean).join(' ');
        setText(this.els.tokens, pending ? '–' : formatNumber(today.tokens));
        this.els.rateWrap?.classList.toggle('topbar__seg-stat--zero', !pending && !(today.tokens > 0));

        // Two 11px lines beside the total keep partial coverage visible even
        // with all three incident buckets and a known oldest wait.
        const rate = this.spendLedger?.burnRate?.(now);
        const spendPanelOpen = Boolean(this._spendPanelEl && this._spendPanelEl.style.display !== 'none');
        const rateText = rate ? `${formatNumber(Math.round(rate.tokensPerHour))}/h` : '';
        setText(this.els.rate, pending ? '' : [rateText, unpriced(today) ? 'unpriced' : incomplete ? 'partial' : ''].filter(Boolean).join('\n'));
        // UI-15: a day whose count began late says when (`TOKENS SINCE 18:45`),
        // and the tooltip who counted: the server, page open or not, or without
        // it this browser alone.
        const observed = this.spendLedger?.coverage?.(now);
        const since = Number(observed?.since);
        const sinceText = Number.isFinite(since) && since > (Number(observed?.dayStart) || 0) + 60_000
            ? clockLabel(since) : '';
        setText(this.els.tokensLabel, sinceText ? `TOKENS SINCE ${sinceText}` : 'TOKENS SEEN TODAY');
        if (this.els.rateWrap) {
            const counted = observed?.fromServer
                ? 'New tokens today (cache reads excluded), counted by the ClaudeVille server whether or not a page was open'
                : 'New tokens seen today (cache reads excluded) while ClaudeVille was open in this browser';
            const seen = `${counted}${sinceText ? `, since ${sinceText}` : ''}`;
            this.els.rateWrap.dataset.tip = rate
                ? `${seen}, current cost ${spendLabel(rate, today)} at estimated API rates (revision ${TokenUsage.rateRevision}). Click for project, provider and session detail.`
                : `${seen}. A burn rate appears after a couple of minutes of activity. Click for project, provider and session detail.`;
        }
        if (this.els.rateWrap && this._coverageNote) this.els.rateWrap.dataset.tip += ` ${this._coverageNote}`;
        if (this.els.rateWrap && this.spendLedger) {
            const values = [this.els.tokens?.textContent, this.els.tokensLabel?.textContent, this.els.rate?.textContent?.replace('\n', ', ')];
            setAttr(this.els.rateWrap, 'aria-label', `${values.filter(Boolean).join(' ')}. Open Spend Map`);
        }
        if (spendPanelOpen && !this._spendPanelHeld()) this._renderSpendPanel(now);
    }

    // UI-12: the open popover follows the ledger but holds still under the
    // pointer or a focused row, so a ranked session row is never replaced or
    // reordered between the press and the click.
    _spendPanelHeld() {
        const panel = this._spendPanelEl;
        if (!panel) return false;
        const active = document.activeElement;
        return panel.matches?.(':hover') === true || Boolean(active && active !== panel && panel.contains(active));
    }

    _ensureSpendPanel() {
        if (this._spendPanelEl || !document.body) return;
        this._spendPanelEl = el('div', {
            className: 'topbar__spend-panel cv-frame cv-frame--bg2',
            ariaLabel: 'Spend by project, provider and session',
            style: { display: 'none' },
        });
        this._spendPanelEl.id = 'spendBreakdownPanel';
        this._spendPanelEl.setAttribute('role', 'dialog');
        this._spendPanelEl.tabIndex = -1;
        this._spendPanelEl.addEventListener('keydown', this._onSpendPanelKeydown);
        this._spendPanelEl.addEventListener('focusout', this._onSpendFocusOut);
        this._spendPanelEl.addEventListener('click', this._onSpendPanelClick);
        document.body.appendChild(this._spendPanelEl);
    }

    _toggleSpendPanel() {
        this._ensureSpendPanel();
        if (!this._spendPanelEl) return;
        if (this._spendPanelEl.style.display === 'none') this._showSpendPanel();
        else this._hideSpendPanel();
    }

    _showSpendPanel() {
        if (this._destroyed || !this.els.rateWrap) return;
        this._closeSettings?.();
        this._closeAllPopovers({ except: 'spend' });
        this._ensureSpendPanel();
        this._renderSpendPanel();
        const panel = this._spendPanelEl;
        this._positionTopbarPopover(panel, this.els.rateWrap, { width: 500, align: 'left', gap: 8, avoidDock: true });
        panel.style.display = 'block';
        panel.setAttribute?.('data-popover-open', 'true');
        this.els.rateWrap.setAttribute('aria-expanded', 'true');
        focusWithoutScroll(panel);
    }

    _spendPanelOpen() {
        return Boolean(this._spendPanelEl && this._spendPanelEl.style.display !== 'none');
    }

    _hideSpendPanel({ restoreFocus = true } = {}) {
        const wasOpen = this._spendPanelOpen();
        if (this._spendPanelEl) {
            this._spendPanelEl.style.display = 'none';
            this._spendPanelEl.removeAttribute?.('data-popover-open');
        }
        this.els?.rateWrap?.setAttribute('aria-expanded', 'false');
        if (restoreFocus && wasOpen) focusWithoutScroll(this.els?.rateWrap);
    }

    _renderSpendPanel(now = Date.now()) {
        const panel = this._spendPanelEl;
        if (!panel) return;
        const rollups = this.spendLedger?.rollups?.(now) || this._spendRollups || { projects: [], providers: [] };
        this._spendRollups = rollups;
        const heading = el('div', {
            text: 'SPEND MAP',
            className: 'topbar__spend-heading',
        });
        const defaultRated = this._defaultRatedKeys();
        const hasUnknownModel = defaultRated.projects.size > 0;
        const note = el('div', {
            className: 'topbar__spend-note',
            dataset: { tip: `Estimated API pricing where available · revision ${TokenUsage.rateRevision}` },
        }, [
            `5-minute burn rate first · today observed totals · estimated API pricing, revision ${TokenUsage.rateRevision}. ${this._coverageNote || ''}`,
            hasUnknownModel ? ' ' : null,
            hasUnknownModel ? el('span', { className: 'dash-card__provider-badge', text: 'default rate' }) : null,
        ]);
        const columns = el('div', {
            className: 'topbar__spend-columns',
        }, [
            this._spendSection('PROJECTS', rollups.projects, true, defaultRated),
            this._spendSection('PROVIDERS', rollups.providers, false, defaultRated),
            this._spendJobsSection(rollups.jobs || []),
        ]);
        replaceChildren(panel, [heading, note, columns]);
    }

    // The project and provider rows with a live agent priced at the default
    // rate, gathered in one pass over the roster.
    _defaultRatedKeys() {
        const projects = new Set();
        const providers = new Set();
        for (const agent of this.world?.agents?.values?.() || []) {
            if (agent.cost?.unknownModel !== true) continue;
            projects.add(String(agent.repoRoot || agent.projectPath || '').trim() || 'unattributed');
            providers.add(String(agent.provider || '').trim().toLowerCase() || 'unknown');
        }
        return { projects, providers };
    }

    _spendSection(title, rows, projects, defaultRated = this._defaultRatedKeys()) {
        const section = el('section', {
            className: `topbar__spend-section topbar__spend-section--${projects ? 'projects' : 'providers'}`,
        });
        section.appendChild(el('div', {
            text: title,
            className: 'topbar__spend-section-heading',
        }));

        const visible = (rows || []).slice(0, 5);
        const projectLabels = projects ? this._projectLabels(rows) : null;
        if (visible.length === 0) {
            section.appendChild(el('div', {
                text: 'No sessions observed',
                className: 'topbar__spend-empty',
            }));
            return section;
        }

        for (const row of visible) {
            const name = projects
                ? projectLabels.get(row.key)
                : this._providerLabel(row.key);
            const burning = row.burnRate && row.burnRate.tokensPerHour > 0;
            const activeNoSpend = row.activeSessions > 0 && row.tokens === 0 && row.cost === 0 && !unpriced(row);
            const unknownRate = defaultRated[projects ? 'projects' : 'providers'].has(row.key);
            const primary = burning
                ? `${formatNumber(Math.round(row.burnRate.tokensPerHour))}/h · ${spendLabel(row.burnRate, row)}`
                : activeNoSpend ? 'WATCHING · no spend observed' : 'QUIET';
            const detail = `${formatNumber(row.tokens)} tokens · ${spendLabel(row)}`;
            section.appendChild(el('div', {
                dataset: { tip: `${projects ? row.key : `${name} provider`} · ${detail} · estimated API rates · revision ${TokenUsage.rateRevision}` },
                className: 'topbar__spend-row',
            }, [
                el('div', {
                    text: `${row.activeSessions > 0 ? '◆' : '·'} ${name}`,
                    className: `topbar__spend-name${row.activeSessions > 0 ? ' topbar__spend-name--active' : ''}`,
                }),
                el('div', {}, [
                    el('div', {
                        text: primary,
                        className: `topbar__spend-primary${burning ? ' topbar__spend-primary--burning' : ''}`,
                    }),
                    el('div', {
                        text: detail,
                        className: 'topbar__spend-detail',
                    }),
                    unknownRate ? ' ' : null,
                    unknownRate ? el('span', { className: 'dash-card__provider-badge', text: 'default rate' }) : null,
                ]),
            ]));
        }
        if (rows.length > visible.length) {
            section.appendChild(el('div', {
                text: `+${rows.length - visible.length} quieter ${projects ? 'projects' : 'providers'}`,
                className: 'topbar__spend-more',
            }));
        }
        return section;
    }

    // UI-12: today's spend per job, a lead with its whole crew, costliest first,
    // then by new tokens. A live lead's row is a button that selects it; one
    // that left keeps its banked row, read-only, under the name it last wore.
    _spendJobsSection(rows) {
        const section = el('section', {
            className: 'topbar__spend-section topbar__spend-section--sessions',
        });
        section.appendChild(el('div', {
            text: 'JOBS',
            className: 'topbar__spend-section-heading',
        }));
        const visible = rows.slice(0, 5);
        if (visible.length === 0) {
            section.appendChild(el('div', {
                text: 'No job spend observed',
                className: 'topbar__spend-empty',
            }));
            return section;
        }
        for (const row of visible) {
            const agent = row.live ? this.world?.agents?.get?.(row.key) || null : null;
            const name = agent?.displayName || row.name || 'Unnamed session';
            const project = row.project === 'unattributed' ? 'Unattributed' : shortProjectName(row.project, 'Unattributed');
            const where = `${project} · ${this._providerLabel(row.provider)}${row.crew > 0 ? ` · crew of ${row.crew}` : ''}`;
            const children = [
                el('span', {
                    text: `${agent ? '◆' : '·'} ${name}`,
                    className: `topbar__spend-name${agent ? ' topbar__spend-name--active' : ''}`,
                }),
                el('span', { text: where, className: 'topbar__spend-detail' }),
                el('span', {
                    text: `${spendLabel(row)} · ${formatNumber(row.tokens)} tokens`,
                    className: 'topbar__spend-figures',
                }),
            ];
            const tip = `${name} · ${where} · today ${formatNumber(row.tokens)} new tokens, `
                + `+${formatNumber(row.cacheRead)} cache reads, ${spendLabel(row)} at estimated API rates `
                + `(revision ${TokenUsage.rateRevision})`
                + (row.crew > 0 && !unpriced(row) ? `, of which the crew ~${formatCost(row.crewCost)}` : '')
                + ` · ${agent ? 'click to select' : 'left the village'}`;
            const node = el(agent ? 'button' : 'div', {
                className: 'topbar__spend-session',
                dataset: { tip, agentId: agent ? row.key : undefined },
            }, children);
            if (agent) node.type = 'button';
            section.appendChild(node);
        }
        if (rows.length > visible.length) {
            section.appendChild(el('div', {
                text: `+${rows.length - visible.length} quieter jobs`,
                className: 'topbar__spend-more',
            }));
        }
        return section;
    }

    _projectLabels(rows) {
        const names = new Map();
        const counts = new Map();
        for (const row of rows || []) {
            const name = row.key === 'unattributed' ? 'Unattributed' : shortProjectName(row.key, 'Unattributed');
            names.set(row.key, name);
            counts.set(name, (counts.get(name) || 0) + 1);
        }
        for (const row of rows || []) {
            const name = names.get(row.key);
            if ((counts.get(name) || 0) < 2 || row.key === 'unattributed') continue;
            const parts = String(row.key).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
            names.set(row.key, parts.slice(-2).join('/'));
        }
        return names;
    }

    _providerLabel(provider) {
        const labels = {
            antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grok: 'Grok',
            kimi: 'Kimi', opencode: 'OpenCode', omp: 'OMP', deepseek: 'DeepSeek', zai: 'z.AI', unknown: 'Unknown',
        };
        return labels[provider] || String(provider || 'Unknown');
    }

    // Fault rail: a static 1px red strip on the bar's bevel whose length is the
    // errored share of the fleet. A calm village shows nothing; there is no
    // decorative shimmer.
    _renderActivityRail(stats) {
        if (!this.els.root) return;
        const total = stats.total || 0;
        const erroredRatio = total > 0 ? Math.min(1, (stats.errored || 0) / total) : 0;
        this.els.root.style.setProperty('--cv-rail-errored', `${Math.round(erroredRatio * 100)}%`);
    }

    _initConnectionInstrument() {
        const chip = this.els.connection;
        if (!chip) return;
        chip.tabIndex = 0;
        chip.setAttribute('role', 'button');
        chip.setAttribute('aria-haspopup', 'dialog');
        chip.setAttribute('aria-controls', 'topbarConnectionDetails');
        chip.setAttribute('aria-expanded', 'false');
        // No data-tip: hover and focus open the connection panel itself.
        this._connectionLiveEl = el('span', {
            className: 'topbar__connection-live',
        });
        this._connectionLiveEl.setAttribute('aria-live', 'polite');
        chip.insertAdjacentElement('afterend', this._connectionLiveEl);
        this._connectionPinned = false;
        this._connectionLeaveTimer = null;
        // A hover-opened panel is pinned by a click (not dismissed); a pinned
        // panel toggles closed on the next click.
        this._onConnectionClick = (event) => {
            event.stopPropagation();
            this._ensureConnectionDetails();
            const open = this._connectionPanelEl && this._connectionPanelEl.style.display !== 'none';
            if (open && this._connectionPinned) {
                this._hideConnectionDetails();
                return;
            }
            this._connectionPinned = true;
            this._showConnectionDetails({ focus: true });
        };
        this._onConnectionEnter = () => {
            this._clearConnectionLeaveTimer();
            // Do not dismiss an explicitly opened popover merely by brushing the chip.
            if (this._soundPanelOpen() || this._spendPanelOpen() || this._worldGrammarOpen()) return;
            this._showConnectionDetails({ focus: false });
        };
        this._onConnectionLeave = (event) => {
            if (this._connectionPinned) return;
            if (this._connectionPanelEl?.contains(document.activeElement)) return;
            if (this._connectionPanelEl?.contains(event.relatedTarget)) return;
            this._scheduleConnectionLeave();
        };
        this._onConnectionKeydown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this._hideConnectionDetails();
            } else if (event.target === chip && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                // A pointer hover may have opened the panel without focusing it.
                this._connectionPinned = true;
                this._showConnectionDetails();
            }
        };
        this._onConnectionOutside = (event) => {
            if (this._connectionPanelEl?.contains(event.target) || chip.contains(event.target)) return;
            this._hideConnectionDetails({ restoreFocus: false });
        };
        chip.addEventListener('click', this._onConnectionClick);
        chip.addEventListener('mouseenter', this._onConnectionEnter);
        chip.addEventListener('mouseleave', this._onConnectionLeave);
        chip.addEventListener('keydown', this._onConnectionKeydown);
        document.addEventListener('pointerdown', this._onConnectionOutside);
        if (typeof window !== 'undefined') {
            this._onConnectionResize = () => this._hideConnectionDetails({ restoreFocus: false });
            window.addEventListener('resize', this._onConnectionResize);
        }
        this._renderConnection();
    }

    _renderConnection(now = Date.now()) {
        const chip = this.els.connection;
        if (!chip) return;
        const { label, state, stale } = connectionChip(this._villageState, now);
        setText(chip, label);
        if (this.stripProfile) {
            const live = document.getElementById('stripLive');
            if (live) {
                setText(live, label);
                live.parentElement.className = `strip-rail__live strip-rail__live--${stale ? 'stale' : state}`;
            }
        }
        chip.classList.toggle('topbar__conn--connected', state === LinkState.LIVE);
        chip.classList.toggle('topbar__conn--disconnected', state === LinkState.RECONNECTING);
        chip.classList.toggle('topbar__conn--syncing', state === LinkState.SYNCING);
        chip.classList.toggle('topbar__conn--polling', state === LinkState.POLLING);
        chip.classList.toggle('topbar__conn--reconnecting', state === LinkState.RECONNECTING);
        chip.classList.toggle('topbar__conn--stale', stale);
        const announcementKey = stale ? LinkState.STALE : state;
        if (announcementKey !== this._connectionAnnouncementKey) {
            this._connectionAnnouncementKey = announcementKey;
            setText(this._connectionLiveEl, `Connection ${label}`);
        }
        this._renderConnectionDetails(now);
        if (stale) {
            this._scheduleStaleTick(1000, now);
        } else {
            const deadline = staleDeadline(this._villageState);
            if (deadline > now) this._scheduleStaleTick(deadline - now, now);
            else this._stopStaleTick();
        }
    }

    _scheduleStaleTick(delayMs = 1000, now = Date.now()) {
        if (this._destroyed) return;
        const waitMs = Math.max(1, Math.ceil(delayMs));
        const dueAt = now + waitMs;
        if (this._staleTimer && this._staleTimerDueAt > 0 && this._staleTimerDueAt <= dueAt) return;
        this._stopStaleTick();
        this._staleTimerDueAt = dueAt;
        this._staleTimer = setTimeout(() => {
            this._staleTimer = null;
            this._staleTimerDueAt = 0;
            if (!this._destroyed) this._renderConnection();
        }, waitMs);
    }

    _stopStaleTick() {
        if (!this._staleTimer) return;
        clearTimeout(this._staleTimer);
        this._staleTimer = null;
        this._staleTimerDueAt = 0;
    }

    _ensureConnectionDetails() {
        if (this._connectionPanelEl || !document.body) return;
        this._connectionPanelEl = el('div', {
            className: 'topbar__connection-panel cv-frame cv-frame--bg2',
            ariaLabel: 'Connection details',
            style: { display: 'none' },
        });
        this._connectionPanelEl.id = 'topbarConnectionDetails';
        this._connectionPanelEl.setAttribute('role', 'dialog');
        this._connectionPanelEl.tabIndex = -1;
        this._connectionPanelEl.addEventListener('keydown', this._onConnectionKeydown);
        this._onConnectionPanelEnter = () => this._clearConnectionLeaveTimer();
        this._onConnectionPanelLeave = (event) => {
            if (this._connectionPinned) return;
            if (this._connectionPanelEl.contains(document.activeElement)) return;
            if (this.els.connection?.contains(event.relatedTarget)) return;
            this._scheduleConnectionLeave();
        };
        this._onConnectionFocusOut = (event) => {
            if (this._connectionPanelEl.contains(event.relatedTarget) || this.els.connection?.contains(event.relatedTarget)) return;
            this._hideConnectionDetails({ restoreFocus: false });
        };
        this._connectionPanelEl.addEventListener('focusout', this._onConnectionFocusOut);
        this._connectionPanelEl.addEventListener('mouseenter', this._onConnectionPanelEnter);
        this._connectionPanelEl.addEventListener('mouseleave', this._onConnectionPanelLeave);
        document.body.appendChild(this._connectionPanelEl);
    }

    _showConnectionDetails({ focus = true } = {}) {
        if (this._destroyed || !this.els.connection) return;
        this._ensureConnectionDetails();
        const panel = this._connectionPanelEl;
        if (!panel) return;
        this._clearConnectionLeaveTimer();
        this._closeAllPopovers({ except: 'connection' });
        this._renderConnectionDetails(Date.now(), { force: true });
        this._positionTopbarPopover(panel, this.els.connection, { width: 320, align: 'left', gap: 0, avoidDock: true });
        panel.style.display = 'grid';
        panel.setAttribute?.('data-popover-open', 'true');
        this.els.connection.setAttribute('aria-expanded', 'true');
        if (focus) focusWithoutScroll(panel);
    }

    _hideConnectionDetails({ restoreFocus = true } = {}) {
        this._clearConnectionLeaveTimer();
        this._connectionPinned = false;
        const wasOpen = Boolean(this._connectionPanelEl && this._connectionPanelEl.style.display !== 'none');
        if (this._connectionPanelEl) {
            this._connectionPanelEl.style.display = 'none';
            this._connectionPanelEl.removeAttribute?.('data-popover-open');
        }
        this.els?.connection?.setAttribute('aria-expanded', 'false');
        if (restoreFocus && wasOpen) focusWithoutScroll(this.els?.connection);
    }

    // The panel sits flush at the bar's bottom (44px); a short grace lets the pointer cross
    // the 6px gap from chip to panel without the hover closing it.
    _scheduleConnectionLeave() {
        this._clearConnectionLeaveTimer();
        this._connectionLeaveTimer = setTimeout(() => {
            this._connectionLeaveTimer = null;
            this._hideConnectionDetails({ restoreFocus: false });
        }, CONNECTION_LEAVE_GRACE_MS);
    }

    _clearConnectionLeaveTimer() {
        if (this._connectionLeaveTimer === null || this._connectionLeaveTimer === undefined) return;
        clearTimeout(this._connectionLeaveTimer);
        this._connectionLeaveTimer = null;
    }

    // Drop panels hang from the bar's bottom edge (never inside it), clamp to
    // the viewport and, in the World, drop below the dock they would cover.
    _positionTopbarPopover(panel, triggerEl, { width, align = 'left', gap = 8, avoidDock = true } = {}) {
        const doc = typeof document !== 'undefined' ? document : null;
        const triggerRect = triggerEl.getBoundingClientRect();
        const barRect = (this.els?.root || doc?.getElementById?.('topbar'))?.getBoundingClientRect?.();
        const anchorBottom = barRect && barRect.height > 0 ? barRect.bottom : triggerRect.bottom;
        const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
        const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
        const effectiveWidth = Math.min(width, Math.max(200, vw - 16));
        const preferred = align === 'right' ? triggerRect.right - effectiveWidth : triggerRect.left;
        const left = Math.min(Math.max(8, preferred), Math.max(8, vw - effectiveWidth - 8));
        let top = anchorBottom + gap;
        if (avoidDock) {
            const dock = doc?.getElementById?.('worldDock');
            const dockRect = dock?.getBoundingClientRect?.();
            if (
                dockRect && dockRect.width > 0 && dockRect.height > 0
                && (dock.checkVisibility ? dock.checkVisibility() : true)
                && left < dockRect.right && left + effectiveWidth > dockRect.left
                && top < dockRect.bottom + 8
                // Keep the bar-anchored fallback if dropping below the dock
                // leaves insufficient height in a very short landscape window.
                && vh - (dockRect.bottom + 8) - 8 >= 96
            ) {
                top = dockRect.bottom + 8;
            }
        }
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
        panel.style.maxHeight = `${Math.max(0, Math.floor(vh - Math.round(top) - 8))}px`;
    }

    _isNativePopoverOpen(node) {
        if (typeof node?.hidePopover !== 'function') return false;
        if (typeof node.matches !== 'function') return false;
        try {
            return node.matches(':popover-open') === true;
        } catch {
            return false;
        }
    }

    _worldGrammarOpen() {
        const doc = typeof document !== 'undefined' ? document : null;
        return this._isNativePopoverOpen(doc?.getElementById?.('worldGrammar'));
    }

    // One floating surface at a time: a modal or the World controls card
    // closes the bar's drop panels (Modal.open dispatches cv:modal-open).
    _initPopoverCoordination() {
        this._onModalOpen = () => this._closeAllPopovers({ restoreFocus: false });
        document.addEventListener?.('cv:modal-open', this._onModalOpen);
        this._worldGrammarEl = document.getElementById?.('worldGrammar') || null;
        this._onWorldGrammarToggle = (event) => {
            if (event.newState === 'open') this._closeAllPopovers({ except: 'worldGrammar' });
        };
        this._worldGrammarEl?.addEventListener('toggle', this._onWorldGrammarToggle);
    }

    dismissOpenPanel() {
        const panel = [this._soundEls?.panel, this._spendPanelEl, this._connectionPanelEl]
            .find(node => node?.getAttribute('data-popover-open') === 'true');
        if (!panel) return false;
        // A hover-opened panel must leave focus where it was.
        this._closeAllPopovers({ restoreFocus: panel.contains(document.activeElement) });
        return true;
    }

    // Sound, Spend and Connection are mutually exclusive, and none of them
    // stays open under the World controls card, the chrome tip or a modal.
    _closeAllPopovers({ except = null, restoreFocus = false } = {}) {
        if (except !== 'sound') this._hideSoundPanel({ restoreFocus });
        if (except !== 'spend') this._hideSpendPanel({ restoreFocus });
        if (except !== 'connection') this._hideConnectionDetails({ restoreFocus });
        const doc = typeof document !== 'undefined' ? document : null;
        for (const id of ['worldGrammar', 'cvTip']) {
            if (id === except) continue;
            const node = doc?.getElementById?.(id);
            if (this._isNativePopoverOpen(node)) node.hidePopover();
        }
        if (except && typeof CustomEvent === 'function') {
            doc?.dispatchEvent?.(new CustomEvent('cv:popover-open', { detail: { owner: except } }));
        }
    }

    _renderConnectionDetails(now = Date.now(), { force = false } = {}) {
        const panel = this._connectionPanelEl;
        if (!panel || (!force && panel.style.display === 'none')) return;
        // Polls must not detach the focused return link between Tab and Enter.
        if (document.activeElement !== panel && panel.contains(document.activeElement)) return;
        const link = this._villageState.link;
        const age = snapshotAgeMs(this._villageState, now);
        const snapshot = age === null
            ? 'Last successful snapshot: not received yet'
            : `Last successful snapshot: ${Math.round(age / 1000)}s ago`;
        const rows = [el('div', { text: snapshot })];
        if (link.state === LinkState.RECONNECTING && link.nextRetryAt) {
            const retryMs = Math.max(0, link.nextRetryAt - now);
            rows.push(el('div', { text: `Next retry: in ${Math.ceil(retryMs / 1000)}s` }));
        }
        const code = link.lastErrorCode || this._villageState.failureCode;
        if (code) rows.push(el('div', { text: `Reason: ${connectionReasonText(code)}` }));
        if (this._villageState.retold || this._villageState.source === 'simulator') {
            const back = el('a', { className: 'topbar__connection-return', text: 'RETURN TO YOUR VILLAGE' });
            back.href = villageDoorHref(location.pathname);
            rows.push(back);
        }
        replaceChildren(panel, rows);
    }

    // Connection-loss as a felt chrome event: while offline the whole app
    // desaturates and dashboard cards freeze to a muted, shimmering opacity.
    // On reconnect a single warm gold sweep washes color back across the
    // chrome. The sweep waits for a new successful snapshot and its class is
    // cleared by a fallback timer, including when reduced motion is enabled.
    _applyConnectionChrome(connected) {
        const body = document.body;
        if (!body) return;
        if (!connected && !this._recoverySweepPending) {
            this._recoverySweepPending = true;
            this._recoveryBaselineSnapshotAt = this._villageState.link.lastSnapshotAt;
        }
        body.classList.toggle('cv-offline', !connected);
        const snapshotAt = this._villageState.link.lastSnapshotAt;
        if (connected
            && this._recoverySweepPending
            && snapshotAt
            && snapshotAt !== this._recoveryBaselineSnapshotAt
            && snapshotAt !== this._lastSweptSnapshotAt) {
            this._recoverySweepPending = false;
            this._recoveryBaselineSnapshotAt = snapshotAt;
            this._lastSweptSnapshotAt = snapshotAt;
            this._fireRecoverySweep(body);
        }
    }

    _fireRecoverySweep(body) {
        if (this._sweepTimer) clearTimeout(this._sweepTimer);
        body.classList.remove('cv-reconnect-sweep');
        // Force reflow so re-adding the class restarts the animation.
        void body.offsetWidth;
        body.classList.add('cv-reconnect-sweep');
        this._sweepTimer = setTimeout(() => {
            body.classList.remove('cv-reconnect-sweep');
            this._sweepTimer = null;
        }, 1100);
    }

    // Permanent header instrument; null means suspended, never a fabricated zero.
    renderFps(fps) {
        this._lastFps = typeof fps === 'number' && Number.isFinite(fps) && fps >= 0 ? fps : null;
        const counter = this.els.fps;
        if (!counter) return;
        setText(counter, this._lastFps === null ? 'FPS idle' : `${Math.round(this._lastFps)} FPS`);
        counter.dataset.tip = this._lastFps === null
            ? 'World render loop is idle'
            : 'World render-loop frames per second, averaged over at least 500 ms; includes reused idle frames';
    }

    _startTimer() {
        let dashboardMinute = null;
        this.timeInterval = setInterval(() => {
            if (document.hidden) return;
            this._renderWorldRail();

            const minute = Math.floor(Date.now() / 60_000);
            if (minute === dashboardMinute) return;
            const snapshot = this.readDashboardAtmosphere?.();
            if (!snapshot) return;
            dashboardMinute = minute;
            this._renderWitnessClock(snapshot);
        }, 1000);
    }

    async _openChangelog() {
        if (!this.modal || this._destroyed) return;
        this._closeAllPopovers();
        const request = this.modal.beginRequest();
        if (request === null) return;
        let markdown = this._changelogMarkdown;
        let loadFailed = false;
        if (markdown === null) {
            this._changelogController?.abort?.();
            const controller = new AbortController();
            this._changelogController = controller;
            try {
                const res = await fetch('/api/changelog', { signal: controller.signal });
                if (!res.ok) throw new Error(res.statusText);
                markdown = await res.text();
                this._changelogMarkdown = markdown;
            } catch (err) {
                if (err?.name === 'AbortError') return;
                loadFailed = true;
            } finally {
                if (this._changelogController === controller) this._changelogController = null;
            }
        }
        if (this._destroyed || !this.modal.isRequestCurrent(request)) return;
        const content = loadFailed
            ? el('p', { text: 'Failed to load changelog.' })
            : this._buildChangelogContent(markdown);
        this.modal.openContent('Changelog', content, { wide: true, request });
    }

    _buildChangelogContent(md) {
        const lines = String(md || '').split(/\r?\n/);
        const nodes = [];
        const listStack = [];

        const closeAllLists = () => {
            listStack.length = 0;
        };
        const closeListsAbove = (indent) => {
            while (listStack.length > 0 && listStack.at(-1).indent > indent) {
                listStack.pop();
            }
        };

        for (const line of lines) {
            const trimmed = line.trim();
            if (line.startsWith('# ') || trimmed === '---') {
                closeAllLists();
            } else if (line.startsWith('## ')) {
                closeAllLists();
                const text = line.slice(3).trim();
                const hotfixM = text.match(/^(v[\d.]+)\s+·\s+(.+?)\s+—\s+Hotfix/);
                const namedM = text.match(/^(v[\d.]+)\s+—\s+\*(.+?)\*\s+·\s+(.+)/);
                if (namedM) {
                    const [, ver, name, date] = namedM;
                    nodes.push(el('div', { className: 'cl-release' }, [
                        el('span', { className: 'cl-ver', text: ver }),
                        el('span', { className: 'cl-name', text: name }),
                        el('span', { className: 'cl-date', text: date }),
                    ]));
                } else if (hotfixM) {
                    const [, ver, date] = hotfixM;
                    nodes.push(el('div', { className: ['cl-release', 'cl-release--hotfix'] }, [
                        el('span', { className: 'cl-ver', text: ver }),
                        el('span', { className: 'cl-hotfix-badge', text: 'Hotfix' }),
                        el('span', { className: 'cl-date', text: date }),
                    ]));
                }
            } else {
                const bulletM = line.match(/^([ \t]*)[-*]\s+(.+)$/);
                if (bulletM) {
                    const indent = bulletM[1].replace(/\t/g, '  ').length;
                    closeListsAbove(indent);
                    let top = listStack.at(-1);
                    if (!top) {
                        const ul = el('ul', { className: 'cl-list' });
                        nodes.push(ul);
                        top = { indent, listEl: ul, lastLi: null };
                        listStack.push(top);
                    } else if (indent > top.indent) {
                        const subUl = el('ul', { className: ['cl-list', 'cl-list--nested'] });
                        (top.lastLi || top.listEl).append(subUl);
                        top = { indent, listEl: subUl, lastLi: null };
                        listStack.push(top);
                    }
                    const li = el('li', {}, this._changelogInlineNodes(bulletM[2]));
                    top.listEl.append(li);
                    top.lastLi = li;
                } else if (trimmed === '') {
                    closeAllLists();
                } else {
                    closeAllLists();
                    nodes.push(el('p', {}, this._changelogInlineNodes(line)));
                }
            }
        }
        return nodes;
    }

    _changelogInlineNodes(text) {
        const value = String(text || '');
        const tokenRe = /(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|`[^`\n]+?`)/g;
        const result = [];
        let cursor = 0;
        for (const match of value.matchAll(tokenRe)) {
            const index = match.index ?? 0;
            if (index > cursor) result.push(value.slice(cursor, index));
            const raw = match[0];
            if (raw.startsWith('**')) {
                result.push(el('strong', { text: raw.slice(2, -2) }));
            } else if (raw.startsWith('*')) {
                result.push(el('em', { text: raw.slice(1, -1) }));
            } else {
                result.push(el('code', { text: raw.slice(1, -1) }));
            }
            cursor = index + raw.length;
        }
        if (cursor < value.length) result.push(value.slice(cursor));
        return result;
    }

    _snapCenter() {
        const center = this.els.center;
        if (!center?.isConnected) return;
        const pad = center.style.paddingRight === '1px' ? 1 : 0;
        // Adding 1 px of width moves a space-between item left by 0.5 px.
        const unpaddedLeft = center.getBoundingClientRect().left + pad / 2;
        const next = Math.abs(unpaddedLeft - Math.round(unpaddedLeft)) > 0.25 ? 1 : 0;
        if (next !== pad) center.style.paddingRight = next ? '1px' : '';
    }

    destroy() {
        if (this._destroyed) return this._destroyPromise;
        this._destroyed = true;
        this._unknownModelDay = null;
        const cleanup = new DisposerRegistry('TopBar').add(
            () => this._worldToolsController?.abort(),
            ...(this._worldToolOff || []),
            () => this._villageWeather?.destroy(),
            () => this._cancelReactiveFrame(),
            () => eventBus.off(EVENTS.ATMOSPHERE_UPDATED, this._onAtmosphere),
            () => this._unpublishReservedRect?.(),
            () => this.els.attention?.remove(),
            () => this._unsubscribeOldestWait?.(),
            () => { this._unsubscribeOldestWait = null; },
            () => eventBus.off(EVENTS.WS_SERVER_CHANGED, this._onServerChanged),
            () => clearInterval(this.timeInterval),
            () => { this.timeInterval = null; },
            () => clearTimeout(this._sweepTimer),
            () => { this._sweepTimer = null; },
            () => this._stopStaleTick(),
            () => this._changelogController?.abort?.(),
            () => { this._changelogController = null; },
            () => eventBus.off(EVENTS.AGENT_ADDED, this._onUpdate),
            () => eventBus.off(EVENTS.AGENT_UPDATED, this._onUpdate),
            () => eventBus.off(EVENTS.AGENT_REMOVED, this._onUpdate),
            () => eventBus.off(EVENTS.FPS_UPDATED, this._onFps),
            () => eventBus.off(EVENTS.VILLAGE_STATE, this._onVillageState),
            () => eventBus.off(EVENTS.CHRONICLE_STATUS, this._onChronicleStatus),
            () => this.els.center?.removeEventListener('pointerenter', this._onCountsEnter),
            () => this.els.center?.removeEventListener('focusin', this._onCountsEnter),
            () => this.els.connection?.removeEventListener('click', this._onConnectionClick),
            () => this.els.connection?.removeEventListener('mouseenter', this._onConnectionEnter),
            () => this.els.connection?.removeEventListener('mouseleave', this._onConnectionLeave),
            () => this.els.connection?.removeEventListener('keydown', this._onConnectionKeydown),
            () => this._centerSnap?.disconnect(),
            () => { this._centerSnap = null; },
            () => document.removeEventListener('pointerdown', this._onConnectionOutside),
            () => this._connectionPanelEl?.removeEventListener('focusout', this._onConnectionFocusOut),
            () => this._connectionPanelEl?.removeEventListener('mouseleave', this._onConnectionPanelLeave),
            () => this._connectionPanelEl?.removeEventListener('mouseenter', this._onConnectionPanelEnter),
            () => this._clearConnectionLeaveTimer(),
            () => { if (typeof window !== 'undefined' && this._onConnectionResize) window.removeEventListener('resize', this._onConnectionResize); },
            () => document.removeEventListener?.('cv:modal-open', this._onModalOpen),
            () => this._worldGrammarEl?.removeEventListener('toggle', this._onWorldGrammarToggle),
            () => { this._worldGrammarEl = null; },
            () => this._connectionPanelEl?.removeEventListener('keydown', this._onConnectionKeydown),
            () => this._connectionPanelEl?.remove(),
            () => this._connectionLiveEl?.remove(),
            () => { this._connectionPanelEl = this._connectionLiveEl = null; },
            () => this.els.version?.removeEventListener('click', this._onVersionClick),
            () => this.els.version?.removeEventListener('keydown', this._onVersionKeydown),
            () => this.els.alertsToggle?.removeEventListener('click', this._onAlertsClick),
            () => document.removeEventListener('keydown', this._onAttentionKey),
            () => this.els.chronicleBtn?.removeEventListener('click', this._onChronicleClick),
            () => this._settingsButtonEl?.removeEventListener('click', this._onSettingsClick),
            () => this._settingsButtonEl?.remove(),
            () => { this._settingsButtonEl = null; },
            () => this._settingsPanel?.destroy(),
            () => { this._settingsPanel = null; },
            () => this.els.rateWrap?.removeEventListener('click', this._onSpendClick),
            () => this.els.rateWrap?.removeEventListener('keydown', this._onSpendKeydown),
            () => this.els.rateWrap?.removeEventListener('focusout', this._onSpendFocusOut),
            () => document.removeEventListener('pointerdown', this._onSpendOutside),
            () => window.removeEventListener('resize', this._onSpendResize),
            () => this._spendPanelEl?.removeEventListener('keydown', this._onSpendPanelKeydown),
            () => this._spendPanelEl?.removeEventListener('click', this._onSpendPanelClick),
            () => this._spendPanelEl?.removeEventListener('focusout', this._onSpendFocusOut),
            () => this._spendPanelEl?.remove(),
            () => { this._spendPanelEl = null; },
            () => this._soundPanelListeners?.dispose(),
            () => this._soundEls?.panel.remove(),
            () => { this._soundEls = null; },
            () => this.els.soundToggle?.removeEventListener('click', this._onSoundToggleClick),
            () => this.els.soundGroup?.removeEventListener('pointerdown', this._onSoundPrewarm),
            () => document.removeEventListener('keydown', this._onSoundKey),
            () => eventBus.off(EVENTS.AUDIO_SOUND_STATE, this._onSoundState),
            () => eventBus.off(EVENTS.SOUND_INVITE_ACCEPTED, this._onSoundInviteAccepted),
            () => eventBus.off(EVENTS.SOUND_START_REQUESTED, this._onSoundStartRequested),
            () => this._reducedMotionQuery?.removeEventListener?.('change', this._onReducedMotionChange),
            () => { this._reducedMotionQuery = null; },
            () => this.chronicle?.destroy?.(),
            () => { this.chronicle = null; },
            () => this._cancelAudioRoute(),
            () => { this._audioOptions = null; },
            () => document.body?.classList.remove('cv-offline', 'cv-reconnect-sweep'),
            () => this.audio?.destroy?.(),
        );
        this._destroyPromise = Promise.resolve(cleanup.dispose()).then(() => {});
        this.audio = null;
        return this._destroyPromise;
    }
}

import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { elapsedTickNow, formatWaitAge, shortProjectName, subscribeElapsedText } from './Formatters.js';
import { el } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { storageGet } from './SafeStorage.js';
import {
    installReducedMotionOverride,
    readReducedMotionOverride,
    SettingsPanel,
} from './SettingsPanel.js';
import {
    initialVillageState,
    isStale,
    LinkState,
    VillagePhase,
} from '../../application/VillageState.js';
import { actionableAgents, bucketAgents, bucketForAgent, oldestActionable, waitAnchor } from '../../domain/services/SignalLedger.js';
import { attentionReason } from './AgentPresentation.js';
import { eventShapeSvgPath } from './EventShapes.js';
import { publishReservedRect } from './ReservedRects.js';
import { shortcutBlocked } from './ShortcutGuard.js';
import { OPEN_METEO_URL, VILLAGE_WEATHER_KEY, readVillageWeather, watchVillageWeather, weatherMode } from './VillageWeatherSettings.js';
import {
    RETIRED_SOUND_SETTING_KEYS,
    SOUND_SETTING_DEFAULTS,
    readPresetVolumeStep,
    readSoundSettings,
    writePresetVolumeStep,
} from './SoundSettings.js';
import {
    browserStorage,
    SIGNAGE_STORAGE_KEY, SIGNAGE_DEFAULT_MODE, SIGNAGE_EVENT, readSignageMode,
    SPEECH_DISPLAY_STORAGE_KEY, DEFAULT_SPEECH_DISPLAY, SPEECH_DISPLAY_EVENT, readSpeechDisplay,
    HDR_HIGHLIGHTS_DEFAULT,
    GLASS_DEFAULT_MODE,
    GLASS_EVENT,
    GLASS_STORAGE_KEY,
    HDR_HIGHLIGHTS_EVENT,
    HDR_HIGHLIGHTS_STORAGE_KEY,
    readGlassSetting,
    readHdrHighlights,
    writeHdrHighlights,
    SURFACE_RELIEF_DEFAULT,
    SURFACE_RELIEF_EVENT,
    SURFACE_RELIEF_STORAGE_KEY,
    readSurfaceRelief,
} from './DisplaySettings.js';
import { EVENSONG_EMBLEM_PATH } from './UiAssets.js';
import { ATTENTION_PARTS, attentionGlyph } from './TopBarAttentionParts.js';
import {
    TopBarPopoverController,
    clockLabel,
    focusWithoutScroll,
    setAttr,
    setText,
} from './TopBarPopoverController.js';
import {
    TopBarSoundPopover,
    handleSoundSliderInput,
    hideSoundPanel,
    isSoundPanelOpen,
    renderSoundPanelView,
    renderSoundPresets,
    showSoundPanel,
    soundSliderFill,
    storedSoundView,
} from './TopBarSoundPopover.js';
import {
    TopBarSpendPopover,
    buildSpendJobsSection,
    buildSpendSection,
    defaultRatedKeys,
    ensureSpendPanel,
    hideSpendPanel,
    isSpendPanelOpen,
    renderSpendPanelContent,
    renderSpendSummary,
    showSpendPanel,
    usageCoverage,
} from './TopBarSpendPopover.js';
import {
    SIMULATED_VILLAGE_SEARCH,
    TopBarConnectionPopover,
    connectionChip,
    connectionReasonText,
    villageDoorHref,
} from './TopBarConnectionPopover.js';
import { buildChangelogContent, openTopBarChangelog } from './TopBarChangelog.js';

export {
    ATTENTION_PARTS,
    SIMULATED_VILLAGE_SEARCH,
    connectionChip,
    connectionReasonText,
    soundSliderFill,
    usageCoverage,
    villageDoorHref,
};

const SETTINGS_MODAL_OWNER = 'topbar-settings';
const UNKNOWN_MODEL_DATE_KEY = 'claudeville.pricing.unknownModelDate';

// An 8×8 flake centred on the shared weather icons' 16×16 grid.
const SNOW_PATH = [
    '00011000', '01011010', '00111100', '11100111',
    '11100111', '00111100', '01011010', '00011000',
].map((row, y) => [...row.matchAll(/1+/g)].map(({ 0: run, index }) =>
    `M${index + 4} ${y + 4}h${run.length}v1h-${run.length}Z`).join('')).join('');
// The boot-idle build of the sound controller: the idle slot's deadline, and
// the delay where `requestIdleCallback` is missing (Safari).
const AUDIO_ROUTE_IDLE_TIMEOUT_MS = 4000;
const AUDIO_ROUTE_FALLBACK_DELAY_MS = 1500;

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

export function readPersistedSettings(storage = browserStorage()) {
    return {
        ...readSoundSettings(storage),
        autoCamera: storageGet(storage, 'cv-auto-camera') !== '0',
        desktopAlerts: storageGet(storage, 'claudeville.alerts.desktop') === '1',
        sidebarCollapsed: storageGet(storage, 'claudeville.sidebarCollapsed') === 'true',
        hdrHighlights: readHdrHighlights(storage),
        surfaceRelief: readSurfaceRelief(storage),
        signage: readSignageMode(storage),
        speechDisplay: readSpeechDisplay(storage),
        glass: readGlassSetting(storage),
        villageWeather: readVillageWeather(storage),
    };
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

function createSoundEmblem() {
    const emblem = el('img', { className: 'topbar__sound-emblem' });
    emblem.setAttribute('src', EVENSONG_EMBLEM_PATH);
    emblem.setAttribute('width', '32');
    emblem.setAttribute('height', '32');
    emblem.setAttribute('alt', '');
    emblem.setAttribute('aria-hidden', 'true');
    emblem.setAttribute('decoding', 'async');
    emblem.onerror = () => emblem.remove?.();
    return emblem;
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

export class TopBar {
    constructor(world, { modal, attention, chronicle, spendLedger, frameAttention, frameRemote, readDashboardAtmosphere, refreshAtmosphere, simulation, onAudioReady, onVisualBeatChange } = {}) {
        this._motionOverride = installReducedMotionOverride();
        this.world = world;
        this.modal = modal || null;
        this.attention = attention || null;
        this.frameAttention = frameAttention;
        this.frameRemote = typeof frameRemote === 'function' ? frameRemote : null;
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
            backendNote: document.getElementById('worldBackendNote'),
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
        const remoteNum = el('span', { className: 'topbar__kpi-num', text: '0' });
        const remoteCap = el('span', { className: 'topbar__kpi-cap', text: 'MAC' });
        const remoteBtn = el('button', {
            className: 'topbar__seg topbar__seg--remote',
            ariaLabel: 'Remote agents',
        }, [remoteNum, remoteCap]);
        remoteBtn.id = 'badgeRemoteHost';
        remoteBtn.type = 'button';
        remoteBtn.hidden = true;
        this.els.remoteHost = remoteBtn;
        this.els.remoteHostNum = remoteNum;
        this.els.remoteHostCap = remoteCap;
        this._onRemoteHostClick = () => this.frameRemote?.();
        remoteBtn.addEventListener?.('click', this._onRemoteHostClick);
        this.els.waiting?.parentElement?.parentElement?.append(remoteBtn);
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
        this._staleTimer = null;
        this._staleTimerDueAt = 0;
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
        this._onWorldBackend = payload => this._renderWorldBackend(payload);
        eventBus.on(EVENTS.WORLD_BACKEND, this._onWorldBackend);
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
            onSoundEnergy: (value) => sound(audio => audio.setEnergy(value), settings => settings.soundEnergy),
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
            audio.setEnergy?.(defaults.soundEnergy);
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
            try { day.seen = storageGet(globalThis.window?.localStorage, UNKNOWN_MODEL_DATE_KEY) === key; }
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

    // ── Sound popover delegation ──
    _soundPopover() {
        if (!this._soundPopoverInst) {
            this._soundPopoverInst = new TopBarSoundPopover(this, { createEmblem: createSoundEmblem });
        }
        return this._soundPopoverInst;
    }

    _initSound() { this._soundPopover().init(); }
    _applySoundView(view) { this._soundPopover().applyView(view); }
    _toggleSound(options) { this._soundPopover().toggleSound(options); }
    _soundPanelOpen() { return isSoundPanelOpen(this); }
    _showSoundPanel() { showSoundPanel(this); }
    _hideSoundPanel(options) { hideSoundPanel(this, options); }
    _renderSoundPanel() { renderSoundPanelView(this._soundEls, this._soundView, (preset) => this._renderSoundPresets(preset)); }
    _renderSoundPresets(checked) { renderSoundPresets(this._soundEls?.radios, checked); }
    _onSoundSliderInput(input) { handleSoundSliderInput(this._soundEls, input, (fn) => this._withAudio(fn)); }

    // ── Spend popover delegation ──
    _spendPopover() {
        if (!this._spendPopoverInst) this._spendPopoverInst = new TopBarSpendPopover(this);
        return this._spendPopoverInst;
    }

    _initSpendBreakdown() { this._spendPopover().init(); }
    _renderSpend(pending = this._countsPending) { renderSpendSummary(this, pending); }
    _ensureSpendPanel() {
        if (this._spendPopoverInst) this._spendPopoverInst.ensurePanel();
        else ensureSpendPanel(this);
    }
    _showSpendPanel() { showSpendPanel(this); }
    _spendPanelOpen() { return isSpendPanelOpen(this); }
    _hideSpendPanel(options) { hideSpendPanel(this, options); }
    _renderSpendPanel(now = Date.now()) { renderSpendPanelContent(this, now); }
    _defaultRatedKeys() { return defaultRatedKeys(this.world); }
    _spendSection(title, rows, projects, defaultRated = this._defaultRatedKeys()) {
        return buildSpendSection(title, rows, projects, defaultRated);
    }
    _spendJobsSection(rows) { return buildSpendJobsSection(rows, this.world); }

    // ── Connection popover delegation ──
    _connectionPopover() {
        if (!this._connectionPopoverInst) this._connectionPopoverInst = new TopBarConnectionPopover(this);
        return this._connectionPopoverInst;
    }

    _initConnectionInstrument() { this._connectionPopover().init(); }
    _renderConnection(now = Date.now()) { this._connectionPopover().renderConnection(now); }
    _renderConnectionDetails(now = Date.now(), options) { this._connectionPopover().renderDetails(now, options); }
    _showConnectionDetails(options) { this._connectionPopover().show(options); }
    _hideConnectionDetails(options) { this._connectionPopover().hide(options); }
    _clearConnectionLeaveTimer() { this._connectionPopover().clearLeaveTimer(); }
    _applyConnectionChrome(connected) { this._connectionPopover().applyConnectionChrome(connected); }

    // ── Popover controller delegation ──
    _popoverController() {
        if (!this._popovers) this._popovers = new TopBarPopoverController(this);
        return this._popovers;
    }

    _initPopoverCoordination() {
        const controller = this._popoverController();
        controller.init();
        this._onModalOpen = controller.onModalOpen;
    }

    _positionTopbarPopover(panel, triggerEl, options) {
        this._popoverController().position(panel, triggerEl, options);
    }

    _worldGrammarOpen() { return this._popoverController().worldGrammarOpen(); }
    dismissOpenPanel() { return this._popoverController().dismissOpenPanel(); }
    _closeAllPopovers(options) { this._popoverController().closeAll(options); }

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
        this._renderRemoteHost(pending);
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

    _liveHostSplit() {
        const remote = [];
        let localCount = 0;
        const byHost = new Map();
        for (const agent of this.world?.agents?.values?.() || []) {
            if (!agent || agent.isDeparted) continue;
            if (agent.isRemote) {
                remote.push(agent);
                const label = agent.host?.label || agent.host?.id || 'Remote';
                byHost.set(label, (byHost.get(label) || 0) + 1);
            } else {
                localCount++;
            }
        }
        return { remote, localCount, byHost };
    }

    _renderRemoteHost(pending) {
        const btn = this.els.remoteHost;
        if (!btn) return;
        const { remote, localCount, byHost } = pending
            ? { remote: [], localCount: 0, byHost: new Map() }
            : this._liveHostSplit();
        btn.hidden = remote.length === 0;
        if (btn.hidden) return;
        const hostLabels = [...byHost.keys()];
        const singleLabel = hostLabels.length === 1 ? hostLabels[0] : null;
        const cap = (singleLabel || 'REMOTE').toUpperCase().slice(0, 8);
        setText(this.els.remoteHostNum, String(remote.length));
        setText(this.els.remoteHostCap, cap);
        const summary = singleLabel
            ? `${remote.length} on ${singleLabel}, ${localCount} local`
            : `${remote.length} remote, ${localCount} local`;
        setAttr(btn, 'aria-label', `${summary}. Click to frame`);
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
        if (this.els.remoteHost?.dataset && !this.els.remoteHost.hidden) {
            const { remote, localCount, byHost } = this._liveHostSplit();
            const breakdown = [...byHost.entries()].map(([label, n]) => `${n} on ${label}`).join(' · ');
            this.els.remoteHost.dataset.tip = [
                `${breakdown} · ${localCount} local`,
                ...agentTipLines(remote, agent => shortProjectName(agent.repoRoot || agent.projectPath, '')),
                'Click to frame',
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

    // Fault rail: a static 1px red strip on the bar's bevel whose length is the
    // errored share of the fleet. A calm village shows nothing; there is no
    // decorative shimmer.
    _renderActivityRail(stats) {
        if (!this.els.root) return;
        const total = stats.total || 0;
        const erroredRatio = total > 0 ? Math.min(1, (stats.errored || 0) / total) : 0;
        this.els.root.style.setProperty('--cv-rail-errored', `${Math.round(erroredRatio * 100)}%`);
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

    _renderWorldBackend(payload) {
        const note = this.els.backendNote;
        if (!note) return;
        const { mode, degraded, code } = payload ?? {};
        const backend = { webgl: 'WebGL2', canvas: 'Canvas' }[mode];
        const next = { retrying: 'Retrying in the background.', stopped: 'Reload to try again.' }[code];
        let tip;
        if (degraded === true && backend && next) {
            tip = `WebGPU is unavailable, so the World runs on ${backend}. ${next}`;
        } else if (degraded === true && mode === 'canvas' && code === 'canvas-crash-lock') {
            // Two crashes in two minutes, or one that could not be recorded.
            tip = 'The GPU process crashed, so the World runs on Canvas until you reload.';
        }
        note.removeAttribute('title');
        note.hidden = !tip;
        if (!tip) {
            setText(note, '');
            delete note.dataset.tip;
            note.removeAttribute('aria-label');
            return;
        }
        setText(note, backend.toUpperCase());
        note.dataset.tip = tip;
        setAttr(note, 'aria-label', tip);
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

    _openChangelog() {
        return openTopBarChangelog(this);
    }

    _buildChangelogContent(md) {
        return buildChangelogContent(md);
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
            () => {
                if (this.els.remoteHost && this._onRemoteHostClick) {
                    this.els.remoteHost.removeEventListener?.('click', this._onRemoteHostClick);
                }
                this.els.remoteHost?.remove();
            },
            () => this._unsubscribeOldestWait?.(),
            () => { this._unsubscribeOldestWait = null; },
            () => eventBus.off(EVENTS.WS_SERVER_CHANGED, this._onServerChanged),
            () => clearInterval(this.timeInterval),
            () => { this.timeInterval = null; },
            () => this._changelogController?.abort?.(),
            () => { this._changelogController = null; },
            () => eventBus.off(EVENTS.AGENT_ADDED, this._onUpdate),
            () => eventBus.off(EVENTS.AGENT_UPDATED, this._onUpdate),
            () => eventBus.off(EVENTS.AGENT_REMOVED, this._onUpdate),
            () => eventBus.off(EVENTS.FPS_UPDATED, this._onFps),
            () => eventBus.off(EVENTS.WORLD_BACKEND, this._onWorldBackend),
            () => this._renderWorldBackend(null),
            () => eventBus.off(EVENTS.VILLAGE_STATE, this._onVillageState),
            () => eventBus.off(EVENTS.CHRONICLE_STATUS, this._onChronicleStatus),
            () => this.els.center?.removeEventListener('pointerenter', this._onCountsEnter),
            () => this.els.center?.removeEventListener('focusin', this._onCountsEnter),
            () => this._centerSnap?.disconnect(),
            () => { this._centerSnap = null; },
            () => this._popovers?.destroy(),
            () => { this._popovers = null; this._onModalOpen = null; },
            () => this._connectionPopoverInst?.destroy(),
            () => { this._connectionPopoverInst = null; },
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
            () => this._spendPopoverInst?.destroy(),
            () => { this._spendPopoverInst = null; },
            () => this._soundPopoverInst?.destroy(),
            () => { this._soundPopoverInst = null; },
            () => this.chronicle?.destroy?.(),
            () => { this.chronicle = null; },
            () => this._cancelAudioRoute(),
            () => { this._audioOptions = null; },
            () => this.audio?.destroy?.(),
        );
        this._destroyPromise = Promise.resolve(cleanup.dispose()).then(() => {});
        this.audio = null;
        return this._destroyPromise;
    }
}

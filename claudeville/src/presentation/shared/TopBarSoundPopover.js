import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { el } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { shortcutBlocked } from './ShortcutGuard.js';
import { browserStorage } from './DisplaySettings.js';
import {
    HUSH_DURATION_MS,
    SOUND_PRESETS,
    SOUND_PRESET_DETAILS,
    SOUND_PRESET_LABELS,
    SOUND_RECALIBRATED_MESSAGE,
    SOUND_STEP_MAX,
    presetForMode,
    readPresetVolumeStep,
    readSoundChipSeen,
    readSoundSettings,
    writeSoundChipSeen,
} from './SoundSettings.js';
import {
    bindPopoverDismiss,
    focusWithoutScroll,
    setAttr,
    setHidden,
    setStyleProperty,
    setText,
} from './TopBarPopoverController.js';

// ── Sound chip and popover helpers (plan 7.1–7.3, UX-2/UX-7 copy) ──
const SOUND_PANEL_WIDTH = 308;
const SOUND_FIRST_TITLE = 'Sound off — click to choose what you hear';
const SOUND_ARMED_TITLE = 'Sound not started — click anywhere to start it';
const SOUND_ARMED_LINE = 'Waiting for a click — browsers start sound on your first click';

// Before the controller's boot-idle build no context can be running: a
// stored preset reads armed, never playing. The same shape as the
// controller's `soundView()`.
export function storedSoundView(storage = browserStorage()) {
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

function stepReadout(step) {
    return `${step} / ${SOUND_STEP_MAX}`;
}

function stepValueText(step) {
    return step > 0 ? `${step} of ${SOUND_STEP_MAX}` : 'Off';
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

// A real radiogroup with a roving tab stop on the checked preset.
export function renderSoundPresets(radios, checked) {
    if (!radios) return;
    for (const [preset, radio] of Object.entries(radios)) {
        const on = preset === checked;
        setAttr(radio, 'aria-checked', on ? 'true' : 'false');
        const tabIndex = on ? 0 : -1;
        if (radio.tabIndex !== tabIndex) radio.tabIndex = tabIndex;
    }
}

// Written only while open, and then only what changed.
export function renderSoundPanelView(els, view, applyPresets = (checked) => renderSoundPresets(els?.radios, checked)) {
    if (!els || !view) return;
    const available = view.available !== false;
    const on = available && view.preset !== 'off';
    const hushed = view.soundState === 'hushed';
    const previewable = on && view.preset !== 'townBandOnly';
    applyPresets(view.preset);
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

export function handleSoundSliderInput(els, input, withAudio) {
    if (!els || input?.type !== 'range') return;
    const step = Math.max(0, Math.min(SOUND_STEP_MAX, Math.round(Number(input.value) || 0)));
    if (input !== els.volume.input) return;
    setSliderStep(els.volume, step);
    void withAudio(audio => audio.setVolumeStep(step));
}

export function isSoundPanelOpen(host) {
    return Boolean(host?._soundEls && !host._soundEls.panel.hidden);
}

export function showSoundPanel(host) {
    if (host._destroyed || !host._soundEls || !host.els?.soundMenu) return;
    host._onSoundPrewarm?.();
    host._closeSettings?.();
    host._closeAllPopovers({ except: 'sound' });
    const { panel } = host._soundEls;
    host._positionTopbarPopover(panel, host.els.soundMenu, { width: SOUND_PANEL_WIDTH, align: 'right', gap: 8, avoidDock: true });
    host._renderSoundPanel();
    panel.hidden = false;
    panel.setAttribute?.('data-popover-open', 'true');
    host.els.soundMenu.setAttribute('aria-expanded', 'true');
    focusWithoutScroll(host._soundEls.radios[host._soundView.preset] || panel);
}

export function hideSoundPanel(host, { restoreFocus = true } = {}) {
    if (!isSoundPanelOpen(host)) return;
    host._soundEls.panel.hidden = true;
    host._soundEls.panel.removeAttribute?.('data-popover-open');
    host.els?.soundMenu?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) focusWithoutScroll(host.els?.soundMenu);
}

// A 0–10 step slider row: `n / 10`, `aria-valuetext` `n of 10` or `Off`.
function buildSoundSlider(name, label) {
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

function buildSoundAction(id, text) {
    const button = el('button', { className: 'topbar__sound-btn topbar__sound-action', text });
    button.type = 'button';
    button.id = id;
    return button;
}

// ── Sound (plan 7.1–7.3, 7.5, 7.6): the note, its chevron and the SOUND
// popover are views of the controller's one state (`audio:sound-state`,
// C-UX1); before the boot-idle build they read storage. The group is a
// constant 44 px, so no sound state moves the bar.
export class TopBarSoundPopover {
    constructor(host, { createEmblem } = {}) {
        this.host = host;
        this._createEmblem = createEmblem || null;
        this._listeners = null;
        this._reducedMotionQuery = null;
    }

    init() {
        const { host } = this;
        host._soundView = storedSoundView();
        host._soundChipKey = null;
        host._soundTogglePending = false;
        // 7.4: a press on the note (or the presets opening) warms the context
        // and worklets, suspended and silent, ahead of the click that starts
        // sound. Never at boot and never on hover: a pointer passing over the
        // bar must not build an AudioContext and its buffers.
        host._onSoundPrewarm = () => host.audio?.prewarm?.();

        const listeners = this._listeners = new DisposerRegistry('TopBar sound popover');
        this._buildPanel(listeners);

        const onSoundToggleClick = (event) => {
            event.preventDefault();
            this.onChipClick();
        };
        if (host.els.soundToggle) listeners.listen(host.els.soundToggle, 'click', onSoundToggleClick);
        if (host.els.soundGroup) listeners.listen(host.els.soundGroup, 'pointerdown', host._onSoundPrewarm);

        const onSoundState = (view) => this.applyView(view);
        const onSoundInviteAccepted = ({ bucket } = {}) => host._withAudio((audio) => {
            audio.setPreset('signals', { fromUser: true });
            audio.testCall(bucket);
        });
        const onSoundStartRequested = () => host._withAudio(audio => audio.startFromUser());
        listeners.add(
            eventBus.on(EVENTS.AUDIO_SOUND_STATE, onSoundState),
            eventBus.on(EVENTS.SOUND_INVITE_ACCEPTED, onSoundInviteAccepted),
            eventBus.on(EVENTS.SOUND_START_REQUESTED, onSoundStartRequested),
        );

        // 7.6: `M` turns sound on and off from anywhere (a key press is a
        // user activation), never from a text field or under a modal.
        const onSoundKey = (event) => {
            if (event.key !== 'm' && event.key !== 'M') return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (shortcutBlocked(event)) return;
            event.preventDefault();
            this.toggleSound({ announce: true });
        };
        listeners.listen(document, 'keydown', onSoundKey);

        this._reducedMotionQuery = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
        host._reducedMotionQuery = this._reducedMotionQuery;
        const onReducedMotionChange = () => host.audio?.syncReducedMotion?.();
        if (this._reducedMotionQuery?.addEventListener) {
            this._reducedMotionQuery.addEventListener('change', onReducedMotionChange);
            listeners.add(() => this._reducedMotionQuery?.removeEventListener?.('change', onReducedMotionChange));
        }
        this.renderChip();
    }

    // The SOUND popover (UX-2): heading, the `Listen to` radiogroup, volume,
    // the now line, the recalibration note (D5), the needs-you preview and
    // hush, and a link to SET. Fixed and right-anchored under the chevron, so
    // it escapes the bar's overflow clipping and never covers the NEEDS YOU
    // slot.
    _buildPanel(listeners) {
        const { host } = this;
        const trigger = host.els.soundMenu;
        if (!trigger || !document.body) return;

        const panel = el('div', { className: 'topbar__sound-panel cv-frame cv-frame--bg2' });
        panel.id = 'soundPanel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-labelledby', 'soundPanelHeading');
        panel.tabIndex = -1;
        panel.hidden = true;

        const headingText = el('span', { className: 'topbar__sound-heading-text', text: 'SOUND' });
        headingText.id = 'soundPanelHeading';
        const emblem = this._createEmblem?.() || null;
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

        const volume = buildSoundSlider('Volume', 'Volume');
        volume.input.id = 'soundVolume';

        const now = el('div', { className: 'topbar__sound-now' });
        now.id = 'soundNow';
        now.setAttribute('role', 'status');
        const note = el('div', { className: 'topbar__sound-note', text: SOUND_RECALIBRATED_MESSAGE });
        note.hidden = true;

        const preview = buildSoundAction('soundPreview', 'PLAY THE NEEDS-YOU BELL');
        const hush = buildSoundAction('soundHush', 'HUSH FOR 1 HOUR');
        const actions = el('div', { className: 'topbar__sound-actions' }, [preview, hush]);

        const more = buildSoundAction('soundMore', 'MORE IN SETTINGS');
        const footer = el('div', { className: 'topbar__sound-footer' }, [more]);

        panel.append(heading, presets, volume.row, now, note, actions, footer);
        document.body.appendChild(panel);
        host._soundEls = { panel, presets, radios, volume, now, note, actions, preview, hush, more };

        const dismiss = bindPopoverDismiss({
            trigger,
            containsTarget: (node) => Boolean(panel.contains(node) || host.els.soundGroup?.contains?.(node)),
            isOpen: () => host._soundPanelOpen(),
            onClose: (opts) => host._hideSoundPanel(opts),
            onPanelKeydown: (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    host._hideSoundPanel();
                    return;
                }
                if (presets.contains(event.target)) this._onPresetKey(event);
            },
            listeners,
        });
        dismiss.attachPanel(panel);

        listeners.listen(trigger, 'click', (event) => {
            event.stopPropagation();
            if (host._soundPanelOpen()) host._hideSoundPanel();
            else host._showSoundPanel();
        });
        listeners.listen(panel, 'click', (event) => {
            const radio = event.target?.closest?.('[role="radio"]');
            if (radio && presets.contains(radio)) {
                this.choosePreset(radio.dataset.preset);
                return;
            }
            if (preview.contains(event.target)) void host._withAudio(audio => audio.playPreviewBell());
            else if (hush.contains(event.target)) this.toggleHush();
            else if (more.contains(event.target)) host._openSettings({ section: 'sound' });
        });
        listeners.listen(panel, 'input', (event) => host._onSoundSliderInput(event.target));
    }

    applyView(view) {
        const { host } = this;
        if (!view || host._destroyed) return;
        host._soundView = view;
        this.renderChip();
        if (host._soundPanelOpen()) host._renderSoundPanel();
    }

    // The first-ever click on the note opens the presets instead of picking
    // one (7.1); afterwards it turns sound Off ↔ the last preset.
    onChipClick() {
        const { host } = this;
        if (host._destroyed) return;
        if (host._soundView.preset === 'off' && !readSoundChipSeen(browserStorage())) {
            writeSoundChipSeen(browserStorage());
            host._soundChipKey = null;
            this.renderChip();
            host._showSoundPanel();
            return;
        }
        this.toggleSound();
    }

    toggleSound({ announce = false } = {}) {
        const { host } = this;
        if (host._soundTogglePending) return;
        const toggle = (audio) => {
            audio.toggleFromUser();
            if (!announce) return;
            const { preset } = audio.soundView();
            eventBus.emit(EVENTS.SOUND_STATUS, {
                message: preset === 'off' ? 'Sound off' : `Sound on · ${SOUND_PRESET_LABELS[preset]}`,
            });
        };
        if (host.audio) {
            toggle(host.audio);
            return;
        }
        // A toggle before the boot-idle build waits for the controller; the
        // page's sticky activation carries the gesture across the load.
        host._soundTogglePending = true;
        host.els.soundToggle?.setAttribute('aria-busy', 'true');
        void host._withAudio(toggle).finally(() => {
            host._soundTogglePending = false;
            host.els.soundToggle?.removeAttribute('aria-busy');
        });
    }

    // The chip: `data-sound-state`, its title and pressed state, written
    // only when one of them changed (no DOM writes while nothing moved).
    renderChip() {
        const { host } = this;
        const button = host.els?.soundToggle;
        if (!button) return;
        const view = host._soundView;
        const available = view.available !== false;
        const state = available ? view.soundState : 'off';
        const title = !available
            ? (view.chipTitle || 'Sound unavailable in this browser')
            : (view.preset === 'off' && !readSoundChipSeen(browserStorage()) ? SOUND_FIRST_TITLE : view.chipTitle);
        // SND-2: armed is chosen but not heard, so the toggle reads mixed, never on.
        const pressed = !available || view.preset === 'off' ? 'false' : (state === 'armed' ? 'mixed' : 'true');
        const key = `${state}\u001f${title}\u001f${pressed}\u001f${available}`;
        if (key === host._soundChipKey) return;
        host._soundChipKey = key;
        setAttr(button, 'data-sound-state', state);
        setAttr(button, 'aria-pressed', pressed);
        if (host.stripProfile) document.getElementById('stripSound')?.setAttribute('aria-pressed', pressed);
        button.dataset.tip = title;
        button.disabled = !available;
        if (host.els.soundMenu) host.els.soundMenu.disabled = !available;
    }

    _onPresetKey(event) {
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
        focusWithoutScroll(this.host._soundEls.radios[preset]);
        this.choosePreset(preset);
    }

    choosePreset(preset) {
        if (!SOUND_PRESETS.includes(preset)) return;
        writeSoundChipSeen(browserStorage());
        this.host._renderSoundPresets(preset);
        void this.host._withAudio(audio => audio.setPreset(preset, { fromUser: true }));
    }

    toggleHush() {
        void this.host._withAudio((audio) => {
            if (audio.soundView().soundState === 'hushed') audio.resumeFromHush();
            else audio.hush(HUSH_DURATION_MS);
        });
    }

    destroy() {
        this._listeners?.dispose();
        this._listeners = null;
        this._reducedMotionQuery = null;
        this.host._reducedMotionQuery = null;
        this.host._soundEls?.panel?.remove?.();
        this.host._soundEls = null;
    }
}

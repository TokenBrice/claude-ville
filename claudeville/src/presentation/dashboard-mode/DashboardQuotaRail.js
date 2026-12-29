import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { bucketWord, providerPresentation } from '../shared/AgentPresentation.js';
import { replaceChildren } from '../shared/DomSafe.js';
import { subscribeElapsedText } from '../shared/Formatters.js';
import {
    formatQuotaErrorStatus,
    formatResetCountdown,
    formatWaitAge,
    QUOTA_GAUGE_SEGMENTS,
    quotaCardsSignature,
    quotaProviderWeeklyTitle,
    quotaRailReadings,
} from '../shared/QuotaModel.js';
import { createProviderCrestNode } from '../shared/UiAssets.js';

function part(className, text = '') {
    return Object.assign(document.createElement('span'), { className, textContent: text });
}

// CLAUDE LIMIT is the longest pair that leaves the head row room for the gauge
// and the `N% left` reading.
function quotaReadingOnHead(label, limitWord) {
    return !limitWord || `${label}${limitWord}`.length <= 11;
}

// A quota-rail account card holds two lines: the reading on top, its facts
// (joined by ` · ` in CSS) below.
function quotaRows(head, facts) {
    const rows = document.createDocumentFragment();
    const top = part('dashboard-quota__head');
    top.append(...head);
    rows.append(top);
    if (facts.length) {
        const bottom = part('dashboard-quota__facts');
        bottom.append(...facts);
        rows.append(bottom);
    }
    return rows;
}

function cardTitle(provider, facts, errorText, now) {
    const title = quotaProviderWeeklyTitle(provider);
    const parts = [provider === 'glm' ? `${title} (z.AI)` : title];
    const addWindow = (text, reset) => {
        if (text) parts.push(reset ? `${text} (${formatResetCountdown(reset, now)})` : text);
    };
    if (facts.plan) parts.push(`plan ${facts.plan}`);
    if (provider === 'antigravity') {
        parts.push(`Gemini models ${facts.leftText}`);
        if (facts.sharedWeeklyText) addWindow(`3P shared ${facts.sharedWeeklyLeft}% left`, facts.sharedWeeklyResetsAt);
        addWindow(facts.geminiFiveHourText, facts.geminiFiveHourResetsAt);
        addWindow(facts.sharedFiveHourText, facts.sharedFiveHourResetsAt);
        if (facts.source) parts.push(`source ${facts.source}`);
    } else if (facts.leftPercent !== null) {
        const prefix = provider === 'codex' ? '' : `${facts.windowLabel} `;
        parts.push(`${prefix}${facts.leftText} (${facts.usedText} used)`);
    }
    if (facts.usedCredits != null && facts.limitCredits != null) {
        parts.push(`${facts.usedCredits.toLocaleString('en-US', { maximumFractionDigits: 1 })} / ${facts.limitCredits.toLocaleString('en-US', { maximumFractionDigits: 1 })}`);
    }
    addWindow(facts.fiveHourText, facts.fiveHourResetsAt);
    if (facts.credits) parts.push(facts.credits);
    if (facts.creditChange) parts.push(facts.creditChange);
    if (facts.observedAt) parts.push(`observed ${formatWaitAge(Math.max(0, now - facts.observedAt))} ago`);
    if (provider === 'claude') {
        if (facts.errorStatus === 401) parts.push('stored token expired (401); run `claude` to refresh');
        else if (facts.errorStatus === 403) parts.push('auth rejected (403)');
        else if (facts.errorStatus === 429) parts.push('check throttled (429); backing off');
        parts.push('Claude villagers keep their own status.');
    } else if (provider === 'codex') {
        parts.push('Codex villagers keep their own status.');
    } else if (errorText) parts.push(errorText);
    return parts.join(' · ');
}

export class DashboardQuotaRail {
    constructor({ attentionEl, gridEl, initialUsage, isActive }) {
        this.attentionEl = attentionEl;
        this.gridEl = gridEl;
        this.isActive = isActive;
        this.el = null;
        this._signature = '';
        this._unsubscribes = [];
        this._usage = initialUsage;
        this._onUsageUpdated = usage => {
            this._usage = usage || null;
            if (isActive()) this.render();
        };
        eventBus.on(EVENTS.USAGE_UPDATED, this._onUsageUpdated);
    }

    _mount() {
        if (this.el) return this.el;
        const existing = typeof document !== 'undefined'
            ? document.getElementById?.('dashboardQuotaRail')
            : null;
        if (existing) {
            this.el = existing;
            return existing;
        }
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
        const rail = document.createElement('section');
        rail.id = 'dashboardQuotaRail';
        rail.className = 'dashboard-quota-rail';
        rail.setAttribute('aria-label', 'Account weekly limits');
        rail.hidden = true;
        const parent = this.attentionEl?.parentElement || this.gridEl?.parentElement || null;
        if (this.attentionEl && typeof this.attentionEl.after === 'function' && parent) {
            this.attentionEl.after(rail);
        } else if (parent && typeof parent.insertBefore === 'function') {
            const ref = this.gridEl && this.gridEl.parentElement === parent ? this.gridEl : null;
            parent.insertBefore(rail, ref);
        } else if (parent && typeof parent.appendChild === 'function') {
            parent.appendChild(rail);
        }
        this.el = rail;
        return rail;
    }

    pause() {
        clearTimeout(this._expiryTimer);
        this._expiryTimer = null;
        this._signature = '';
        for (const unsubscribe of this._unsubscribes) unsubscribe();
        this._unsubscribes.length = 0;
    }

    destroy() {
        eventBus.off(EVENTS.USAGE_UPDATED, this._onUsageUpdated);
        this.pause();
        this.el?.remove?.();
        this.el = null;
    }

    render(usage = this._usage) {
        const rail = this._mount();
        if (!rail) return;
        const signature = JSON.stringify(quotaCardsSignature(usage));
        const now = Date.now();
        if (signature === this._signature && now < this._expiresAt) return;

        this.pause();
        this._signature = signature;
        const { expiresAt, cards } = quotaRailReadings(usage, now);
        this._expiresAt = expiresAt;
        if (Number.isFinite(expiresAt)) {
            this._expiryTimer = setTimeout(() => {
                this._signature = '';
                if (this.isActive()) this.render(usage);
            }, Math.min(2_147_483_647, expiresAt - now));
        }
        if (!cards.length) {
            replaceChildren(rail, []);
            rail.hidden = true;
            return;
        }
        const eyebrow = document.createElement('div');
        eyebrow.className = 'dashboard-quota-rail__eyebrow';
        eyebrow.textContent = 'WEEKLY LIMITS';
        replaceChildren(rail, [eyebrow, ...cards.map(([provider, facts]) => this._card(provider, facts, now))]);
        rail.hidden = false;
    }

    // Build a compact Quota Rail card head that never clips at 1280px:
    //   - Provider label (`CLAUDE` / `CODEX` / `GLM` / `ANTIGRAVITY`)
    //   - Optional non-weekly window tag (e.g. `5H` fallback only; rail eyebrow carries `WEEKLY LIMITS`)
    //   - Priority status badge (`LIMIT`, `WARNING`, or HTTP error code) placed prominently
    //   - Crisp 12-segment `% left` gauge + explicit `<N>% left` reading
    _cardHead({ providerKey, label, color, windowLabel, lit, leftText, limitWord = '', errorStatus = null, muted = false }) {
        const provider = part('dashboard-quota__provider', label);
        provider.style.color = color;
        const crest = providerKey ? createProviderCrestNode(providerKey, { className: 'dashboard-quota__crest', size: 16 }) : null;
        const head = crest ? [crest, provider] : [provider];
        if (windowLabel && windowLabel !== 'weekly') {
            head.push(part('dashboard-quota__window', windowLabel.toUpperCase()));
        }
        if (limitWord) {
            head.push(part('dashboard-quota__word', limitWord));
        } else if (muted && errorStatus) {
            head.push(part('dashboard-quota__err-badge', String(errorStatus)));
        }
        const gauge = part('dashboard-quota__gauge');
        for (let index = 0; index < QUOTA_GAUGE_SEGMENTS; index++) gauge.appendChild(part(index < lit ? 'on' : ''));
        head.push(gauge);
        // A long badge pushes the reading off the head row, so neither
        // `ANTIGRAVITY LIMIT` nor `CLAUDE WARNING` overflows a card at 1280px.
        if (quotaReadingOnHead(label, limitWord)) {
            head.push(part('dashboard-quota__used', leftText));
        }
        return head;
    }

    _card(provider, facts, now) {
        const warn = facts.warn ?? facts.limit;
        const card = part(`dashboard-quota dashboard-quota--${provider}${warn ? ' dashboard-quota--limit' : ''}${facts.muted ? ' dashboard-quota--muted' : ''}`);
        card.dataset.provider = provider;
        const errorText = formatQuotaErrorStatus(facts.errorStatus);
        card.title = cardTitle(provider, facts, errorText, now);

        const providerKey = provider === 'glm' ? 'zai' : provider;
        const badge = providerPresentation(providerKey).badge;
        const label = provider === 'glm' ? 'GLM' : badge.label.toUpperCase();
        const limitWord = facts.badgeWord ?? (facts.limit ? bucketWord('quota', 'upper') : '');
        const head = this._cardHead({ ...facts, providerKey, label, color: badge.color, limitWord });
        const line = [];
        if (errorText) line.push(part('dashboard-quota__fact dashboard-quota__fact--error', errorText));
        if (!quotaReadingOnHead(label, limitWord)) line.push(part('dashboard-quota__used', facts.leftText));
        if (facts.muted && !errorText) line.push(part('dashboard-quota__fact', 'Unavailable'));
        if (facts.resetsAt) {
            const reset = part('dashboard-quota__fact');
            reset.dataset.resetsAt = String(facts.resetsAt);
            this._unsubscribes.push(subscribeElapsedText(reset, tick => formatResetCountdown(facts.resetsAt, tick)));
            line.push(reset);
        }
        const secondary = facts.fiveHourText || facts.sharedWeeklyText
            || (!facts.muted && facts.credits)
            || (provider === 'antigravity' && !facts.muted && !facts.resetsAt && 'Gemini models');
        if (!errorText && secondary) line.push(part('dashboard-quota__fact', secondary));
        card.append(quotaRows(head, line));
        return card;
    }
}

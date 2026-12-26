import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const MOBILE_CSS = read('claudeville/css/mobile.css');
const STRIP_CSS = read('claudeville/css/strip.css');
const INDEX_HTML = read('claudeville/index.html');

class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...names) { for (const name of names) this.set.add(name); }
    remove(...names) { for (const name of names) this.set.delete(name); }
    contains(name) { return this.set.has(name); }
    toggle(name, force = !this.set.has(name)) {
        if (force) this.set.add(name); else this.set.delete(name);
        return force;
    }
}

class FakeElement {
    constructor(tag = 'div') {
        this.tagName = tag.toUpperCase();
        this.classList = new FakeClassList();
        this.dataset = {};
        this.attributes = {};
        this.children = [];
        this.hidden = false;
        this._text = '';
    }
    get lastElementChild() { return this.children.at(-1) || null; }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(value) { this.children = []; this._text = String(value); }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === 'class') this.classList.set = new Set(String(value).split(/\s+/).filter(Boolean));
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    appendChild(child) { this.children.push(child); return child; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
}

function installDom(t, ids, { theatre } = {}) {
    const nodes = new Map(ids.map(id => [id, new FakeElement(id === 'theatreWake' || id === 'stripAttention' ? 'button' : 'span')]));
    const whisperSpan = new FakeElement('span');
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    globalThis.document = {
        documentElement: { dataset: theatre ? { cvTheatre: theatre } : {} },
        getElementById: id => nodes.get(id) || null,
        querySelector: selector => (selector === '#theatreWhisper span' ? whisperSpan : null),
        createElement: tag => new FakeElement(tag),
        createElementNS: (_ns, tag) => new FakeElement(tag),
    };
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else delete globalThis.document;
    });
    return nodes;
}

function bar({ stripProfile, agent }) {
    return Object.assign(Object.create(TopBar.prototype), {
        stripProfile,
        attention: { list: () => [agent] },
        world: { agents: new Map(), getStats: () => ({ attention: 2, working: 5 }) },
    });
}

const agent = status => ({ displayName: 'Moss', status, awaitingSince: Date.now() - 60_000 });

test('strip rail lead bucket: label, data-lead, motif, and colour class follow the oldest agent', t => {
    const nodes = installDom(t, ['stripAttention', 'stripWorking']);
    const wake = nodes.get('stripAttention');
    const cases = [
        ['waiting_on_user', 'needsYou', 'needs-you', 'NEEDS YOU', null],
        ['errored', 'errors', 'alert', 'ERROR', 'strip-rail__attention--error'],
        ['rate_limited', 'quota', 'limit-gate', 'LIMIT', 'strip-rail__attention--limit'],
        ['waiting_on_user', 'needsYou', 'needs-you', 'NEEDS YOU', null],
    ];
    for (const [status, lead, motif, word, modifier] of cases) {
        const stats = { attention: 2, [lead]: 2, working: 5 };
        bar({ stripProfile: true, agent: agent(status) })._renderWorldRail(stats);
        assert.equal(wake.hidden, false, status);
        assert.equal(wake.dataset.lead, lead, status);
        assert.equal(wake.dataset.motif, motif, status);
        assert.match(wake.lastElementChild.textContent, new RegExp(`^2 ${word} · MOSS \\S`), status);
        assert.doesNotMatch(wake.lastElementChild.textContent, /\[A\] VIEW/);
        for (const name of ['strip-rail__attention--error', 'strip-rail__attention--limit']) {
            assert.equal(wake.classList.contains(name), name === modifier, `${status}: ${name}`);
        }
        assert.equal(wake.children[0].getAttribute('class'), 'strip-rail__attention-icon');
    }

    // Mixed buckets show the lead bucket's own count plus the remaining count, never "3 ERROR".
    bar({ stripProfile: true, agent: agent('errored') })._renderWorldRail({ attention: 3, errors: 1, needsYou: 1, quota: 1, working: 5 });
    assert.match(wake.lastElementChild.textContent, /^1 ERROR \(\+2\) · MOSS \S/);

    // Clearing the queue hides wake and clears stale data-lead and modifier classes; re-showing restores them.
    const emptyBar = Object.assign(Object.create(TopBar.prototype), {
        stripProfile: true,
        attention: { list: () => [] },
        world: { agents: new Map(), getStats: () => ({ attention: 0, working: 5 }) },
    });
    emptyBar._renderWorldRail({ attention: 0, working: 5 });
    assert.equal(wake.hidden, true);
    assert.equal(wake.dataset.lead, undefined);
    assert.equal(wake.classList.contains('strip-rail__attention--error'), false);
    assert.equal(wake.classList.contains('strip-rail__attention--limit'), false);

    bar({ stripProfile: true, agent: agent('rate_limited') })._renderWorldRail({ attention: 1, quota: 1, working: 5 });
    assert.equal(wake.hidden, false);
    assert.equal(wake.dataset.lead, 'quota');
    assert.equal(wake.classList.contains('strip-rail__attention--limit'), true);
    assert.equal(nodes.get('stripWorking').textContent, '5');
});

test('theatre wake carries the same lead bucket without strip colour classes', t => {
    const nodes = installDom(t, ['theatreWake'], { theatre: 'settled' });
    const wake = nodes.get('theatreWake');
    bar({ stripProfile: false, agent: agent('rate_limited') })._renderWorldRail({ attention: 1, working: 3 });
    assert.equal(wake.dataset.lead, 'quota');
    assert.equal(wake.dataset.motif, 'limit-gate');
    assert.equal(wake.lastElementChild.textContent, '1 LIMIT · MOSS · [A] VIEW');
    assert.equal(wake.classList.contains('strip-rail__attention--limit'), false);
    assert.equal(wake.children[0].getAttribute('class'), 'topbar__attn-glyph');

    bar({ stripProfile: false, agent: agent('waiting_on_user') })._renderWorldRail({ attention: 1, working: 3 });
    assert.equal(wake.dataset.lead, 'needsYou');
    assert.equal(wake.lastElementChild.textContent, '1 NEEDS YOU · MOSS · [A] VIEW');
});

function narrowBlock(css) {
    const start = css.indexOf('@media (max-width: 799px)');
    assert.notEqual(start, -1);
    return css.slice(start, css.indexOf('\n}\n', start));
}

test('mobile: settings & diagnostics stack to one column, buttons drop below label, dock reserves drawer space', () => {
    const narrow = narrowBlock(MOBILE_CSS);
    assert.match(narrow, /:root\[data-cv-profile="mobile"\] \.settings-controls,\s*:root\[data-cv-profile="mobile"\] \.settings-diagnostics \{\s*grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(narrow, /:root\[data-cv-profile="mobile"\] \.settings-control__label \{\s*white-space: normal;/);
    assert.match(narrow, /\.settings-control > :not\(\.settings-control__copy\) \{\s*min-width: 0;\s*max-width: 100%;/);
    assert.match(narrow, /\.settings-control__buttons \{[^}]*grid-column: 1 \/ -1;[^}]*grid-row: 2;[^}]*flex-wrap: wrap;/);
    assert.match(narrow, /\.settings-control:has\(\.settings-control__buttons\) \.settings-control__detail \{\s*grid-row: 3;/);
    assert.match(narrow, /:root\[data-cv-profile="mobile"\] \.topbar__center \{[^}]*padding-top: 3px;/);
    assert.match(narrow, /:root\[data-cv-profile="mobile"\] \.world-dock \{[^}]*flex-wrap: wrap;[^}]*justify-content: flex-end;[^}]*max-width: calc\(100vw - 104px/);
    assert.match(MOBILE_CSS, /#worldReadLock,[\s\S]*?#worldGlass \{[^}]*min-width: 44px;[^}]*height: 44px;/);
    assert.match(MOBILE_CSS, /\.sidebar:not\(\[data-cv-drawer="open"\]\) \{\s*left: max\(8px, env\(safe-area-inset-left\)\);/);
    // The narrow dock keeps 44px keys, wraps optional controls, and reserves drawer space.
    assert.match(MOBILE_CSS, /@media \(max-width: 419px\) \{[\s\S]*?\.world-dock \{[^}]*flex-wrap: wrap;[^}]*max-width: calc\(100vw - 92px[^}]*padding-inline: 3px;/);
    assert.match(MOBILE_CSS, /@media \(max-width: 419px\) \{[\s\S]*?\.world-dock \.topbar__well > \.topbar__sound-btn \{\s*min-width: 44px;/);
});

test('the 240px strip frees the framed crest space for the simulated village link', () => {
    assert.match(INDEX_HTML, /class="world-empty__crest [^"]*"[^>]*>\s*<img src="assets\/ui\/empty-village\.png"/);
    const rule = STRIP_CSS.match(/@media \(max-height: (\d+)px\) \{\s*:root\[data-cv-profile="strip"\] \.world-empty__crest \{\s*display: none;/);
    assert.ok(Number(rule?.[1]) >= 240);
});

test('strip: attention and summons toasts fold away visually, focus ring is 2px, the arrow is sized', () => {
    assert.match(STRIP_CSS, /:root\[data-cv-profile="strip"\] \.toast\[data-cue-kind="attention"\]:not\(\.toast--invite\),\s*:root\[data-cv-profile="strip"\] \.toast\[data-cue-kind="summons"\] \{[^}]*clip: rect\(0 0 0 0\);[^}]*\}/);
    assert.match(STRIP_CSS, /#stripRail :is\(button, a\):focus-visible \{\s*outline: 2px solid var\(--cv-focus\);\s*outline-offset: -2px;/);
    assert.doesNotMatch(STRIP_CSS, /outline: 1px/);
    assert.match(STRIP_CSS, /\.strip-rail__open > svg \{[^}]*width: 8px;[^}]*height: 8px;[^}]*shape-rendering: crispEdges;/);
});

test('index.html: OPEN FULL carries a crisp pixel arrow instead of the font glyph', () => {
    const link = INDEX_HTML.match(/<a class="strip-rail__open"[^>]*>([\s\S]*?)<\/a>/);
    assert.ok(link, 'strip-rail__open link present');
    assert.match(link[1], /OPEN FULL/);
    assert.match(link[1], /<svg[^>]*aria-hidden="true"[^>]*shape-rendering="crispEdges"/);
    assert.doesNotMatch(link[1], /↗/);
});

test('strip keeps pending counts and distinguishes armed sound from playback', t => {
    const nodes = installDom(t, ['stripWorking', 'stripSound', 'topbarSoundToggle']);
    const top = bar({ stripProfile: true });
    top.els = { soundToggle: nodes.get('topbarSoundToggle') };
    top._countsPending = true;
    top._renderWorldRail({ working: 0 });
    assert.equal(nodes.get('stripWorking').textContent, '–');
    top._countsPending = false;
    top._renderWorldRail({ working: 0 });
    assert.equal(nodes.get('stripWorking').textContent, '0');
    for (const [soundState, pressed] of [['armed', 'mixed'], ['playing', 'true']]) {
        top._applySoundView({ soundState, preset: 'signals' });
        assert.equal(nodes.get('stripSound').getAttribute('aria-pressed'), pressed);
    }
    assert.match(STRIP_CSS, /strip-rail__attention-detail \{\s*color: inherit;/);
    assert.match(STRIP_CSS, /:has\(#stripAttention:not\(\[hidden\]\)\) .strip-rail__working/);
});

import test from 'node:test';
import assert from 'node:assert/strict';

// Phase 3 Wave 3A-2 (plan item 3.3, shared UI half): the fleet card's
// `under-way` and `pr-cutter` modes and side hysteresis, and the Harbor
// Log's sticky `pushed` state and panel-only PR / checks rows.

// ─── a tiny DOM, enough for the fleet card and the Harbor Log ──────────────
class FakeNode {
    constructor(tagName = 'div') {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.attributes = {};
        this.listeners = {};
        this._text = '';
        this.className = '';
        const style = {};
        style.setProperty = (name, value) => { style[name] = value; };
        style.removeProperty = (name) => { delete style[name]; };
        this.style = style;
        const self = this;
        this.classList = {
            add: (...names) => { self.className = [...new Set([...self.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
            remove: (...names) => { self.className = self.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
            toggle: (name, on) => { (on ?? !self.classList.contains(name)) ? self.classList.add(name) : self.classList.remove(name); },
            contains: (name) => self.className.split(/\s+/).includes(name),
        };
    }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(item => item !== fn); }
    append(...nodes) {
        for (const node of nodes) {
            const child = node instanceof FakeNode ? node : Object.assign(new FakeNode('#text'), { _text: String(node) });
            child.parentNode = this;
            this.children.push(child);
        }
    }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; }
    contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
    *walk() { for (const child of this.children) { yield child; yield* child.walk(); } }
    matches(selector) {
        const focus = selector.match(/^\[data-focus-key="(.*)"\]$/);
        if (focus) return this.dataset.focusKey === focus[1];
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        return this.tagName === selector.toUpperCase();
    }
    querySelector(selector) { for (const node of this.walk()) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return [...this.walk()].filter(node => node.matches(selector)); }
    closest(selector) { for (let n = this; n; n = n.parentNode) if (n.matches?.(selector)) return n; return null; }
    focus() { globalThis.document.activeElement = this; }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.hostWidth ?? 800, height: 600, right: this.hostWidth ?? 800, bottom: 600 }; }
    get offsetWidth() { return 300; }
    get offsetHeight() { return 200; }
}

function installDom() {
    globalThis.Node = FakeNode;
    globalThis.HTMLElement = FakeNode;
    globalThis.document = {
        activeElement: null,
        documentElement: new FakeNode('html'),
        createElement: tag => new FakeNode(tag),
        createTextNode: text => Object.assign(new FakeNode('#text'), { _text: String(text) }),
    };
}

installDom();
const {
    FLEET_CARD_SIDE_HYSTERESIS_PX,
    HarborFleetCard,
    buildFleetCardModel,
    isPullRequestShip,
    isUnderWayShip,
} = await import('../../claudeville/src/presentation/shared/HarborFleetCard.js');
const {
    harborCommitCargo,
    harborCommitIsPublished,
    harborCommitPushFloor,
    harborCommitReplayFloor,
    normalizeChecksOutcome,
    normalizeHarborPanelEvent,
    safeExternalUrl,
} = await import('../../claudeville/src/presentation/shared/HarborPanelEvents.js');
const { gitEventKind } = await import('../../claudeville/src/presentation/shared/GitEventIdentity.js');
const {
    MAX_HARBOR_SHIPS,
    harborCommitPublished,
    reduceHarborTrafficState,
    trafficIdentity,
} = await import('../../claudeville/src/presentation/character-mode/HarborState.js');
const { ActivityPanel } = await import('../../claudeville/src/presentation/shared/ActivityPanel.js');

const PROJECT = '/w/cv';
const OPTIONS = { agentName: () => 'Wren', nameFor: () => 'cv', profileFor: () => ({ accent: '#123456' }) };

function harborShips() {
    return new Map([
        ['a1', { id: 'a1', project: PROJECT, branch: 'main', status: 'docked', sha: 'a1aaaaaa', label: 'docked one', eventTime: 100, agentId: 'wren' }],
        ['a2', { id: 'a2', project: PROJECT, branch: 'main', status: 'docked', sha: 'a2aaaaaa', label: 'docked two', eventTime: 110, agentId: 'wren' }],
        ['d1', {
            id: 'd1', project: PROJECT, branch: 'main', status: 'departing', sha: 'd1dddddd', label: 'sail one', eventTime: 200,
            batchId: 'push-batch:p1', pushRemote: 'origin', pushRef: 'main', pushForce: 'lease',
            castOffStartedAt: 1000, departStartedAt: 1000, visualEndAt: 11000, agentId: 'wren',
        }],
        ['d2', {
            id: 'd2', project: PROJECT, branch: 'main', status: 'departing', sha: 'd2dddddd', label: 'sail two', eventTime: 210,
            batchId: 'push-batch:p1', pushRemote: 'origin', pushRef: 'main', pushForce: 'lease',
            castOffStartedAt: 1000, departStartedAt: 1000, visualEndAt: 11000,
        }],
        ['d3', {
            id: 'd3', project: PROJECT, branch: 'main', status: 'departing', sha: 'd3dddddd', label: 'another push', eventTime: 220,
            batchId: 'push-batch:p2', pushRemote: 'origin', pushRef: 'main', departStartedAt: 1000, visualEndAt: 11000,
        }],
        ['r1', {
            id: 'r1', project: PROJECT, branch: 'feat', status: 'rejecting', sha: 'r1rrrrrr', label: 'rejected', eventTime: 300,
            batchId: 'push-batch:p3', pushRemote: 'upstream', pushRef: 'HEAD:refs/heads/release', boomerangStartedAt: 1000,
        }],
        ['c1', {
            id: 'c1', project: PROJECT, branch: 'feat', status: 'cancelling', sha: 'c1cccccc', label: 'cancelled', eventTime: 310,
            batchId: 'push-batch:p4', cancelReturnStartedAt: 1000,
        }],
        ['pr:e1', {
            id: 'pr:e1', project: PROJECT, branch: 'main', status: 'anchored', isInbound: true, prShip: true, arrivingKind: 'pr',
            prUrl: 'https://github.com/o/r/pull/42', prNumber: 42, prTitle: 'Add the harbor', prCreatedAt: 500, eventTime: 500,
        }],
        ['pull1', { id: 'pull1', project: PROJECT, branch: 'main', status: 'docked', isInbound: true, arrivingKind: 'pull', label: 'pull origin main', eventTime: 120 }],
        ['stray-pr', { id: 'stray-pr', project: PROJECT, branch: 'main', status: 'docked', prUrl: 'https://github.com/o/r/pull/7', eventTime: 130 }],
    ]);
}

// ─── fleet card modes ──────────────────────────────────────────────────────

test('under-way: a departing hull resolves first from a one-shot iterator', () => {
    const ships = harborShips();
    const model = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, branch: 'main', shipId: 'd1' }, { ...OPTIONS, now: 6000 });
    assert.equal(model.mode, 'under-way');
    assert.equal(model.underWay.target, '→ origin/main');
    assert.equal(model.underWay.remote, 'origin');
    assert.equal(model.underWay.ref, 'main');
    assert.equal(model.underWay.force, true);
    assert.equal(model.underWay.forceLabel, 'force-with-lease');
    assert.equal(model.underWay.statusLabel, 'Sailing out');
    assert.equal(model.underWay.progress, 0.5);
    assert.equal(model.underWay.elapsedMs, 5000);
    assert.equal(model.underWay.remainingMs, 5000);
    assert.match(model.underWay.progressText, /5s under way · 5s to go/);
    assert.deepEqual(model.commits.map(commit => commit.id), ['d2', 'd1'], 'only the hulls of this push, newest first');
    assert.ok(model.commits.every(commit => commit.status === 'pushed'));
    assert.equal(model.commits[1].sha, 'd1dddddd'.slice(0, 7));
    assert.equal(model.total, 2);
    assert.match(model.push.text, /^Sailing out → origin\/main$/);
});

test('under-way: no force badge without a force flag; rejected and cancelled hulls turn home', () => {
    const ships = harborShips();
    const plain = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'd3' }, { ...OPTIONS, now: 2000 });
    assert.equal(plain.mode, 'under-way');
    assert.equal(plain.underWay.force, false);
    assert.equal(plain.underWay.forceLabel, '');
    assert.deepEqual(plain.commits.map(commit => commit.id), ['d3']);

    const rejected = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'r1' }, { ...OPTIONS, now: 15000 });
    assert.equal(rejected.mode, 'under-way');
    assert.equal(rejected.underWay.statusLabel, 'Rejected — returning');
    assert.equal(rejected.underWay.target, '→ upstream/release', 'a refspec names its destination');
    assert.equal(rejected.underWay.progress, 0.5, 'boomerang out + in');
    assert.equal(rejected.commits[0].status, 'rejected');

    const cancelled = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'c1' }, { ...OPTIONS, now: 7000 });
    assert.equal(cancelled.underWay.statusLabel, 'Cancelled — returning');
    assert.equal(cancelled.underWay.target, '→ origin/feat', 'remote defaults to origin, ref to the branch');
    assert.equal(cancelled.underWay.progress, 0.5);

    const force = buildFleetCardModel({ ships: [{ ...ships.get('d3'), pushForce: true }] }, { shipId: 'd3' }, { ...OPTIONS, now: 2000 });
    assert.equal(force.underWay.forceLabel, 'force', 'shipId alone resolves without a project');
    const notForce = buildFleetCardModel({ ships: [{ ...ships.get('d3'), pushForce: 'yes' }] }, { shipId: 'd3' }, { ...OPTIONS, now: 2000 });
    assert.equal(notForce.underWay.force, false, 'isForcePush is the one predicate');
});

test('pr-cutter: title, #PR, safe url, state and checks', () => {
    const ships = harborShips();
    const checks = { outcome: 'pass', counts: { pass: 3 }, source: 'pr' };
    const model = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'pr:e1' }, { ...OPTIONS, now: 60500, checks });
    assert.equal(model.mode, 'pr-cutter');
    assert.equal(model.pr.number, 42);
    assert.equal(model.pr.label, 'PR #42');
    assert.equal(model.pr.ref, 'o/r#42');
    assert.equal(model.pr.title, 'Add the harbor');
    assert.equal(model.pr.url, 'https://github.com/o/r/pull/42');
    assert.equal(model.pr.state, 'open');
    assert.equal(model.pr.stateLabel, 'Open — Roadstead');
    assert.equal(model.pr.checks.outcome, 'pass');
    assert.equal(model.pr.checks.label, 'Checks passed');
    assert.equal(model.pr.checks.summary, '3 passed');
    assert.equal(model.pr.checks.source, 'pr');
    assert.match(model.title, /^PR #42 · cv$/);
    assert.equal(model.total, 0);

    const fail = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'pr:e1' }, {
        ...OPTIONS, checks: ship => ({ outcome: 'failed', failed: 1, passed: 2, source: 'run' }),
    });
    assert.equal(fail.pr.checks.outcome, 'fail');
    assert.equal(fail.pr.checks.label, 'Checks failed');
    assert.equal(fail.pr.checks.summary, '1 failed · 2 passed');
    assert.equal(fail.pr.checks.source, 'run');
    assert.equal(fail.pr.checks.sourceLabel, 'workflow run');

    const pending = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'pr:e1' }, {
        ...OPTIONS, checks: { outcome: 'pending', summary: '2 of 5 running' },
    });
    assert.equal(pending.pr.checks.label, 'Checks pending');
    assert.equal(pending.pr.checks.summary, '2 of 5 running');
    const none = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'pr:e1' }, OPTIONS);
    assert.equal(none.pr.checks, null);

    const merging = buildFleetCardModel({ ships: [{ ...ships.get('pr:e1'), status: 'arriving', arrivingKind: 'pr-merge' }] }, { shipId: 'pr:e1' }, OPTIONS);
    assert.equal(merging.pr.stateLabel, 'Merging — Quay');
    const leaving = buildFleetCardModel({ ships: [{ ...ships.get('pr:e1'), status: 'exiting' }] }, { shipId: 'pr:e1' }, OPTIONS);
    assert.equal(leaving.pr.stateLabel, 'Departing');
    const unsafe = buildFleetCardModel({ ships: [{ ...ships.get('pr:e1'), prUrl: 'javascript:alert(1)//pull/42' }] }, { shipId: 'pr:e1' }, OPTIONS);
    assert.equal(unsafe.pr.url, '', 'only http(s) links');
    assert.equal(unsafe.pr.number, 42, 'the explicit number survives');
});

test('lane mode: docked and repo queries are unchanged; PR and inbound vessels never count as pending', () => {
    const ships = harborShips();
    assert.equal(isPullRequestShip(ships.get('pr:e1')), true);
    assert.equal(isPullRequestShip(ships.get('stray-pr')), true);
    assert.equal(isUnderWayShip(ships.get('d1')), true);
    assert.equal(isUnderWayShip(ships.get('a1')), false);

    const docked = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, branch: 'main', shipId: 'a1' }, { ...OPTIONS, now: 1000 });
    assert.equal(docked.mode, 'lane', 'a docked hull opens its lane');
    assert.deepEqual(docked.commits.map(commit => commit.id), ['a2', 'a1']);
    assert.equal(docked.total, 2, 'the pull cutter and both PR hulls stay out');
    assert.equal(docked.push.text.startsWith('2 unpushed'), true);

    const repo = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT }, { ...OPTIONS, now: 1000 });
    assert.equal(repo.mode, 'lane');
    assert.equal(repo.total, 2);
    assert.deepEqual(repo.lanes, [{ branch: 'main', count: 2, kind: 'default' }]);

    const missing = buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, branch: 'main', shipId: 'gone' }, OPTIONS);
    assert.equal(missing.mode, 'lane', 'a retired hull falls back to its lane');
    const otherRepo = buildFleetCardModel({ ships: ships.values() }, { project: '/w/other', shipId: 'd1' }, OPTIONS);
    assert.equal(otherRepo.mode, 'lane', 'a shipId from another repo does not hijack the query');
    assert.equal(buildFleetCardModel({ ships: ships.values() }, { shipId: 'gone' }, OPTIONS), null);
});

test('the card renders the Under Way and pull request sections', () => {
    installDom();
    const ships = harborShips();
    const host = new FakeNode('div');
    const card = new HarborFleetCard({ host });
    card.open(buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'd1' }, { ...OPTIONS, now: 6000 }), {});
    const text = card.el.textContent;
    assert.match(text, /Under Way/);
    assert.match(text, /→ origin\/main/);
    assert.match(text, /force-with-lease/);
    assert.match(text, /Sailing out/);
    assert.match(text, /sail two/);
    assert.equal(card.el.dataset.mode, 'under-way');
    assert.equal(card.el.querySelector('.harbor-fleet-card__voyage').getAttribute('aria-valuenow'), '50');
    assert.equal(card.el.querySelector('.harbor-fleet-card__lanes'), null, 'no lane chips under way');

    card.open(buildFleetCardModel({ ships: ships.values() }, { project: PROJECT, shipId: 'pr:e1' }, { ...OPTIONS, checks: { outcome: 'fail' } }), {});
    const link = card.el.querySelector('.harbor-fleet-card__pr-link');
    assert.equal(link.getAttribute('href'), 'https://github.com/o/r/pull/42');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.match(card.el.textContent, /Add the harbor/);
    assert.match(card.el.textContent, /Open — Roadstead/);
    assert.match(card.el.textContent, /Checks failed/);
    assert.equal(card.el.attributes['aria-label'], 'Pull request PR #42 · cv');
    card.close();
});

test('position(): side hysteresis keeps a card tracking a moving hull from oscillating', () => {
    installDom();
    const host = new FakeNode('div');
    host.hostWidth = 1000;
    const card = new HarborFleetCard({ host });
    card.open(buildFleetCardModel({ ships: harborShips().values() }, { project: PROJECT, branch: 'main' }, OPTIONS), {});
    const left = () => Number.parseInt(card.el.style.left, 10);
    // Card 300 wide, gap 28, edge 12: the right side fits while x ≤ 660.
    card.position({ x: 640, y: 300 });
    assert.equal(card._placedSide, 'right');
    assert.equal(left(), 668);
    card.position({ x: 670, y: 300 });
    assert.equal(card._placedSide, 'left', 'overflowing the right edge flips left at once');
    assert.equal(left(), 342);
    const sides = [];
    for (const x of [655, 665, 650, 662, 640, 668, 615]) {
        card.position({ x, y: 300 });
        sides.push(card._placedSide);
    }
    assert.deepEqual(sides, Array(7).fill('left'), 'jitter near the edge never flips back');
    card.position({ x: 660 - FLEET_CARD_SIDE_HYSTERESIS_PX, y: 300 });
    assert.equal(card._placedSide, 'right', 'clear of the deadband it returns right');

    card.position({ x: 670, y: 300 });
    assert.equal(card._placedSide, 'left');
    card.close();
    card.open(buildFleetCardModel({ ships: harborShips().values() }, { project: PROJECT, branch: 'main' }, OPTIONS), {});
    card.position({ x: 640, y: 300 });
    assert.equal(card._placedSide, 'right', 'a fresh card starts from scratch');
    card.close();
});

// ─── Harbor Log: sticky pushed, PR and checks rows ─────────────────────────

function harborLogPanel(state) {
    installDom();
    const panel = Object.create(ActivityPanel.prototype);
    Object.assign(panel, {
        _mode: 'agent',
        _renderSignatures: {},
        _harborLogSectionEl: new FakeNode('section'),
        _harborLogBodyEl: new FakeNode('div'),
        _dependencies: { harborTraffic: () => ({ state }) },
    });
    return panel;
}

function rowText(panel, needle) {
    const row = panel._harborLogBodyEl.children.find(child => child.textContent.includes(needle));
    assert.ok(row, `row for ${needle}`);
    return row.textContent;
}

function chipOf(panel, needle) {
    const row = panel._harborLogBodyEl.children.find(child => child.textContent.includes(needle));
    return row?.querySelector('.activity-panel__harbor-chip')?.textContent || '';
}

const commit = (id, branch, timestamp, extra = {}) => ({
    id, type: 'commit', sha: `${id}${'0'.repeat(40)}`.slice(0, 40), label: `subject ${id}`, branch, timestamp, project: PROJECT, ...extra,
});

test('sticky pushed: the commit lane replay floor is per branch, after the hull retired', () => {
    const state = {
        ships: new Map(),
        commitReplayFloors: new Map([[trafficIdentity(PROJECT, 'main'), { eventTime: 2000, recordedAt: 5 }]]),
    };
    const panel = harborLogPanel(state);
    const agent = {
        id: 'wren',
        gitEvents: [commit('aa1', 'main', 1000), commit('bb2', 'feat', 1000), commit('cc3', 'main', 3000)],
    };
    panel._updateHarborLog(agent);
    assert.equal(chipOf(panel, 'subject aa1'), 'pushed', 'at or below its own lane floor');
    assert.equal(chipOf(panel, 'subject bb2'), '', 'another branch of the same repo is not mislabeled');
    assert.equal(chipOf(panel, 'subject cc3'), '', 'a later commit on the lane is not pushed');
    assert.match(rowText(panel, 'subject bb2'), /^.*commit /);

    // A bare-number floor and a repoRoot-keyed lane read the same way.
    assert.equal(harborCommitReplayFloor({ commitReplayFloors: new Map([[trafficIdentity(PROJECT, 'main'), 2000]]) }, { project: PROJECT, branch: 'main' }), 2000);
    assert.equal(harborCommitIsPublished(state, { type: 'commit', id: 'x', project: `${PROJECT}/sub`, repoRoot: PROJECT, branch: 'main', timestamp: 1500 }), true);
});

test('sticky pushed: departing → retired → still pushed; reduced motion and late panel open', () => {
    const ship = { id: 'aa1', eventIds: ['aa1'], status: 'departing' };
    const state = { ships: new Map([['aa1', ship]]), commitReplayFloors: new Map() };
    const panel = harborLogPanel(state);
    const agent = { id: 'wren', gitEvents: [commit('aa1', 'main', 1000)] };
    panel._updateHarborLog(agent);
    assert.equal(chipOf(panel, 'subject aa1'), 'pushed');
    // The hull retires; the reducer recorded the lane floor.
    state.ships.delete('aa1');
    state.commitReplayFloors.set(trafficIdentity(PROJECT, 'main'), { eventTime: 1000 });
    panel._updateHarborLog(agent);
    assert.equal(chipOf(panel, 'subject aa1'), 'pushed', 'stays pushed after retirement');

    // Reduced motion / panel opened after the hull left: no hull ever seen.
    const late = harborLogPanel({ ships: new Map(), commitReplayFloors: new Map([[trafficIdentity(PROJECT, 'main'), { eventTime: 1000 }]]) });
    late._updateHarborLog(agent);
    assert.equal(chipOf(late, 'subject aa1'), 'pushed');
});

test('sticky pushed: published shas and ids work on a stub without commitReplayFloors', () => {
    const full = 'abcdef1234567890abcdef1234567890abcdef12';
    const panel = harborLogPanel({ ships: new Map(), publishedCommitShas: new Map([[PROJECT, new Set([full])]]), publishedCommitIds: new Map([[PROJECT, new Set(['by-id'])]]) });
    const agent = {
        id: 'wren',
        gitEvents: [
            commit('short', 'main', 1000, { sha: 'abcdef1' }),
            commit('by-id', 'feat', 1000),
            commit('other', 'main', 1000),
        ],
    };
    assert.doesNotThrow(() => panel._updateHarborLog(agent));
    assert.equal(chipOf(panel, 'subject short'), 'pushed', 'a short sha matches its published full sha');
    assert.equal(chipOf(panel, 'subject by-id'), 'pushed');
    assert.equal(chipOf(panel, 'subject other'), '');

    // A live docked hull is the truth while it lives.
    const docked = harborLogPanel({ ships: new Map([['x', { id: 'x', eventIds: ['other'], status: 'docked' }]]), publishedCommitIds: new Map([[PROJECT, new Set(['other'])]]) });
    docked._updateHarborLog(agent);
    assert.equal(chipOf(docked, 'subject other'), 'unpushed');

    // Containment repos judge a sha-bearing commit by sha publication only.
    const contained = {
        containmentRepos: new Set([PROJECT]),
        publishedCommitShas: new Map(),
        commitReplayFloors: new Map([[trafficIdentity(PROJECT, 'main'), { eventTime: 5000 }]]),
    };
    assert.equal(harborCommitIsPublished(contained, { type: 'commit', id: 'q', sha: 'deadbeef', project: PROJECT, branch: 'main', timestamp: 1000 }), false);
    assert.equal(harborCommitIsPublished({ ...contained, publishedCommitShas: undefined }, { type: 'commit', id: 'q', sha: 'deadbeef', project: PROJECT, branch: 'main', timestamp: 1000 }), true,
        'without the sha set the floor still applies');
    assert.equal(harborCommitIsPublished(null, { type: 'commit' }), false);
});

test('panel-only PR and checks normalization; gitEventKind stays null for both', () => {
    assert.equal(gitEventKind({ type: 'pr' }), null);
    assert.equal(gitEventKind({ type: 'checks' }), null);
    assert.equal(gitEventKind({ type: 'pr', action: 'merge', number: 3 }), null);

    const agent = { id: 'wren', name: 'Wren', projectPath: PROJECT, repoRoot: PROJECT };
    const created = normalizeHarborPanelEvent({ id: 'p1', type: 'pr', action: 'create', url: 'https://github.com/o/r/pull/9', title: 'Harbor', branch: 'feat', success: true, ts: 50, project: PROJECT }, agent);
    assert.equal(created.type, 'pr');
    assert.equal(created.action, 'create');
    assert.equal(created.pr, 9);
    assert.equal(created.label, 'PR #9 opened');
    assert.equal(created.status, 'success');
    assert.equal(created.timestamp, 50);
    assert.equal(created.repoRoot, PROJECT);
    const merged = normalizeHarborPanelEvent({ id: 'p2', type: 'pr', action: 'merge', number: 9, exitCode: 0, ts: 60 }, agent);
    assert.equal(merged.label, 'PR #9 merged');
    assert.equal(merged.project, PROJECT, 'project falls back to the session');
    assert.equal(normalizeHarborPanelEvent({ id: 'p3', type: 'pr', action: 'merge', pr: 9, success: false }, agent).label, 'PR #9 merge failed');
    assert.equal(normalizeHarborPanelEvent({ id: 'p4', type: 'pr', action: 'create', dryRun: true }, agent), null, 'dry runs never log');
    assert.equal(normalizeHarborPanelEvent({ id: 'p5', type: 'pr', action: 'view' }, agent), null);
    assert.equal(normalizeHarborPanelEvent({ id: 'p6', type: 'pr', action: 'create', url: 'javascript:void(0)', success: true }, agent).url, '');

    const checks = normalizeHarborPanelEvent({ id: 'k1', type: 'checks', outcome: 'pass', pr: 9, source: 'pr', watch: true, ts: 70 }, agent);
    assert.equal(checks.type, 'checks');
    assert.equal(checks.outcome, 'pass');
    assert.equal(checks.label, 'Checks passed');
    assert.equal(checks.pr, 9);
    assert.equal(checks.watch, true);
    assert.equal(normalizeHarborPanelEvent({ id: 'k2', type: 'checks', outcome: 'fail', source: 'run' }, agent).label, 'Checks failed');
    assert.equal(normalizeHarborPanelEvent({ id: 'k2', type: 'checks', outcome: 'fail', source: 'run' }, agent).source, 'run');
    assert.equal(normalizeHarborPanelEvent({ id: 'k3', type: 'checks', outcome: 'pending' }, agent).label, 'Checks pending');
    assert.equal(normalizeHarborPanelEvent({ id: 'k4', type: 'checks', outcome: 'weird' }, agent).outcome, 'unknown');
    assert.equal(normalizeChecksOutcome('success'), 'pass');
    assert.equal(normalizeChecksOutcome('in-progress'), 'pending');

    const plain = normalizeHarborPanelEvent({ id: 'c', type: 'commit', sha: 'abc1234', ts: 1 }, agent);
    assert.equal(plain.type, 'commit', 'other kinds go through normalizeGitEvent');
    assert.equal(safeExternalUrl('https://example.com/x'), 'https://example.com/x');
    assert.equal(safeExternalUrl('ftp://example.com'), '');
    assert.equal(safeExternalUrl('/relative'), '');
});

test('Harbor Log renders PR / checks rows and re-renders on action, outcome, pr and pushed flips', () => {
    const state = { ships: new Map(), commitReplayFloors: new Map() };
    const panel = harborLogPanel(state);
    const events = [
        { id: 'pr-1', type: 'pr', action: 'create', number: 12, url: 'https://github.com/o/r/pull/12', title: 'Harbor cards', success: true, ts: 100, project: PROJECT },
        { id: 'ck-1', type: 'checks', outcome: 'pending', pr: 12, source: 'pr', ts: 90, project: PROJECT },
        commit('aa1', 'main', 80),
    ];
    const agent = { id: 'wren', gitEvents: events };
    panel._updateHarborLog(agent);
    const body = panel._harborLogBodyEl;
    assert.match(body.textContent, /PR #12 opened/);
    assert.match(body.textContent, /Checks pending/);
    assert.equal(body.querySelector('.activity-panel__harbor-link').getAttribute('href'), 'https://github.com/o/r/pull/12');
    assert.equal(chipOf(panel, 'Checks pending'), 'pending');
    assert.equal(chipOf(panel, 'PR #12 opened'), 'open');
    const firstRows = [...body.children];

    panel._updateHarborLog(agent);
    assert.equal(body.children[0], firstRows[0], 'an unchanged log does not re-render');

    events[1] = { ...events[1], outcome: 'pass' };
    panel._updateHarborLog(agent);
    assert.notEqual(body.children[0], firstRows[0], 'a checks outcome change re-renders');
    assert.match(body.textContent, /Checks passed/);

    events[0] = { ...events[0], action: 'merge' };
    panel._updateHarborLog(agent);
    assert.match(body.textContent, /PR #12 merged/);
    assert.equal(chipOf(panel, 'PR #12 merged'), 'merged');

    const beforePr = panel._renderSignatures.harborLog;
    events[1] = { ...events[1], pr: 13 };
    panel._updateHarborLog(agent);
    assert.notEqual(panel._renderSignatures.harborLog, beforePr, 'the checks row PR number is in the signature');
    assert.match(body.textContent, /PR #13 · PR checks/);

    assert.equal(chipOf(panel, 'subject aa1'), '');
    const beforePushed = panel._renderSignatures.harborLog;
    state.commitReplayFloors.set(trafficIdentity(PROJECT, 'main'), { eventTime: 80 });
    panel._updateHarborLog(agent);
    assert.notEqual(panel._renderSignatures.harborLog, beforePushed, 'a pushed flip re-renders');
    assert.equal(chipOf(panel, 'subject aa1'), 'pushed');
});

// ─── Phase 3 review fixes: push floors, repo-scoped evidence, refspecs ─────

const T0 = Date.parse('2026-12-01T10:00:00Z');
const fullSha = (n, fill = 'a') => String(n).padStart(40, fill);
const stateCommit = (project, id, n, at, branch = 'main', extra = {}) => ({
    id, type: 'commit', project, branch, targetRef: branch, sha: fullSha(n), label: `subject ${id}`,
    timestamp: at, success: true, status: 'success', ...extra,
});
const statePush = (project, id, at, extra = {}) => ({
    id, type: 'push', project, branch: 'main', targetRef: 'main', timestamp: at, completedAt: at,
    success: true, status: 'success', exitCode: 0, ...extra,
});
const liveCargo = (state) => {
    const live = new Map();
    for (const ship of state.ships.values()) {
        const status = ship.status === 'docked' ? 'unpushed' : ship.status === 'departing' ? 'pushed' : '';
        if (status) for (const id of ship.eventIds || [ship.id]) live.set(id, status);
    }
    return live;
};

test('Astra #10: 2,049 docked commits — the one evicted by capacity stays unpushed', () => {
    const R = '/w/evicted';
    const events = Array.from({ length: MAX_HARBOR_SHIPS + 1 }, (_, k) => stateCommit(R, `ev-${k}`, k + 1, T0 - (5000 - k) * 1000));
    const state = reduceHarborTrafficState(null, events, { now: T0 });
    assert.equal(state.ships.size, MAX_HARBOR_SHIPS);
    const evicted = events.find(event => !state.ships.has(event.id));
    assert.ok(evicted, 'one commit was evicted');
    assert.ok(state.commitReplayFloors.size > 0, 'eviction wrote a replay floor');
    assert.equal(state.commitPushFloors.size, 0, 'but no push floor: nothing was pushed');
    assert.equal(harborCommitPushFloor(state, evicted), 0);
    assert.equal(harborCommitIsPublished(state, evicted), false);
    assert.equal(harborCommitCargo(evicted, liveCargo(state), state), 'unpushed');
    // A minimal stub with only replay floors and the overflow count agrees.
    const stub = { commitReplayFloors: state.commitReplayFloors, overflowDockCounts: state.overflowDockCounts };
    assert.equal(harborCommitIsPublished(stub, evicted), false);
    // Once a push lands, it reads pushed.
    const pushed = reduceHarborTrafficState(state, [...events, statePush(R, 'p-evicted', T0 + 1000)], { now: T0 + 2000, motionScale: 0 });
    assert.ok(harborCommitPushFloor(pushed, evicted) >= evicted.timestamp);
    assert.equal(harborCommitCargo(evicted, liveCargo(pushed), pushed), 'pushed');
});

test('Astra #11: a 513-commit reduced-motion push keeps every sha; a 7-char sha stays in its own repo', () => {
    const R = '/w/five-thirteen';
    const events = Array.from({ length: 513 }, (_, k) => stateCommit(R, `big-${k}`, 10000 + k, T0 - (1000 - k) * 1000));
    const landed = statePush(R, 'p-513', T0, { landedShas: events.map(event => event.sha) });
    const state = reduceHarborTrafficState(null, [...events, landed], { now: T0 + 1000, motionScale: 0 });
    assert.equal(state.publishedCommitShas.get(R).size, 513);
    for (const event of events) {
        assert.equal(harborCommitCargo(event, liveCargo(state), state), 'pushed', `${event.id} pushed`);
        // Matched by sha alone, short or full, whatever its id.
        assert.ok(harborCommitPublished(state, { project: R, sha: event.sha.slice(0, 7) }));
        assert.ok(harborCommitPublished(state, { project: R, sha: event.sha }));
    }
    // Repo B's commit shares a 7-char prefix with a repo A publication.
    const collision = { type: 'commit', id: 'b-collide', project: '/w/repo-b', branch: 'main', sha: events[0].sha.slice(0, 7), timestamp: T0 };
    assert.equal(harborCommitPublished(state, collision), false);
    assert.equal(harborCommitIsPublished(state, collision), false, 'repo B stays unpushed');
    assert.equal(harborCommitPublished(state, { ...collision, sha: events[0].sha }), false, 'a full sha too');
});

test('Astra #11: a full event sha matches a stored 7-char sha (and the reverse)', () => {
    const full = 'abcdef1234567890abcdef1234567890abcdef12';
    const stub = { ships: new Map(), publishedCommitShas: new Map([[PROJECT, new Set(['abcdef1'])]]) };
    const event = commit('full', 'main', 1000, { sha: full });
    assert.equal(harborCommitIsPublished(stub, event), true);
    assert.equal(harborCommitIsPublished(stub, { ...event, project: '/w/other' }), false);
    const panel = harborLogPanel(stub);
    panel._updateHarborLog({ id: 'wren', gitEvents: [event] });
    assert.equal(chipOf(panel, 'subject full'), 'pushed');
    // Through the reducer: a push whose landed set names a short sha.
    const R = '/w/short-landed';
    const c = stateCommit(R, 'short-landed', 77, T0 - 1000);
    const state = reduceHarborTrafficState(null, [statePush(R, 'p-short', T0, { landedShas: [c.sha.slice(0, 7)] })], { now: T0 });
    assert.ok(harborCommitPublished(state, { project: R, sha: c.sha }), 'the stored short sha matches the full one');
    assert.ok(harborCommitPublished({ publishedCommitShas: new Map([[R, new Set([c.sha])]]) }, { project: R, sha: c.sha.slice(0, 9) }));
});

test('Astra #14: on a multi-ref push each hull sails for its own refspec', () => {
    const R = '/w/multi-ref';
    const events = [stateCommit(R, 'alpha-1', 91, T0 - 20000, 'alpha'), stateCommit(R, 'beta-1', 92, T0 - 10000, 'beta')];
    const multi = statePush(R, 'p-multi', T0, {
        branch: 'alpha', targetRef: 'alpha',
        refs: [
            { src: 'refs/heads/alpha', dst: 'refs/heads/alpha', status: 'ok' },
            { src: 'refs/heads/beta', dst: 'refs/heads/beta-prod', status: 'ok' },
        ],
    });
    const state = reduceHarborTrafficState(null, [...events, multi], { now: T0 + 1000 });
    assert.equal(state.ships.get('beta-1').pushRef, 'beta:beta-prod');
    assert.equal(state.ships.get('alpha-1').pushRef, 'alpha:alpha');
    const beta = buildFleetCardModel({ ships: state.ships.values(), batches: state.batches }, { project: R, shipId: 'beta-1' }, { ...OPTIONS, now: T0 + 2000 });
    assert.equal(beta.mode, 'under-way');
    assert.equal(beta.underWay.target, '→ origin/beta-prod');
    const alpha = buildFleetCardModel({ ships: state.ships.values(), batches: state.batches }, { project: R, shipId: 'alpha-1' }, { ...OPTIONS, now: T0 + 2000 });
    assert.equal(alpha.underWay.target, '→ origin/alpha');
});

test('Opus nit: Under Way progress runs from departStartedAt to the dissolve handoff', () => {
    const ship = {
        id: 'u1', project: PROJECT, branch: 'main', status: 'departing', sha: 'u1uuuuuu', label: 'under way', eventTime: 1,
        batchId: 'push-batch:pu', castOffStartedAt: 500, departStartedAt: 1000, dissolveStartAt: 9000, visualEndAt: 11000,
    };
    const at = now => buildFleetCardModel({ ships: [ship] }, { shipId: 'u1' }, { ...OPTIONS, now }).underWay;
    assert.equal(at(5000).progress, 0.5, 'castOffStartedAt is never read');
    assert.equal(at(9000).progress, 1, '100 % right at the dissolve handoff');
    assert.equal(at(9000).remainingMs, 0);
    assert.equal(at(1000).progress, 0);
});

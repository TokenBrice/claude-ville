import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BANNER_TIER_STYLES,
    ChronicleMonuments,
    MILESTONE_DURATIONS_MS,
    christeningText,
} from '../../claudeville/src/presentation/character-mode/ChronicleMonuments.js';
import {
    MonumentRules,
    REPO_STONE_SPRITES,
    lifetimeTierFor,
    milestoneTitle,
    repoStoneSpriteFor,
} from '../../claudeville/src/application/MonumentRules.js';

// Phase 3 Wave 3A-3 — disentangled story beats. The first anchorage
// christening is `homeWaters` ("Home Waters - <repo>"), lifetime commit #1
// stays tier `maiden` (the RepoStones cairn) but reads "Keel Laid - <repo>",
// and "Maiden Voyage" is reserved for a repo's first landed push.

function bus() {
    const handlers = new Map();
    const banners = [];
    return {
        banners,
        on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
        emit(name, payload) {
            if (name === 'chronicle:milestone-banner') banners.push(payload);
            handlers.get(name)?.(payload);
        },
    };
}

test('repo anchorage christening raises a homeWaters "Home Waters - <repo>" banner over its buoy', () => {
    const target = bus();
    const monuments = new ChronicleMonuments({ eventTarget: target });
    try {
        target.emit('harbor:repo-christened', { project: '/w/alpha', repoName: 'alpha', tileX: 30, tileY: 10, ts: 1000 });
        assert.equal(target.banners.length, 1);
        const [banner] = target.banners;
        assert.equal(banner.tier, 'homeWaters');
        assert.equal(banner.text, 'Home Waters - alpha');
        assert.equal(banner.text, christeningText('alpha'));
        assert.doesNotMatch(banner.text, /Maiden Voyage/);
        assert.equal(banner.tileX, 30);
        assert.equal(banner.tileY, 10);
        assert.equal(banner.expiresAt - banner.startedAt, MILESTONE_DURATIONS_MS.homeWaters);
    } finally {
        monuments.dispose();
    }
});

test('every banner tier, homeWaters included, has a duration and a plate style', () => {
    const tiers = ['homeWaters', 'maiden', 'ribbon', 'flagship', 'aurora'];
    assert.deepEqual(Object.keys(MILESTONE_DURATIONS_MS).sort(), [...tiers].sort());
    assert.deepEqual(Object.keys(BANNER_TIER_STYLES).sort(), [...tiers].sort());
    assert.equal(MILESTONE_DURATIONS_MS.homeWaters, MILESTONE_DURATIONS_MS.maiden, 'christening keeps its calm 6 s duration');
    for (const tier of tiers) {
        assert.ok(MILESTONE_DURATIONS_MS[tier] > 0, `${tier} duration`);
        assert.match(BANNER_TIER_STYLES[tier].accent, /^#[0-9a-f]{6}$/i, `${tier} accent`);
        assert.ok(Number.isInteger(BANNER_TIER_STYLES[tier].lift), `${tier} lift`);
    }
    assert.notEqual(BANNER_TIER_STYLES.homeWaters.accent, BANNER_TIER_STYLES.maiden.accent, 'Home Waters no longer borrows the maiden accent');
    // IsometricRenderer reserves banner rects with the -48 default for every
    // tier but flagship/ribbon; homeWaters must stay on that default.
    assert.equal(BANNER_TIER_STYLES.homeWaters.lift, -48);
});

test('the homeWaters banner draws with its own accent', () => {
    const monuments = new ChronicleMonuments({ eventTarget: { on: () => () => {}, emit() {} } });
    const now = 5000;
    monuments._activeBanners = [
        { tier: 'homeWaters', tileX: 35, tileY: 22, startedAt: now - 1000, expiresAt: now + 5000, text: christeningText('alpha') },
    ];
    const fills = [];
    const ctx = {
        canvas: { width: 1200, height: 800, _claudeVilleCssWidth: 1200, _claudeVilleCssHeight: 800, _claudeVilleDpr: 1 },
        font: '', fillStyle: '', globalAlpha: 1, textAlign: 'left', textBaseline: 'alphabetic',
        save() {}, restore() {}, translate() {}, scale() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        measureText: text => ({ width: String(text).length * 8 }),
        fillRect() {},
        fillText(text) { fills.push({ text, style: this.fillStyle }); },
    };
    try {
        monuments.drawMoments(ctx, 1, now);
        const drawn = fills.find(f => f.text === 'Home Waters - alpha');
        assert.ok(drawn, 'Home Waters banner drawn');
        assert.equal(drawn.style, BANNER_TIER_STYLES.homeWaters.accent);
    } finally {
        monuments.dispose();
    }
});

test('lifetime commit #1 reads "Keel Laid", never "Maiden Voyage"', () => {
    const target = bus();
    const rules = new MonumentRules();
    assert.equal(rules.classifyMilestone(1), 'maiden');
    assert.equal(rules.classifyMilestone(10), 'ribbon');
    assert.equal(rules.classifyMilestone(2), null);
    assert.equal(milestoneTitle('maiden', 'alpha', 1), 'Keel Laid - alpha');

    const monuments = new ChronicleMonuments({ eventTarget: target });
    try {
        monuments._spawnMilestone('maiden', { project: '/w/alpha' }, 1, 1000);
        const banner = target.banners.at(-1);
        assert.equal(banner.tier, 'maiden');
        assert.equal(banner.text, 'Keel Laid - alpha');
        assert.equal(banner.expiresAt - banner.startedAt, MILESTONE_DURATIONS_MS.maiden);
        for (const tier of ['maiden', 'ribbon', 'flagship', 'aurora']) {
            assert.doesNotMatch(milestoneTitle(tier, 'alpha', 1), /Maiden Voyage|Home Waters/, tier);
        }
        assert.notEqual(banner.text, christeningText('alpha'), 'christening and commit #1 never share a title');
    } finally {
        monuments.dispose();
    }
});

test('RepoStones keeps the maiden cairn tier for commit #1', () => {
    assert.equal(lifetimeTierFor(1), 'maiden');
    assert.equal(lifetimeTierFor(9), 'maiden');
    assert.equal(lifetimeTierFor(10), 'ribbon');
    assert.equal(repoStoneSpriteFor(1), REPO_STONE_SPRITES.maiden);
    assert.ok(REPO_STONE_SPRITES.maiden, 'maiden cairn sprite present');
    assert.equal(REPO_STONE_SPRITES.homeWaters, undefined, 'homeWaters is a banner tier, not a stone tier');
});

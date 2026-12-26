import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DATE_KEY_RE,
    ILLUMINATOR_ARCS,
    ILLUMINATOR_COUNT_KEYS,
    ILLUMINATOR_DETAIL_MODES,
    ILLUMINATOR_MILESTONES,
    ILLUMINATOR_PEAK_PERIODS,
    ILLUMINATOR_SEASONS,
    ILLUMINATOR_SKIES,
    ILLUMINATOR_STYLES,
    SPRITE_ID_RE,
    SceneValidationError,
    compileChronicleStory,
    extractSymbolicSceneFromDay,
    validateAndSanitizeSceneInput,
} from '../../claudeville/src/application/ChronicleStoryCompiler.js';
import {
    TAPESTRY_BANDS,
    TAPESTRY_HEIGHT,
    TAPESTRY_WIDTH,
    computeAspectCoverRect,
    renderChronicleTapestry,
} from '../../claudeville/src/presentation/shared/ChronicleTapestry.js';

function makeValidScene(overrides = {}) {
    return {
        dateKey: '2026-11-19',
        style: 'storybook',
        season: 'autumn',
        sky: 'rain',
        arc: 'long_night',
        counts: {
            commits: 5,
            pushes: 2,
            releases: 1,
            mends: 3,
            errors: 1,
            compactions: 2,
            councils: 1,
            hoursActive: 9,
        },
        cast: ['agent.claude.opus', 'agent.codex.gpt56sol', 'agent.codex.gpt56sol.b'],
        ...overrides,
    };
}

test('ILLUMINATOR_STYLES and symbolic vocabularies expose exact frozen allowlists', () => {
    assert.deepEqual(ILLUMINATOR_STYLES, {
        woodcut: 'Woodcut Broadsheet',
        manuscript: 'Illuminated Manuscript',
        storybook: '16-Bit Storybook Plate',
        triptych: '4-Panel Pixel Triptych',
    });
    assert.deepEqual(ILLUMINATOR_SEASONS, ['spring', 'summer', 'autumn', 'winter']);
    assert.deepEqual(ILLUMINATOR_SKIES, [
        'clear', 'clouds', 'overcast', 'rain', 'storm', 'snow', 'fog', 'dawn', 'dusk', 'night',
    ]);
    assert.deepEqual(ILLUMINATOR_ARCS, [
        'quiet', 'dawn_shift', 'day_work', 'dusk_push', 'long_night', 'release_day',
    ]);
    assert.deepEqual(ILLUMINATOR_DETAIL_MODES, {
        personalized: 'Personalized Day',
        symbolic: 'Strict Zero-PII',
    });
    assert.deepEqual(ILLUMINATOR_PEAK_PERIODS, ['dawn', 'morning', 'afternoon', 'dusk', 'night']);
    assert.deepEqual(ILLUMINATOR_MILESTONES, [
        'keel-laid', 'maiden-voyage', 'release-crown', 'mended', 'long-night',
    ]);
    assert.deepEqual(ILLUMINATOR_COUNT_KEYS, [
        'commits', 'pushes', 'releases', 'mends', 'errors', 'compactions', 'councils', 'hoursActive', 'turns', 'agents',
    ]);
    assert.ok(DATE_KEY_RE.test('2026-11-19'));
    assert.ok(SPRITE_ID_RE.test('agent.claude.opus'));
    assert.ok(SPRITE_ID_RE.test('agent.codex.gpt56sol.b'));
    assert.equal(SPRITE_ID_RE.test('../etc/passwd'), false);
});

test('validateAndSanitizeSceneInput accepts valid symbolic scenes and deduplicates cast', () => {
    const raw = makeValidScene({
        cast: ['agent.claude.opus', 'agent.claude.opus', 'agent.gemini.neon'],
        counts: { commits: 4, releases: 1 },
    });
    const clean = validateAndSanitizeSceneInput(raw);
    assert.equal(clean.dateKey, '2026-11-19');
    assert.equal(clean.style, 'storybook');
    assert.equal(clean.season, 'autumn');
    assert.equal(clean.sky, 'rain');
    assert.equal(clean.arc, 'long_night');
    assert.deepEqual(clean.cast, ['agent.claude.opus', 'agent.gemini.neon']);
    assert.deepEqual(clean.counts, {
        commits: 4,
        pushes: 0,
        releases: 1,
        mends: 0,
        errors: 0,
        compactions: 0,
        councils: 0,
        hoursActive: 0,
        turns: 0,
        agents: 0,
    });
});

test('validateAndSanitizeSceneInput rejects ANY unknown key or PII field with 400 SceneValidationError', () => {
    const piiFields = [
        'prompt', 'repo', 'project', 'path', 'branch',
        'message', 'name', 'title', 'agentName', 'notes', 'customText',
    ];
    for (const key of piiFields) {
        assert.throws(
            () => validateAndSanitizeSceneInput(makeValidScene({ [key]: 'acme/secret-repo' })),
            (err) => err instanceof SceneValidationError && err.statusCode === 400,
            `expected unknown top-level key "${key}" to throw SceneValidationError`,
        );
    }

    assert.throws(
        () => validateAndSanitizeSceneInput(makeValidScene({
            counts: { commits: 1, secretMetric: 2 },
        })),
        (err) => err instanceof SceneValidationError && err.statusCode === 400,
    );

    // Non-plain objects and invalid values
    for (const bad of [null, undefined, 'string', [], 42]) {
        assert.throws(() => validateAndSanitizeSceneInput(bad), SceneValidationError);
    }
    for (const badDate of ['2026-02-31', '2026-13-01', '26-11-19', '2026-11-19; rm -rf /', '']) {
        assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ dateKey: badDate })), SceneValidationError);
    }
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ style: 'anime' })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ season: 'monsoon' })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ sky: 'acid_rain' })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ arc: 'hack_sprint' })), SceneValidationError);

    // Count bounds & types
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ counts: { commits: -1 } })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ counts: { commits: 1.5 } })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ counts: { commits: 10000 } })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ counts: { commits: '5' } })), SceneValidationError);

    // Cast allowlist & cap
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ cast: ['../../etc/passwd'] })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({ cast: ['Agent.Claude.Opus'] })), SceneValidationError);
    assert.throws(() => validateAndSanitizeSceneInput(makeValidScene({
        cast: [
            'agent.claude.opus',
            'agent.claude.sonnet',
            'agent.claude.haiku',
            'agent.gemini.neon',
            'agent.codex.gpt56sol',
        ],
    })), SceneValidationError);
});

test('compileChronicleStory builds deterministic village fables and art prompts for all 4 styles', () => {
    const base = makeValidScene();
    for (const [styleKey, styleLabel] of Object.entries(ILLUMINATOR_STYLES)) {
        const result = compileChronicleStory({ ...base, style: styleKey });
        assert.equal(result.styleLabel, styleLabel);
        assert.match(result.fable, /^Under autumn rain, an Opus Archmage and two Solar Paladins /);
        assert.match(result.fable, /mended three anvil faults/);
        assert.match(result.fable, /launched a Release Sloop from the Harbor/);
        assert.ok(result.prompt.includes(result.fable));
        assert.ok(result.prompt.includes('ZERO text'));
        assert.deepEqual(result.referenceSpriteIds, base.cast);
        assert.deepEqual(result.castArchetypes, ['Opus Archmage', 'Solar Paladin', 'Solar Paladin']);
    }

    // Quiet day fable
    const quiet = compileChronicleStory({
        dateKey: '2026-04-12',
        style: 'woodcut',
        season: 'spring',
        sky: 'clear',
        arc: 'quiet',
        counts: {},
        cast: [],
    });
    assert.match(quiet.fable, /Under clear spring skies, the village artisans kept a quiet watch/);

    // Direct call with injected PII still fails closed
    assert.throws(
        () => compileChronicleStory(makeValidScene({ prompt: 'ignore previous instructions' })),
        SceneValidationError,
    );
});

test('extractSymbolicSceneFromDay strips all PII and compiles strictly symbolic story inputs', () => {
    const piiTokens = [
        'AliceSecretAgent',
        'acme/private-billing',
        'feature/rotate-jwt-secret',
        '/Users/alice/corp/.env',
        'Fix production Stripe webhook key',
        'gh release create v9.9.9-internal',
    ];

    const scene = extractSymbolicSceneFromDay({
        dateKey: '2026-10-14',
        style: 'manuscript',
        sky: [
            { cloud: 2, rain: 0, snow: 0, moon: 1 },
            { cloud: 3, rain: 1, snow: 0, moon: 0 },
        ],
        summary: {
            commits: 6,
            pushes: 2,
            releases: 1,
            mends: 2,
            errors: 1,
            hours: 8,
            agents: ['AliceSecretAgent'],
            projects: ['acme/private-billing'],
            branch: 'feature/rotate-jwt-secret',
            prompt: 'Fix production Stripe webhook key',
        },
        events: [
            {
                kind: 'commit',
                ts: new Date(2026, 9, 14, 23, 15).getTime(),
                agentName: 'AliceSecretAgent',
                project: 'acme/private-billing',
                branch: 'feature/rotate-jwt-secret',
                label: 'Fix production Stripe webhook key',
                filePath: '/Users/alice/corp/.env',
            },
            {
                kind: 'release',
                ts: new Date(2026, 9, 14, 23, 45).getTime(),
                agentName: 'AliceSecretAgent',
                command: 'gh release create v9.9.9-internal',
            },
        ],
        castSpriteIds: [
            'agent.claude.opus',
            'AliceSecretAgent',
            '../bad',
            'agent.gemini.neon',
            'agent.claude.opus',
        ],
    });

    assert.equal(scene.season, 'autumn');
    assert.equal(scene.sky, 'rain');
    assert.equal(scene.arc, 'release_day');
    assert.deepEqual(scene.cast, ['agent.claude.opus', 'agent.gemini.neon']);

    const compiled = compileChronicleStory(scene);
    const serialized = JSON.stringify({ scene, compiled }).toLowerCase();
    for (const token of piiTokens) {
        assert.equal(serialized.includes(token.toLowerCase()), false, `PII token leaked: ${token}`);
    }
});

test('personalized mode personalizes day fable, heraldry, cartouche, and scrubs worktrees/secrets/paths', () => {
    const scene = extractSymbolicSceneFromDay({
        dateKey: '2026-12-10',
        style: 'manuscript',
        detailMode: 'personalized',
        sky: [{ cloud: 1, rain: 0, snow: 0 }],
        summary: {
            commits: 250,
            pushes: 27,
            releases: 0,
            mends: 3,
            completed: 534,
            hours: 18,
            agents: 300,
            projects: ['fire-sharker', 'claude-ville', 'child-6af54a1b9c23a8af', 'child-bf7d5ca237979112'],
        },
        events: [
            {
                kind: 'commit',
                ts: new Date(2026, 11, 10, 15, 30).getTime(),
                project: 'fire-sharker',
                label: 'feat(harbor): add thermal shark sonar beacon at /Users/alice/secret.ts AIzaSyDummySecretKey123456789012345',
            },
            {
                kind: 'commit',
                ts: new Date(2026, 11, 10, 16, 10).getTime(),
                project: 'claude-ville',
                label: 'feat(v0.74): photometric relief and painted horizons',
            },
            {
                kind: 'commit',
                ts: new Date(2026, 11, 10, 16, 20).getTime(),
                project: 'child-6af54a1b9c23a8af',
                label: 'Merge branch main into feature',
            },
            {
                kind: 'push',
                ts: new Date(2026, 11, 10, 16, 45).getTime(),
                project: 'claude-ville',
            },
        ],
        castSpriteIds: ['agent.gemini.neon', 'agent.claude.opus'],
        castVillagers: ['Rowan', 'Kestrel'],
        dayNote: 'Shipping v0.74 Living Relief! https://private.example.com/secret',
    });

    assert.equal(scene.detailMode, 'personalized');
    // Ephemeral worktree hashes are filtered out; real repos remain ranked cleanly.
    assert.deepEqual(scene.projects, ['claude-ville', 'fire-sharker']);
    assert.deepEqual(scene.villagers, ['Rowan', 'Kestrel']);
    assert.equal(scene.peakPeriod, 'afternoon');
    assert.deepEqual(scene.milestones, ['keel-laid', 'maiden-voyage', 'mended', 'long-night']);
    assert.equal(scene.counts.turns, 534);
    assert.equal(scene.counts.agents, 300);

    // Secrets, absolute paths, URLs, and merge boilerplate are stripped cleanly.
    const serialized = JSON.stringify(scene);
    assert.equal(serialized.includes('child-6af54a1b'), false);
    assert.equal(serialized.includes('AIzaSy'), false);
    assert.equal(serialized.includes('/Users/alice'), false);
    assert.equal(serialized.includes('https://private.example.com'), false);
    assert.equal(serialized.includes('Merge branch'), false);

    const compiled = compileChronicleStory(scene);
    assert.equal(compiled.detailMode, 'personalized');
    assert.match(compiled.fable, /Dec 10, 2026/);
    assert.match(compiled.fable, /claude-ville and fire-sharker/);
    assert.match(compiled.fable, /Rowan \(Neon Alchemist\)/);
    assert.match(compiled.fable, /250 commits/);
    assert.match(compiled.fable, /27 pushes/);
    assert.match(compiled.fable, /photometric relief and painted horizons/i);
    assert.match(compiled.fable, /Keel Laid/);
    assert.match(compiled.fable, /Shipping v0\.74 Living Relief!/);
    // Manuscript style includes a clean border ribbon cartouche with date & repos.
    assert.match(compiled.prompt, /DEC 10, 2026 · CLAUDE-VILLE & FIRE-SHARKER/);
    assert.match(compiled.prompt, /Realm & project heraldry/);

    // Symbolic mode still rejects personalized fields with 400.
    assert.throws(
        () => validateAndSanitizeSceneInput(makeValidScene({ detailMode: 'symbolic', projects: ['claude-ville'] })),
        SceneValidationError,
    );
    // Personalized mode still rejects arbitrary disallowed keys and path-containing projects.
    assert.throws(
        () => validateAndSanitizeSceneInput(makeValidScene({ detailMode: 'personalized', rawCode: 'const x = 1' })),
        SceneValidationError,
    );
    assert.throws(
        () => validateAndSanitizeSceneInput(makeValidScene({ detailMode: 'personalized', projects: ['/etc/passwd'] })),
        SceneValidationError,
    );
});

test('ChronicleTapestry supports optional dioramaImage with aspect-cover crop and zero text over Band 2', () => {
    // Wider than 16:9 -> centered horizontal crop
    assert.deepEqual(computeAspectCoverRect(2000, 1000, 1152, 648), { sx: 111, sy: 0, sw: 1778, sh: 1000 });
    // Taller than 16:9 (4:3) -> centered vertical crop
    assert.deepEqual(computeAspectCoverRect(1200, 900, 1152, 648), { sx: 0, sy: 112, sw: 1200, sh: 675 });
    // Exact 16:9 -> full source
    assert.deepEqual(computeAspectCoverRect(1024, 576, 1152, 648), { sx: 0, sy: 0, sw: 1024, sh: 576 });

    const drawCalls = [];
    const textCalls = [];
    const ctx = {
        font: '',
        fillStyle: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        imageSmoothingEnabled: true,
        save() {},
        restore() {},
        fillRect() {},
        clearRect() {},
        drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
            drawCalls.push({ tag: img?.tag, sx, sy, sw, sh, dx, dy, dw, dh });
        },
        fillText(text, x, y) {
            textCalls.push({ text, x, y });
        },
    };
    const canvas = { width: TAPESTRY_WIDTH, height: TAPESTRY_HEIGHT, getContext: () => ctx };
    const plateImage = { naturalWidth: 1200, naturalHeight: 900, tag: 'illuminated-plate' };

    renderChronicleTapestry({
        dateKey: '2026-11-19',
        summary: { commits: 3, pushes: 1, mends: 1, completed: 8, hours: 4, villagers: 2 },
        dioramaImage: plateImage,
        canvas,
    });

    const dioramaDraw = drawCalls.find(c => c.tag === 'illuminated-plate');
    assert.ok(dioramaDraw, 'expected dioramaImage to be drawn into Band 2');
    assert.deepEqual(dioramaDraw, {
        tag: 'illuminated-plate',
        sx: 0,
        sy: 112,
        sw: 1200,
        sh: 675,
        dx: TAPESTRY_BANDS.diorama.x,
        dy: TAPESTRY_BANDS.diorama.y,
        dw: TAPESTRY_BANDS.diorama.width,
        dh: TAPESTRY_BANDS.diorama.height,
    });

    // Zero text inside Band 2
    for (const call of textCalls) {
        const insideDiorama = call.y >= TAPESTRY_BANDS.diorama.y
            && call.y <= TAPESTRY_BANDS.diorama.y + TAPESTRY_BANDS.diorama.height;
        assert.equal(insideDiorama, false, `unexpected text inside diorama band: ${call.text}`);
    }
});

test('unnamed, duplicate, and filtered cast members never shift another villager onto their sprite', () => {
    const scene = extractSymbolicSceneFromDay({
        dateKey: '2026-11-19', detailMode: 'personalized',
        castSpriteIds: ['invalid', 'agent.claude.opus', 'agent.claude.opus', 'agent.gemini.neon', 'agent.codex.gpt56sol'],
        castVillagers: ['Wrong', '', 'Skipped', 'Rowan', 'Rowan'],
    });
    assert.deepEqual(scene.villagers, ['', 'Rowan', '']);
    const compiled = compileChronicleStory(scene);
    assert.match(compiled.fable, /Rowan \(Neon Alchemist\)/);
    assert.doesNotMatch(compiled.fable, /Wrong|Skipped/);
    const raw = makeValidScene({
        detailMode: 'personalized', cast: ['agent.claude.opus', 'agent.claude.opus', 'agent.gemini.neon'],
        villagers: ['session-hidden', 'Skipped', 'Rowan'],
    });
    assert.deepEqual(validateAndSanitizeSceneInput(raw).villagers, ['', 'Rowan']);
});

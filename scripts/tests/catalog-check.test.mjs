import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const read = (relativePath) => fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');

test('every top-level smoke script appears in the smoke catalog', () => {
    const catalog = read('scripts/smoke/README.md');
    const names = fs.readdirSync(path.join(REPO_ROOT, 'scripts', 'smoke'))
        .filter((name) => name.endsWith('.mjs'));
    for (const name of names) assert.ok(catalog.includes(`\`${name}\``), `missing smoke catalog row for ${name}`);
});

test('every verification npm script appears in a verification catalog', () => {
    const scripts = JSON.parse(read('package.json')).scripts;
    const catalogs = `${read('scripts/tests/README.md')}\n${read('scripts/smoke/README.md')}`;
    const prefixes = ['check:', 'test:', 'verify:', 'models:', 'release:', 'validate:', 'gate:'];
    for (const name of Object.keys(scripts).filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))) {
        assert.ok(catalogs.includes(`\`${name}\``), `missing verification catalog entry for ${name}`);
    }
});

test('every docs markdown file appears in the docs index', () => {
    const index = read('docs/README.md');
    const names = fs.readdirSync(path.join(REPO_ROOT, 'docs')).filter((name) => name.endsWith('.md'));
    for (const name of names) assert.ok(index.includes(name), `missing docs index entry for ${name}`);
});

// Existing filenames are stable references in docs and reviews. New suites use behavior names.
const legacyNames = Object.freeze([
    'a07c-strip-feet-repair.test.mjs',
    'c01-night-firelight.test.mjs',
    'c02-ground-craft.test.mjs',
    'c03-water-parity.test.mjs',
    'c04-villager-lod.test.mjs',
    'c05-landmark-craft.test.mjs',
    'c06-smoke-wet-cleanup.test.mjs',
    'c10-taskboard-board.test.mjs',
    'c16-night-occupancy-gate.test.mjs',
    'integration/r1-18.pipeline-replay.test.mjs',
    'nfs-agent-manager-outcomes.test.mjs',
    'nfs-agent-sprite-cache.test.mjs',
    'nfs-antigravity-portrait.test.mjs',
    'nfs-asset-decode-budget.test.mjs',
    'nfs-asset-pins-and-visit-memo.test.mjs',
    'nfs-attention-plates.test.mjs',
    'nfs-audio-caps.test.mjs',
    'nfs-benchmark-smoke.test.mjs',
    'nfs-boot-visibility.test.mjs',
    'nfs-camera-solver.test.mjs',
    'nfs-canvas-pool-mask.test.mjs',
    'nfs-canvas-reclaim.test.mjs',
    'nfs-chronicle-batch.test.mjs',
    'nfs-claude-aggregate.test.mjs',
    'nfs-codex-tail-cache.test.mjs',
    'nfs-council-tethers.test.mjs',
    'nfs-crowd-lod-bake.test.mjs',
    'nfs-crowd-orca.test.mjs',
    'nfs-domain-services.test.mjs',
    'nfs-drawable-weather-particles.test.mjs',
    'nfs-generated-name-store.test.mjs',
    'nfs-git-shell-parser.test.mjs',
    'nfs-git-worker-perf.test.mjs',
    'nfs-ground-cues-reflections.test.mjs',
    'nfs-harbor-perf.test.mjs',
    'nfs-island-air.test.mjs',
    'nfs-lights-and-atlas.test.mjs',
    'nfs-monuments-activity.test.mjs',
    'nfs-palette-lut.test.mjs',
    'nfs-phase5-hygiene.test.mjs',
    'nfs-postfx-ladder.test.mjs',
    'nfs-relationship-affinity.test.mjs',
    'nfs-repo-color.test.mjs',
    'nfs-secondary-adapters.test.mjs',
    'nfs-server-coalescing.test.mjs',
    'nfs-sim-hygiene.test.mjs',
    'nfs-telemetry-homedistrict.test.mjs',
    'nfs-visit-allocator.test.mjs',
    'nfs-world-scenarios.test.mjs',
    'nfs-ws-reconnect.test.mjs',
    'p3-actor-label-alloc.test.mjs',
    'p3-burst-closed-panels.test.mjs',
    'p3-server-codex-backscan.test.mjs',
    'r1-01.appearance-identity.test.mjs',
    'r1-02.attention-payload.test.mjs',
    'r1-03.cue-dedupe.test.mjs',
    'r1-09.cache-token-normalize.test.mjs',
    'r1-12.perf-telemetry.test.mjs',
    'r1-15.spend-rollup.test.mjs',
    'r1-16.search-index.test.mjs',
    'r1-17.chronicle-retention.test.mjs',
    'r1-19.cue-captions.test.mjs',
    'r2-02.adapter-parity.test.mjs',
    'r2-02.pricing.test.mjs',
    'r2-03.spatial-audio.test.mjs',
    'r2-04.intent-bubbles.test.mjs',
    'r2-05.relationship-panel.test.mjs',
    'r2-06.model-behaviour.test.mjs',
    'r2-08.audio-mixer.test.mjs',
    'r2-09.milestone-banner.test.mjs',
    'r2-10.unattended-digest.test.mjs',
    'r2-11.chronicle-export.test.mjs',
    'r2-12.git-worker.test.mjs',
    'r3-01.sprite-split.test.mjs',
    'r3-linger.departure.test.mjs',
    'r3-settings.panel.test.mjs',
    'r4-dialogue.contract.test.mjs',
    'r4-dialogue.rendering.test.mjs',
    'v069-audio-options.test.mjs',
    'v069-hall-of-lives.test.mjs',
    'v069-quota-rail.test.mjs',
    'v069-runic-terrace.test.mjs',
    'v069-speech-idyllic.test.mjs',
    'v069-t3code-adapters.test.mjs',
    'v073-illuminators-press.test.mjs',
    'w0-a.surgical-fixes.test.mjs',
    'w0-b.flow-fields.test.mjs',
    'w0-d.visual-qa.test.mjs',
    'w1-a.ground-1x1.test.mjs',
    'w1-a.world-attention.test.mjs',
    'w1-b.camera-dt.test.mjs',
    'w1-b.water-reflections.test.mjs',
    'w1-contracts.test.mjs',
    'w1-council-a.test.mjs',
    'w1-d.motion-clock-wiring.test.mjs',
    'w1-e.link-state.test.mjs',
    'w1-f.provider-health.test.mjs',
    'w1-g.dashboard-health.test.mjs',
    'w1-h.topbar-signal.test.mjs',
    'w1-i.panel-lifecycle.test.mjs',
    'w1-j.life-episodes.test.mjs',
    'w1-wire.integration.test.mjs',
    'w2-a.color-script.test.mjs',
    'w2-a.flight-recorder.test.mjs',
    'w2-b.pixel-ledger.test.mjs',
    'w2-b.pixel-weather.test.mjs',
    'w2-c.four-seasons.test.mjs',
    'w3-a.incident-marks.test.mjs',
    'w3-b.pressure-budget.test.mjs',
    'w3-c.artifacts-data-contracts.test.mjs',
    'w3-c.book-of-lives.test.mjs',
    'w3-d.solar-shadow.test.mjs',
    'w3-d.still-work-weather-patina.test.mjs',
    'w3-e.verified-outcomes.test.mjs',
    'w3-f.audio-priority.test.mjs',
    'w3-fix-a.contracts-beat-lease.test.mjs',
    'w3-fix-b.body-marks-routing.test.mjs',
    'w3-integration.test.mjs',
    'w4-a.gpu-lighting.test.mjs',
    'w4-a.material-packet.test.mjs',
    'w4-a.signage-cresting.test.mjs',
    'w4-b.building-windows.test.mjs',
    'w4-b.client-perf.test.mjs',
    'w4-b.strip-promenade.test.mjs',
    'w4-c.ground-haze.test.mjs',
    'w4-c.scene-categories.test.mjs',
    'w4-c.theatre-council-glass.test.mjs',
    'w4-d.channel-source-identity.test.mjs',
    'w4-d.dashboard-folio.test.mjs',
    'w4-e.chronicle-postcard.test.mjs',
    'w4-e.sidebar-coalesce.test.mjs',
    'w4-fix-a.glass-ribbon-theatre.test.mjs',
    'w4-fix-b.postcard-promenade-wiring.test.mjs',
    'w4-fix-c.folio-tapestry-dashboard.test.mjs',
    'w4-pre.glass-motifs-ribbon.test.mjs',
    'w5-a-wire.gpu-frontier.test.mjs',
    'w5-a.lifecycle-fixes.test.mjs',
    'w5-a.planar-water.test.mjs',
    'w5-b-wire.openfront-cutaways.test.mjs',
    'w5-b.openfront-cutaways.test.mjs',
    'w5-b.ui-fixes.test.mjs',
    'w5-bridge-lanterns.test.mjs',
    'w5-c-wire.orca-auction-live.test.mjs',
    'w5-c.gpu-materials.test.mjs',
    'w5-c.orca-auction.test.mjs',
    'w5-d.wind-shafts.test.mjs',
    'w6-a-wire.e2-terraces.test.mjs',
    'w6-a.surface-projection.test.mjs',
    'w6-b-wire.chronicle-loom-live.test.mjs',
    'w6-c-wire.evensong-tide-sky.test.mjs',
]);

test('new suite names describe behavior without campaign prefixes', () => {
    const coded = /^(?:[wrp]\d-|v0\d+-|nfs-|c\d\d-|a\d\d)/i;
    for (const file of fs.readdirSync(TEST_DIR, { recursive: true })) {
        if (!file.endsWith('.test.mjs') || !coded.test(path.basename(file))) continue;
        assert.ok(legacyNames.includes(file.split(path.sep).join('/')), `Use a descriptive test filename for ${file}`);
    }
});

test('literal npm script targets and local JavaScript entrypoints exist', () => {
    const { scripts } = JSON.parse(read('package.json'));
    for (const [owner, command] of Object.entries(scripts)) {
        for (const [, target] of command.matchAll(/\bnpm\s+run(?:-script)?\s+['"]?([\w:.-]+)/g)) {
            assert.ok(Object.hasOwn(scripts, target), `${owner} references missing npm script ${target}`);
        }
        for (const [, file] of command.matchAll(/\bnode\s+(?:--[\w=-]+\s+)*['"]?([\w./-]+\.[cm]?js)\b/g)) {
            assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), `${owner} references missing entrypoint ${file}`);
        }
    }
});

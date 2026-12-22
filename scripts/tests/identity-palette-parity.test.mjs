import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';

import registry from '../../claudeville/src/config/models.json' with { type: 'json' };
import palettes from '../../claudeville/assets/sprites/characters/roster-palettes.json' with { type: 'json' };
import { PALETTE_LUT_WIDTH, writePaletteRow } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import golden from './fixtures/identity-palette-parity.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const { decorateSessionPresentation } = require('../../claudeville/adapters/sessionPresentation.js');
const portrait = require('../../claudeville/services/portraitRenderer.js');

const providers = ['', 'claude', 'codex', 'openai', 'gemini', 'grok', 'kimi', 'opencode', 'omp',
    'deepseek', 'zai', 'glm', 'antigravity', 'agy', 't3code'];
const efforts = [null, 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
// These team names cover all ten categorical hues. The harness hue takes precedence over its team.
const teams = [null, 'team-0', 'team-1', 'team-2', 'team-3', 'team-4', 'team-5', 'team-6',
    'team-7', 'team-12', 'team-13', 'harness'];

function matrix() {
    return Object.fromEntries(registry.models.map(({ id, sample: model }) => {
        const hash = createHash('sha256');
        for (const provider of providers) {
            const paletteProvider = portrait.providerPaletteKey({ model, provider });
            for (const effort of efforts) {
                const { displayModel, modelColor, spriteId } = decorateSessionPresentation({ model, effort, provider });
                hash.update(JSON.stringify([model, provider, effort, displayModel, modelColor, spriteId]));
                for (const teamName of teams) {
                    const agentId = `parity-${teamName ?? 'solo'}`;
                    const agentColor = teamName === 'harness' ? 'cyan' : null;
                    const { spriteId: body } = portrait.getModelVisualIdentity(model, effort, provider, agentId);
                    const variant = portrait.agentPaletteVariant(agentId, model, paletteProvider);
                    const accent = portrait.agentTrimAccent({ teamName, agentColor });
                    const trim = accent?.slice(1).match(/../g).map(byte => parseInt(byte, 16)) ?? null;
                    const palette = palettes.models[body];
                    const robe = palette?.robeColors.map(([r, g, b, anchor]) =>
                        portrait.shiftRobeColor([r, g, b], variant, palette.robeAnchors[anchor], palette.robeTurns)) ?? [];
                    hash.update(JSON.stringify([teamName, body, variant, trim, robe]));
                    const row = new Uint8Array(PALETTE_LUT_WIDTH * 4);
                    writePaletteRow(row, { model: body, variant, trim });
                    hash.update(row);
                }
            }
        }
        return [id, hash.digest('hex')];
    }));
}

// One digest per registry row captures the exact pre-refactor output at 06712344;
// a row added since then records its first output. The claude.sonnet body rows
// were re-recorded for the owner-approved authored cloak hues (robeTurns).
test('session identity and robe RGB match the pre-refactor matrix', () => {
    assert.deepEqual(matrix(), golden);
});

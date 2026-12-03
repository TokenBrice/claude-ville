import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSpriteManifest } from '../sprites/manifest-utils.mjs';
import { warnOnUnreferencedIds } from '../sprites/manifest-validator.mjs';

test('the pennant strip is live by asset URL and an unused overlay still warns', (t) => {
    const { statusOverlays } = loadSpriteManifest();
    const pennant = statusOverlays.find(({ id }) => id === 'overlay.pennantStrip');
    assert.ok(pennant?.assetPath);

    const unused = { id: 'overlay.unusedTest', assetPath: `${pennant.assetPath}.bak` };
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(warnOnUnreferencedIds({ statusOverlays: [pennant, unused] }), 1);
    assert.match(warn.mock.calls[0].arguments[0], /^WARN UNREFERENCED: overlay\.unusedTest /);
});

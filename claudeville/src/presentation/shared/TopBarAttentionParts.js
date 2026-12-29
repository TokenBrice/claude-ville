import { eventShapeSvgPath } from './EventShapes.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// The actionable buckets in display precedence (SignalLedger ACTIONABLE_BUCKETS
// order), with the same words and motifs the World's attention plates use,
// and the frame-kit slice (9.5) the lit slot wears when the bucket leads.
export const ATTENTION_PARTS = Object.freeze([
    Object.freeze({ key: 'needsYou', word: 'NEEDS YOU', modifier: 'needs-you', noun: 'waiting for you', motif: 'needs-you', frame: 'cv-frame--attn' }),
    Object.freeze({ key: 'errors', word: 'ERROR', modifier: 'error', noun: 'errored', motif: 'alert', frame: 'cv-frame--attn-error' }),
    Object.freeze({ key: 'quota', word: 'LIMIT', modifier: 'limit', noun: 'rate-limited', motif: 'limit-gate', frame: 'cv-frame--attn-limit' }),
]);

export function attentionGlyph(motif) {
    const glyph = document.createElementNS(SVG_NS, 'svg');
    glyph.setAttribute('class', 'topbar__attn-glyph');
    glyph.setAttribute('viewBox', '4 4 8 8');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.setAttribute('focusable', 'false');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', eventShapeSvgPath(motif));
    glyph.appendChild(path);
    return glyph;
}

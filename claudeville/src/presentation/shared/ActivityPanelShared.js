import { el } from './DomSafe.js';
import { eventShapeSvgPath, eventShapeSvgViewBox } from './EventShapes.js';

export function departed(agent) {
    return Boolean(agent?.isDeparted || agent?.departedAt || agent?.sessionEndedAt);
}

// 7.4 — header ghost buttons carry 8x8 art-pixel glyphs drawn at 2x (16px),
// so the chrome never falls back to a third typeface for ⧉ or a pin.
export function chromeIcon(pathData) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 8 8');
    svg.setAttribute('class', 'activity-panel__icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', pathData);
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
}

// W4.4 (§4.8) — crisp 1 px provenance marginalia glyph in the left gutter,
// drawn from the shared EventShapes silhouettes used by the thought layer.
export function marginaliaGlyph(shapeId, title = '') {
    const shape = eventShapeSvgPath(shapeId) ? shapeId : 'read-page';
    const children = [];
    if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', eventShapeSvgViewBox(shape));
        svg.setAttribute('class', 'activity-panel__marginalia-svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');
        svg.setAttribute('shape-rendering', 'crispEdges');
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('fill', 'currentColor');
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('d', eventShapeSvgPath(shape));
        svg.appendChild(path);
        children.push(svg);
    }
    return el('span', {
        className: ['activity-panel__marginalia', `activity-panel__marginalia--${shape}`],
        title: title || undefined,
        dataset: { marginalia: shape },
    }, children);
}

export function titleize(value) {
    return String(value || '')
        .replace(/[\/_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\b\w/g, char => char.toUpperCase());
}

export function emptyState(text) {
    return el('div', { className: 'activity-panel__empty', text });
}

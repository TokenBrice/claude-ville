// C4 — the inspection aperture model (plan 4.1) and the occupied-room slot
// allocator it feeds (plan 4.2).
//
// Both are pure: the aperture is a *presentation* of the sessions the building
// panel already lists (presence/signal/queue split in
// `shared/BuildingInstrumentModel.js`), never the sprite's physical position.
// Nothing here invents an occupant, and `overflow` is always an exact count —
// never "many", never a percentage.

// Explicit inspection only: the aperture opens on selection at this zoom or
// closer. Below it the exterior is untouched and the building keeps its
// ordinary counts.
export const APERTURE_MIN_ZOOM = 2;

// W5-B (R8) — The Glass opens a cutaway only after the lens has dwelt this
// long on the same building at inspection zoom. There is no hover-peep and no
// zoom-auto: selection at `z >= 2` or this dwell are the only two triggers.
export const APERTURE_GLASS_DWELL_MS = 300;

// W5-B (D6) — the two layer stacks an aperture may author: the shipped
// sectional view, or a lifted-roof cutaway whose `roof` (the wall and roof
// crop it replaces) leaves first.
export const APERTURE_LAYERS_3 = Object.freeze(['aperture', 'interior', 'foreground']);
export const APERTURE_LAYERS_4 = Object.freeze(['roof', 'aperture', 'interior', 'foreground']);

/**
 * Name the roles of a 3- or 4-layer aperture stack, or null for anything
 * else. Roles are positional, so an authored stack may rename its layers:
 * `[roof?, aperture, interior, foreground]`.
 */
export function normalizeApertureLayers(layers) {
    if (!Array.isArray(layers) || (layers.length !== 3 && layers.length !== 4)) return null;
    const names = layers.map((name) => (typeof name === 'string' ? name.trim() : ''));
    if (names.some((name) => !name) || new Set(names).size !== names.length) return null;
    const offset = names.length - 3;
    return Object.freeze({
        layers: Object.freeze(names),
        roof: offset ? names[0] : null,
        aperture: names[offset],
        interior: names[offset + 1],
        foreground: names[offset + 2],
        hasRoof: offset === 1,
    });
}

/**
 * The explicit inspection trigger (R1/R8), evaluated on the camera's rest
 * zoom: `selection` when the building is the selected one at
 * `zoom >= minZoom`, else `glass` once The Glass has dwelt
 * `APERTURE_GLASS_DWELL_MS` on it at that zoom, else null. A selection always
 * wins over the lens, and nothing opens on hover or on zoom alone.
 */
export function resolveApertureTrigger({
    buildingType = null,
    selectedType = null,
    glassType = null,
    glassDwellMs = 0,
    zoom = 0,
    minZoom = APERTURE_MIN_ZOOM,
    dwellMs = APERTURE_GLASS_DWELL_MS,
} = {}) {
    const type = buildingType ? String(buildingType) : '';
    if (!type || !(Number(zoom) >= minZoom)) return null;
    if (selectedType === type) return 'selection';
    if (glassType === type && Number(glassDwellMs) >= dwellMs) return 'glass';
    return null;
}

/**
 * Whether the sprite-local point (x, y) lies inside an aperture `cut`
 * (`{ x0, x1, top, bottom, slope }`: the parallelogram between x0 and x1 whose
 * top and bottom edges rise along the wall at `slope` px per px). B3-01 — a
 * room pane inside the cut stays dark while the aperture is open.
 */
export function apertureCutContains(cut, x, y) {
    if (!cut || !(x >= cut.x0 && x <= cut.x1)) return false;
    const rise = (Number(cut.slope) || 0) * (x - cut.x0);
    return y >= cut.top + rise && y <= cut.bottom + rise;
}

// Native raster shared by the wall, sill and resident occlusion scratch.
// Round outwards so either direction of the sloping eave fits the same box.
export function apertureRasterBounds(cut) {
    const width = cut.x1 - cut.x0;
    const rise = width * (cut.slope || 0);
    const top = Math.floor(cut.top + Math.min(0, rise));
    return { left: cut.x0, top, width, height: Math.ceil(cut.bottom + Math.max(0, rise)) - top };
}

const TOOL_LABEL_LIMIT = 12;
const NAME_LIMIT = 10;

function text(value, limit) {
    const trimmed = String(value ?? '').trim();
    if (!trimmed) return '';
    return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function capacityOf(value) {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/**
 * Build the C4 aperture record.
 *
 * `sessions` are already ordered by the caller's stable slot allocation, so a
 * session keeps its desk while it remains assigned. Each entry carries
 * `{ agentId, name, tool, status, observation, visiting }`; `observation` is
 * the C1 record from `ObservationCertainty.resolveObservation`.
 *
 * `source` reports where the presented occupants came from: `visit` when every
 * presented session is physically inside the building's visit tiles, `signal`
 * when the set includes sessions assigned to the building that have not
 * arrived. A slot never claims a physical position either way.
 */
export function buildApertureModel({ buildingType, capacity, sessions = [] } = {}) {
    const type = String(buildingType || '').trim();
    const seats = capacityOf(capacity);
    const seen = new Set();
    const presented = [];
    for (const session of Array.isArray(sessions) ? sessions : []) {
        const agentId = session?.agentId;
        if (typeof agentId !== 'string' || !agentId || seen.has(agentId)) continue;
        seen.add(agentId);
        presented.push(session);
    }
    const slots = presented.slice(0, seats).map((session) => ({
        agentId: session.agentId,
        name: text(session.name || session.agentId, NAME_LIMIT),
        tool: text(session.tool, TOOL_LABEL_LIMIT) || null,
        status: session.status || null,
        observation: session.observation || null,
    }));
    let workingCount = 0;
    let waitingCount = 0;
    for (const session of presented) {
        const isWorking = typeof session.working === 'boolean'
            ? session.working
            : session.status === 'working';
        const isWaiting = typeof session.waiting === 'boolean'
            ? session.waiting
            : session.status === 'waiting_on_user' || session.status === 'waiting';
        if (isWorking) workingCount++;
        if (isWaiting) waitingCount++;
    }
    return {
        buildingType: type,
        slots,
        overflow: Math.max(0, presented.length - slots.length),
        workingCount,
        waitingCount,
        source: presented.length && presented.every((session) => session.visiting === true)
            ? 'visit'
            : 'signal',
    };
}

/**
 * Stable room allocation (4.2). A working occupant keeps the same window for
 * as long as it keeps working here: leaving work frees exactly that room and
 * no other bulb moves. Waiting is not a failed bulb — waiting occupants are
 * never assigned a room, they are counted.
 *
 * `previous` is the prior `Map<agentId, roomIndex>`; the returned map is a new
 * one so the caller can diff it. Never returns more assignments than `rooms`;
 * everyone who does not fit is reported in `overflow` as an exact count.
 */
export function assignRoomSlots({ previous, workingIds = [], rooms = 0 } = {}) {
    const capacity = capacityOf(rooms);
    const working = [];
    const seen = new Set();
    for (const id of Array.isArray(workingIds) ? workingIds : []) {
        if (typeof id !== 'string' || !id || seen.has(id)) continue;
        seen.add(id);
        working.push(id);
    }
    const assignment = new Map();
    const taken = new Set();
    for (const id of working) {
        const held = previous instanceof Map ? previous.get(id) : undefined;
        if (Number.isInteger(held) && held >= 0 && held < capacity && !taken.has(held)) {
            assignment.set(id, held);
            taken.add(held);
        }
    }
    let next = 0;
    for (const id of working) {
        if (assignment.has(id)) continue;
        while (next < capacity && taken.has(next)) next++;
        if (next >= capacity) break;
        assignment.set(id, next);
        taken.add(next);
    }
    return { assignment, overflow: Math.max(0, working.length - assignment.size) };
}

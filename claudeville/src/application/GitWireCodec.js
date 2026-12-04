function gitEventWireReference(value) {
    let hash = 2166136261;
    const text = String(value || '');
    for (let index = 0; index < text.length; index++) {
        hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let encoded = '';
    let remaining = hash >>> 0;
    for (let index = 0; index < 6; index++) {
        encoded = alphabet[remaining % 64] + encoded;
        remaining = Math.floor(remaining / 64);
    }
    return encoded;
}

export function gitEventWireFrom(primary, fallback = null, dictionariesFrom = gitEventDictionariesFrom) {
    const eventsById = primary?.gitEventsById || fallback?.gitEventsById || null;
    const idsByReference = Object.create(null);
    const usedReferences = new Set();
    for (const id of Object.keys(eventsById || {}).sort()) {
        const baseReference = gitEventWireReference(id);
        let reference = baseReference;
        let suffix = 2;
        while (usedReferences.has(reference)) reference = `${baseReference}~${suffix++}`;
        usedReferences.add(reference);
        idsByReference[reference] = id;
    }
    const stringTables = primary?.gitEventStringTables || fallback?.gitEventStringTables || null;
    return {
        idsByReference,
        fields: primary?.gitEventFields || fallback?.gitEventFields || null,
        stringTables,
        dictionaries: dictionariesFrom(stringTables),
        eventsById,
    };
}

export function gitEventDictionariesFrom(stringTables) {
    if (!Array.isArray(stringTables) || stringTables.length === 0) return null;
    const dictionaries = new Map();
    for (const entry of stringTables) {
        if (Array.isArray(entry) && Number.isInteger(entry[0]) && Array.isArray(entry[1])) {
            dictionaries.set(entry[0], entry[1]);
        }
    }
    return dictionaries.size > 0 ? dictionaries : null;
}

export function rehydrateGitEvents(gitEvents, wire, dictionariesFrom = gitEventDictionariesFrom) {
    if (!Array.isArray(gitEvents)) return [];
    if (gitEvents.every(reference => reference && typeof reference === 'object' && !Array.isArray(reference))) {
        return gitEvents;
    }

    const resolved = [];
    for (const reference of gitEvents) {
        if (reference && typeof reference === 'object' && !Array.isArray(reference)) {
            resolved.push(cloneGitEventValue(reference));
            continue;
        }
        const event = gitEventFromReference(reference, wire, dictionariesFrom);
        if (event) resolved.push(event);
    }
    return resolved;
}

function gitEventFromReference(reference, wire, dictionariesFrom) {
    if (typeof reference !== 'string' || !reference) return null;
    const key = Object.prototype.hasOwnProperty.call(wire?.eventsById || {}, reference)
        ? reference
        : wire?.idsByReference?.[reference];
    if (
        typeof key !== 'string'
        || !wire?.eventsById
        || !Object.prototype.hasOwnProperty.call(wire.eventsById, key)
    ) return null;

    const row = wire.eventsById[key];
    if (!Array.isArray(row)) {
        return row && typeof row === 'object' ? cloneGitEventValue(row) : null;
    }
    if (!Array.isArray(row[0]) || !Array.isArray(wire.fields)) return null;

    let dictionaries = wire.dictionaries;
    if (dictionaries === undefined) {
        dictionaries = dictionariesFrom(wire.stringTables);
        if (wire && typeof wire === 'object' && !Object.isFrozen(wire)) {
            wire.dictionaries = dictionaries;
        }
    }
    const event = {};
    let valueIndex = 1;
    for (let fieldIndex = 0; fieldIndex < wire.fields.length; fieldIndex++) {
        const mask = Number(row[0][Math.floor(fieldIndex / 30)]) || 0;
        const present = Math.floor(mask / (2 ** (fieldIndex % 30))) % 2 === 1;
        if (!present) continue;
        if (valueIndex >= row.length) return null;
        let value = row[valueIndex++];
        const dictionary = dictionaries?.get(fieldIndex);
        if (dictionary) {
            if (!Number.isInteger(value) || value < 0 || value >= dictionary.length) return null;
            value = dictionary[value];
        }
        event[wire.fields[fieldIndex]] = cloneGitEventValue(value);
    }
    return event;
}

function cloneGitEventValue(value) {
    if (Array.isArray(value)) return value.map(item => cloneGitEventValue(item));
    if (!value || typeof value !== 'object') return value;
    const clone = {};
    for (const [key, child] of Object.entries(value)) {
        clone[key] = cloneGitEventValue(child);
    }
    return clone;
}

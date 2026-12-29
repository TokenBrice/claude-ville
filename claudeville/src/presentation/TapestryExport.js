import { chronicleDateKey } from '../application/ChronicleLog.js';
import { getModelVisualIdentity } from './shared/ModelVisualIdentity.js';

function tapestryCastIdentity(entry, agent = null) {
    const model = entry?.model || agent?.model || null;
    const effort = entry?.effort || agent?.effort || null;
    const provider = entry?.provider || agent?.provider || '';
    const id = entry?.id || (agent?.id != null ? String(agent.id).trim() : '');
    const visual = (model || provider)
        ? getModelVisualIdentity(model, effort, provider, id || null)
        : null;
    const trim = Array.isArray(visual?.trim) ? visual.trim[0] : visual?.trim;
    const accent = Array.isArray(visual?.accent) ? visual.accent[0] : visual?.accent;
    const trimColor = trim || accent || visual?.minimapColor || null;
    return {
        ...(id ? { id } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(agent?.agentColor ? { agentColor: agent.agentColor } : {}),
        ...(agent?.teamName ? { teamName: agent.teamName } : {}),
        ...(visual?.spriteId ? { spriteId: visual.spriteId } : {}),
        ...(visual?.paletteKey ? { paletteKey: visual.paletteKey } : {}),
        ...(trimColor ? { trimColor } : {}),
    };
}

/**
 * Resolve deterministic PaletteSwap-recolored 64x64 NB3 `portrait.png` busts
 * for every Tapestry cast entry (today and historical days alike).
 */
export async function resolveTapestryCastBusts(cast = [], options = {}) {
    if (!Array.isArray(cast) || cast.length === 0) {
        return Array.isArray(cast) ? cast : [];
    }
    const hasExplicitResolver = Object.hasOwn(options, 'resolveBust') && options.resolveBust !== undefined;
    const resolveBust = hasExplicitResolver
        ? options.resolveBust
        : (await import('./shared/AvatarCanvas.js')).resolvePortraitBustCanvas;
    if (typeof resolveBust !== 'function') {
        return cast;
    }
    return Promise.all(cast.slice(0, 12).map(async (entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        if (entry.bust) return entry;
        if (!entry.model && !entry.provider && !entry.spriteId) return entry;
        try {
            const bust = await resolveBust({
                model: entry.model || null,
                effort: entry.effort || null,
                provider: entry.provider || '',
                id: entry.id || null,
                agentColor: entry.agentColor || null,
                teamName: entry.teamName || null,
            });
            return bust ? { ...entry, bust } : entry;
        } catch {
            return entry;
        }
    }));
}

/**
 * Build the Tapestry cast list strictly from the selected Chronicle day's
 * recorded agents so today's live villagers never leak into a past day.
 */
export function buildTapestryCast({
    dateKey = null,
    todayKey = chronicleDateKey(),
    events = [],
    summary = null,
    agentSprites = null,
} = {}) {
    const isToday = !dateKey || dateKey === todayKey;
    const spriteList = isToday && agentSprites
        ? (typeof agentSprites.values === 'function' ? [...agentSprites.values()] : [...agentSprites])
        : [];
    const spriteById = new Map();
    const spriteByName = new Map();
    for (const sprite of spriteList) {
        const cell = sprite?._poseCell;
        if (!cell?.canvas) continue;
        const id = sprite?.agent?.id != null ? String(sprite.agent.id).trim() : '';
        const name = sprite?.agent?.name != null ? String(sprite.agent.name).trim() : '';
        const record = { cell, agent: sprite?.agent || null };
        if (id && !spriteById.has(id)) spriteById.set(id, record);
        if (name && !spriteByName.has(name)) spriteByName.set(name, record);
    }

    const recorded = [];
    const seenKeys = new Set();
    const seenNames = new Set();
    for (const ev of Array.isArray(events) ? events : []) {
        if (!ev || typeof ev !== 'object') continue;
        const id = ev.agentId != null ? String(ev.agentId).trim() : '';
        const name = ev.agentName != null ? String(ev.agentName).trim() : '';
        if (!id && !name) continue;
        const key = id ? `id:${id}` : `name:${name}`;
        if (seenKeys.has(key) || (!id && seenNames.has(name))) continue;
        seenKeys.add(key);
        if (name) seenNames.add(name);
        recorded.push({
            id,
            name,
            provider: ev.provider || '',
            model: ev.model || null,
            effort: ev.effort || null,
        });
    }
    if (Array.isArray(summary?.agents)) {
        for (const rawName of summary.agents) {
            const name = typeof rawName === 'string' ? rawName.trim() : '';
            if (!name || seenNames.has(name)) continue;
            seenNames.add(name);
            recorded.push({ id: '', name, provider: '', model: null, effort: null });
        }
    }

    if (recorded.length > 0) {
        return recorded.map((entry) => {
            const matched = (entry.id && spriteById.get(entry.id))
                || (entry.name ? spriteByName.get(entry.name) : null)
                || null;
            const identityMeta = tapestryCastIdentity(entry, matched?.agent || null);
            if (matched?.cell) {
                return { ...matched.cell, ...identityMeta };
            }
            return identityMeta;
        });
    }

    if (!isToday) return [];
    if (summary?.villagers === 0 || summary?.agentCount === 0) return [];
    return spriteList
        .filter(sprite => sprite?._poseCell?.canvas)
        .map(sprite => ({
            ...sprite._poseCell,
            ...tapestryCastIdentity(null, sprite?.agent || null),
        }));
}

export async function exportTapestry(inputData, {
    isDestroyed,
    getModeManager,
    getRenderer,
    resizeWorldCanvas,
    getLiveMiniatureResolver,
    getLoomMiniatureResolver,
}) {
    const isToday = !inputData?.dateKey || inputData.dateKey === chronicleDateKey();
    const data = {
        ...inputData,
        resolveMiniature: inputData?.resolveMiniature,
        ...(isToday ? { loomOptions: { ...(inputData?.loomOptions || {}), endTs: Date.now() } } : {}),
    };
    const [{ loadTapestryFrameAssets, renderChronicleTapestry, tapestryFileName }, { createLoomMiniatureResolver }] = await Promise.all([
        import('./shared/ChronicleTapestry.js'),
        import('./character-mode/ChronicleMiniatures.js'),
    ]);
    const modeManager = getModeManager?.();
    if (isDestroyed?.() || !modeManager) return;
    // The panel's live resolver can fill missing identity fields from a
    // present-day agent with the same ID. Past exports use recorded data.
    if (!data.resolveMiniature || (!isToday && data.resolveMiniature === getLiveMiniatureResolver?.())) {
        data.resolveMiniature = getLoomMiniatureResolver(createLoomMiniatureResolver, isToday);
    }
    const customDiorama = inputData?.dioramaImage || null;
    let diorama = null;
    let cast;
    let capturedRenderer = null;
    const isRendererActive = (renderer) => Boolean(
        renderer
        && !renderer._disposed
        && !renderer._destroyed
        && !isDestroyed?.()
        && getRenderer?.() === renderer,
    );
    const isExportObsolete = () => Boolean(
        isDestroyed?.()
        || (capturedRenderer && !isRendererActive(capturedRenderer)),
    );
    if (customDiorama || !isToday) {
        cast = buildTapestryCast({
            dateKey: data?.dateKey,
            events: data?.events,
            summary: data?.summary,
            ...(isToday ? { agentSprites: getRenderer?.()?.agentSprites } : {}),
        });
    } else {
        const initialRenderer = getRenderer?.();
        if (isDestroyed?.() || initialRenderer?._disposed || initialRenderer?._destroyed) return;
        const fromDashboard = modeManager.getCurrentMode() === 'dashboard';
        if (fromDashboard) modeManager.switchMode('character');
        try {
            const renderer = getRenderer?.();
            if (isDestroyed?.() || renderer?._disposed || renderer?._destroyed) return;
            if (initialRenderer && renderer !== initialRenderer) return;
            if (!renderer) throw new Error('The World could not draw the tapestry diorama');
            if (fromDashboard) {
                await renderer._worldResumePromise;
                if (!isRendererActive(renderer)) return;
                resizeWorldCanvas?.();
            }
            if (!isRendererActive(renderer)) return;
            const card = await renderer.strikePostcard({ save: false, crop: '16:9' });
            if (!isRendererActive(renderer)) return;
            if (!card?.ok) throw new Error('The World could not draw the tapestry diorama');
            // The postcard's caption is outside the cropped scene.
            diorama = document.createElement('canvas');
            diorama.width = card.canvas.width;
            diorama.height = Math.round(diorama.width * 9 / 16);
            diorama.getContext('2d').drawImage(card.canvas, 0, 0);
            cast = buildTapestryCast({
                dateKey: data?.dateKey,
                events: data?.events,
                summary: data?.summary,
                agentSprites: renderer.agentSprites,
            });
            capturedRenderer = renderer;
        } finally {
            if (fromDashboard && !isDestroyed?.() && getModeManager?.() === modeManager) {
                modeManager.switchMode('dashboard');
            }
        }
    }
    const [resolvedCast, frameAssets] = await Promise.all([
        resolveTapestryCastBusts(cast),
        loadTapestryFrameAssets(),
    ]);
    if (isExportObsolete()) return;
    const { canvas } = renderChronicleTapestry({
        ...data,
        diorama,
        ...(customDiorama ? { dioramaImage: customDiorama } : {}),
        cast: resolvedCast,
        frameAssets,
    });
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (isExportObsolete()) return;
    if (!blob) throw new Error('Tapestry PNG encoding failed');
    const url = URL.createObjectURL(blob);
    try {
        const link = document.createElement('a');
        link.download = tapestryFileName(data.dateKey);
        link.href = url;
        link.click();
    } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}

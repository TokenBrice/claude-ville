import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFamilyTethers } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';

function family(leader, children) {
    const agentSprites = new Map([['leader', leader]]);
    const ids = new Set();
    children.forEach((child, i) => {
        ids.add(i);
        agentSprites.set(i, child);
    });
    return { agentSprites, relationship: { parentToChildren: new Map([['leader', ids]]) }, motionScale: 0 };
}

function canvas() {
    return {
        canvas: { width: 1920, height: 1080 },
        getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
        save() {},
        restore() {},
        globalAlpha: 1,
        fillStyle: '',
        cordPixels: 0,
        fillRect() { if (this.globalAlpha < 1) this.cordPixels++; },
    };
}

for (const readMode of [false, true]) {
    test(`300 spread children render in under 5 ms in ${readMode ? 'READ' : 'default'} mode`, t => {
        const children = Array.from({ length: 300 }, (_, i) => ({
            x: 124 + (i % 20) * 88,
            y: 92 + Math.floor(i / 20) * 64,
            agent: { status: 'idle' },
        }));
        const scene = family({ x: 960, y: 540 }, children);
        scene.readMode = readMode;
        const ctx = canvas();
        // Time drawing on the render thread, excluding scheduling pauses on
        // shared CI hosts. Older Node 22 releases only expose process CPU time.
        for (let i = 0; i < 5; i++) drawFamilyTethers(ctx, scene);
        const cpu = [];
        const elapsed = [];
        const cpuUsage = process.threadCpuUsage ?? process.cpuUsage;
        for (let i = 0; i < 15; i++) {
            ctx.cordPixels = 0;
            const before = cpuUsage();
            const start = performance.now();
            drawFamilyTethers(ctx, scene);
            elapsed.push(performance.now() - start);
            const { user, system } = cpuUsage(before);
            cpu.push((user + system) / 1000);
            assert.ok(ctx.cordPixels > 1000, 'the spread fan is visible');
        }
        const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
        const renderMs = median(cpu);
        t.diagnostic(`median ${renderMs.toFixed(3)} ms CPU, ${median(elapsed).toFixed(3)} ms elapsed, ${ctx.cordPixels} cord pixels`);
        assert.ok(renderMs < 5, `median ${renderMs.toFixed(3)} ms exceeded the 5 ms budget`);
    });
}

function recordCords(scene, view = {}) {
    const pixels = [];
    let runs = 0;
    const ctx = {
        ...canvas(),
        ...view,
        set fillStyle(value) {
            if (this.globalAlpha < 1 && value === '#1c130d') runs++;
        },
        fillRect(x, y) { if (this.globalAlpha < 1) pixels.push([x, y]); },
    };
    drawFamilyTethers(ctx, scene);
    return { pixels, runs };
}

test('camera culling retains the pattern across the view and skips a diagonal missing its corner', () => {
    // Visible world x is [-60, 20], y is [-20, 20].
    const view = {
        canvas: { width: 160, height: 80 },
        getTransform: () => ({ a: 2, d: 2, e: 120, f: 40 }),
    };
    const scene = family({ x: -150, y: 0 }, [{ x: 180, y: 0 }, { x: 0, y: 150 }]);
    const full = recordCords(scene, { getTransform: undefined });
    const clipped = recordCords(scene, view);
    assert.equal(full.runs, 2);
    assert.equal(clipped.runs, 1);
    const visible = ([x, y]) => x >= -60 && x < 20 && y >= -20 && y < 20;
    assert.ok(clipped.pixels.length > 10);
    assert.deepEqual(clipped.pixels.filter(visible), full.pixels.filter(visible));
    assert.equal(recordCords(family({ x: -150, y: 0 }, [{ x: -90, y: 0 }]), view).pixels.length, 0);
});

test('uncorded siblings still mask the lit texels and keyline across grid cells', () => {
    const blocker = { x: -29, y: 80 };
    const scene = family({ x: -141, y: 0 }, [{ x: 120, y: 0 }, blocker]);
    scene.relationship.advisorPairs = [{ advisorId: 1 }];
    const view = { getTransform: undefined };
    const full = recordCords(scene, view);
    assert.equal(full.runs, 1);
    for (let dy = -5; dy <= 6; dy++) {
        blocker.y = dy;
        const inside = (x, y) => ((x - blocker.x) / 12) ** 2 + ((y - blocker.y - 1) / 5) ** 2 <= 1;
        const expected = full.pixels.filter(([x, y]) => !inside(x, 1) && !inside(x, y));
        assert.deepEqual(recordCords(scene, view).pixels, expected);
    }
});

test('READ groups dense background cords and reserves space for urgent and selected children', () => {
    const children = Array.from({ length: 100 }, () => ({ x: 600, y: 300, agent: { status: 'idle' } }));
    children.push({ x: 300, y: 60, selected: true }, { x: 60, y: 300, agent: { status: 'waiting_on_user' } });
    const scene = family({ x: 300, y: 300 }, children);
    scene.readMode = true;
    assert.equal(recordCords(scene).runs, 3);
    for (const child of children.slice(0, 100)) child.agent.status = 'working';
    const capped = recordCords(scene);
    assert.equal(capped.runs, 80);
    assert.ok(capped.pixels.some(([, y]) => y < 100), 'selected child');
    assert.ok(capped.pixels.some(([x]) => x < 100), 'waiting child');
});

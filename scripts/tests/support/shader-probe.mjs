import assert from 'node:assert/strict';
import { GpuWorldRendererWebGPU } from '../../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { FRAME_UNIFORM_LAYOUT } from '../../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';
import { GpuWorldRenderer, SCENE_FRAGMENT } from '../../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';

const stripComments = source => source.replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, '');
export function shaderTokens(source) {
    return stripComments(source).match(/\d+(?:\.\d+)?(?:e[-+]?\d+)?u?|[\w]+|(?:[&|=<>!+*\-]=|&&|\|\|)|[^\s]/gi) || [];
}

export function assertShaderUses(source, expression) {
    const tokens = value => shaderTokens(value).filter(token => ![';', '{', '}'].includes(token)).join(' ');
    assert.ok(` ${tokens(source)} `.includes(` ${tokens(expression)} `), expression);
}

// Scalar shader helpers have the same operators as JS. Compile their shipped
// bodies with the scalar shader builtins and explicitly supplied texture/clock inputs.
export function scalarShaderFunction(source, name, parameters, bindings = {}, translate = body => body) {
    const tokens = shaderTokens(source);
    const start = tokens.findIndex((token, i) => token === name && tokens[i + 1] === '(' && (
        ['fn', 'float', 'bool'].includes(tokens[i - 1])
    ));
    assert.ok(start >= 0, `missing shader function ${name}`);
    const open = tokens.indexOf('{', start);
    let depth = 1;
    let end = open + 1;
    while (depth && end < tokens.length) {
        if (tokens[end] === '{') depth++;
        if (tokens[end] === '}') depth--;
        end++;
    }
    assert.equal(depth, 0);
    const body = tokens.slice(open + 1, end - 1).join(' ')
        .replace(/\b(float|bool|var|vec2) (?=\w+ =)/g, 'let ')
        .replace(/\b(\d+)u\b/g, '$1')
        .replace(/, (?=\))/g, '');
    return compileScalar(translate(body), parameters, bindings);
}

export function scalarShaderExpression(source, target, parameters, bindings = {}, operator = '=', after = '') {
    const tokens = shaderTokens(source);
    const index = tokens.findIndex((token, i) => token === target && tokens[i + 1] === operator
        && (!after || tokens[i + 2] === after));
    assert.ok(index >= 0, `missing shader assignment ${target} ${operator}`);
    const end = tokens.indexOf(';', index);
    assert.ok(end > index);
    return compileScalar(`return ${tokens.slice(index + 2, end).join(' ')};`.replace(/\b(\d+)u\b/g, '$1'), parameters, bindings);
}

function compileScalar(body, parameters, bindings) {
    const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
    const mix = (a, b, t) => a + (b - a) * t;
    const mod = (a, b) => a - b * Math.floor(a / b);
    const symbols = {
        clamp, mix, mod, glslMod: mod,
        smoothstep(lo, hi, value) { const t = clamp((value - lo) / (hi - lo), 0, 1); return t * t * (3 - 2 * t); },
        select: (a, b, condition) => condition ? b : a,
        max: Math.max, min: Math.min, floor: Math.floor, abs: Math.abs, pow: Math.pow,
        ...bindings,
    };
    return new Function(...Object.keys(symbols), ...parameters, body).bind(null, ...Object.values(symbols));
}

// The uniforms a linker keeps: declared, and named by code reachable from
// main(). Everything else has a null location, as in a real context.
function activeUniforms(...sources) {
    const active = new Set();
    for (const source of sources) {
        const tokens = shaderTokens(source);
        const declared = new Set();
        const functions = new Map();
        const roots = [];
        for (let i = 0; i < tokens.length; i++) {
            if (tokens[i] === 'uniform') {
                for (; tokens[i] !== ';'; i++) declared.add(tokens[i]);
            } else if (tokens[i] === '{') {
                // A body follows its parameter list; walk back to the name.
                let open = i - 1;
                for (let depth = 0; tokens[open] !== undefined; open--) {
                    if (tokens[open] === ')') depth++;
                    if (tokens[open] === '(' && --depth === 0) break;
                }
                const name = tokens[i - 1] === ')' ? tokens[open - 1] : null;
                const start = i;
                for (let depth = 0; i < tokens.length; i++) {
                    if (tokens[i] === '{') depth++;
                    if (tokens[i] === '}' && --depth === 0) break;
                }
                const body = tokens.slice(start, i);
                if (name) functions.set(name, [...(functions.get(name) || []), ...body]);
                else roots.push(...body);
            } else roots.push(tokens[i]);
        }
        const seen = new Set();
        const visit = body => {
            for (const token of body) {
                if (declared.has(token)) active.add(token);
                if (functions.has(token) && !seen.has(token)) {
                    seen.add(token);
                    visit(functions.get(token));
                }
            }
        };
        // Macros and constants stay reachable; a function's own signature does not call it.
        visit(roots.filter(token => !functions.has(token)));
        seen.add('main');
        visit(functions.get('main') || []);
    }
    return active;
}

// `specialize: false` fails the specialized links, so the renderer keeps the
// one generic scene program (terrainProgram null), as `sceneOptions` does.
export function captureWebGlPrograms({ specialize = true } = {}) {
    let activeProgram;
    const draws = [];
    const gl = new Proxy({
        TEXTURE0: 33984, FRAGMENT_SHADER: 35632, VERTEX_SHADER: 35633,
        FRAMEBUFFER_COMPLETE: 36053,
        getExtension: () => null,
        getShaderParameter: () => true,
        getProgramParameter: program => specialize
            || !program.shaders.some(shader => /const bool u_terrainBatch\b/.test(shader.source)),
        getProgramInfoLog: () => 'specialized link refused',
        isProgram: () => true,
        checkFramebufferStatus: () => 36053,
        isContextLost: () => false,
        createShader: type => ({ type }),
        shaderSource(shader, source) { shader.source = source; },
        createProgram: () => ({ shaders: [], uniforms: new Map() }),
        attachShader(program, shader) { program.shaders.push(shader); },
        getUniformLocation(program, name) {
            program.active ||= activeUniforms(...program.shaders.map(shader => shader.source));
            return program.active.has(name.replace(/\[0\]$/, '')) ? { program, name } : null;
        },
        drawArraysInstanced() { draws.push(activeProgram); },
        useProgram(program) { activeProgram = program; },
    }, {
        get(target, property) {
            if (property in target) return target[property];
            if (property.startsWith('create')) return () => ({});
            if (property.startsWith('uniform')) return (location, ...values) => {
                // GL ignores a null location; undefined is a name never looked up.
                assert.notEqual(location, undefined, `missing uniform location for ${property}`);
                if (location === null) return;
                if (activeProgram) assert.equal(location.program, activeProgram);
                location.program.uniforms.set(location.name, values);
            };
            if (property === property.toUpperCase()) return 0;
            return () => null;
        },
    });
    const renderer = new GpuWorldRenderer({ width: 32, height: 16, style: {}, getContext: () => gl });
    assert.ok(renderer.contextHealthy);
    const fragment = program => program.shaders.find(shader => shader.type === gl.FRAGMENT_SHADER).source;
    return {
        renderer, gl, draws,
        // Cross-kind probes inspect the generic capture/reference source.
        scene: SCENE_FRAGMENT,
        sprite: fragment(renderer.sceneProgram),
        terrain: renderer.terrainProgram ? fragment(renderer.terrainProgram) : null,
        composite: fragment(renderer.compositeProgram),
    };
}

// These water helpers use vec2 only for lattice coordinates. Supply their
// component-wise operations while executing the original scalar gates.
export function waterLatticeProbe(source, name, parameters, bindings = {}) {
    const vec2 = (x, y) => ({ x, y });
    return scalarShaderFunction(source, name, parameters, {
        vec2, vec2f: vec2,
        cellAt: (p, w, h) => vec2(Math.floor(p.x / w), Math.floor(p.y / h)),
        hashOffset: (cell, x, y) => bindings.waterHash12(vec2(cell.x + x, cell.y + y)),
        ...bindings,
    }, body => body
        .replace(/floor \( (?:floor \( p \)|p) \/ vec2f? \( ([^,]+), ([^)]+)\) \)/g, 'cellAt(p, $1, $2)')
        .replace(/waterHash12 \( cell \+ vec2f? \( ([^,]+), ([^)]+)\) \)/g, 'hashOffset(cell, $1, $2)'));
}

export function captureWebGpuFrame() {
    const renderer = new GpuWorldRendererWebGPU({ width: 32, height: 16 }, { enabled: false });
    renderer.uploadTypedTexture = () => null;
    renderer._uploadLightRecords = () => {};
    renderer._bindFrameGroup = () => {};
    return {
        stage(feed, camera, level) {
            renderer.qualityLadder.setOverride(level);
            renderer.prepareFrame(feed);
            renderer._resolveFrame(feed, camera, level);
        },
        readUniform(name, length = 1) {
            const { offset } = FRAME_UNIFORM_LAYOUT.fields.find(field => field.name === name);
            return renderer._frameViews.f32.slice(offset / 4, offset / 4 + length);
        },
        get seaOn() { return renderer._frameState.seaOn; },
    };
}

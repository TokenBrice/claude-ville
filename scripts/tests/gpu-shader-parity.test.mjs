import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { QUAD_VERTEX, SCENE_FRAGMENT, quadVertexSource, captureFragmentSource } from '../../claudeville/src/presentation/character-mode/gpu/glsl/scene.js';
import { PARTICLE_VERTEX, PARTICLE_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/particle.js';
import { RAIN_VERTEX, RAIN_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/rain.js';
import { BLOOM_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/bloom.js';
import {
    FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT, MARK_FRAGMENT, COMPOSITE_P3_FRAGMENT, MARK_P3_FRAGMENT, DEBUG_LOAD_FRAGMENT,
} from '../../claudeville/src/presentation/character-mode/gpu/glsl/composite.js';

import {
    assembleScene, assembleParticle, assembleComposite, assembleMarkRoles, BLOOM_WGSL, DEBUG_LOAD_WGSL,
} from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { SURFACE_DEPTH_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { assembleRain } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/rain.js';

// Final shader bytes submitted by the resident WebGL2 renderer at 4ff82008.
const expected = {
    QUAD_VERTEX: 'dac30da9fea78a123ea61669d4583e1841c80ffeb53efaf9f53d0f27e23153ca',
    SCENE_FRAGMENT: 'db9003cd1e56f8b1075822d5cacc5e27160ebaf51cedfe2671f5771401bfc097',
    PARTICLE_VERTEX: '701edc474132c792d5f2190ccdd9695e4b5810a653a477c7cc06a03351a63daa',
    PARTICLE_FRAGMENT: '25956f1d828d364e4e53aab7c3467c7c5969d41beb40de9a16185e6a04d450d0',
    RAIN_VERTEX: '6214216c4fea131a6883d3af905694fb66a3273a88a108ec6578ff460ebfcb3a',
    RAIN_FRAGMENT: 'c894ea0e884b51f7e64d10d1e62dc2edbfdd35427f0578cb53c282e8bf430f15',
    FULLSCREEN_VERTEX: '834b0d1a64475b4a84008d29e1c1ab7f10506bd5134d08b54794b4a2e96d187a',
    BLOOM_FRAGMENT: 'd432afd51d64dfd114c39aa949c4bbfa24d12adce188580198767ff4fcada813',
    COMPOSITE_FRAGMENT: '856913569e72edfbcca36cabd4bf3a9345b755658d9e4de6aaeea311819e87f5',
    MARK_FRAGMENT: '35a1b6cc5a662de92e39a13af933880ddd234322b7a5cbb7df58a1fb66b72cbb',
    COMPOSITE_P3_FRAGMENT: 'a6abfb5bdcbd784db3ea0e745a783174e8bedc43f4a0f3d9caa1ab73659d991b',
    MARK_P3_FRAGMENT: '1e484ae331d7cc867ab85262927c438fe831edd0b3cb9e235e357368d24240e1',
    DEBUG_LOAD_FRAGMENT: 'edf77c58ca666635a32231f7fe0701e1c0bf2bd3514ab7e9cc4368f2d15cf574',
    captureVertex: 'be7e3c0b0cd71b20f297199dfb418333746f7b424548504a9aa27955f81942e0',
    captureFragment: 'cc5dfbdbcf1310a01e8b032781f4525011b1749688a9761f0d1f3b91e7376450',
};

test('assembled WebGL2 shaders retain the original sources including P3 and attribution', () => {
    const shaders = {
        QUAD_VERTEX, SCENE_FRAGMENT, PARTICLE_VERTEX, PARTICLE_FRAGMENT, RAIN_VERTEX, RAIN_FRAGMENT,
        FULLSCREEN_VERTEX, BLOOM_FRAGMENT, COMPOSITE_FRAGMENT, MARK_FRAGMENT, COMPOSITE_P3_FRAGMENT,
        MARK_P3_FRAGMENT, DEBUG_LOAD_FRAGMENT,
        captureVertex: quadVertexSource(true),
        captureFragment: captureFragmentSource(),
    };
    for (const [name, digest] of Object.entries(expected)) {
        assert.equal(createHash('sha256').update(shaders[name]).digest('hex'), digest, name);
    }
});

test('assembled WGSL retains the original base and Frontier sources', () => {
    const shaders = {
        scene: assembleScene(),
        markRoles: assembleMarkRoles(),
        composite: assembleComposite(),
        roles: assembleComposite({ roles: true }),
        particle: assembleParticle(),
        rain: assembleRain(),
        bloom: BLOOM_WGSL,
        debug: DEBUG_LOAD_WGSL,
        'surface-v1.wgsl': assembleScene({ cleanBed: true }) + SURFACE_DEPTH_WGSL,
        'surface-particles.wgsl': assembleParticle({ surfaceDepth: true }),
        'terrace-rain': assembleRain({ terrace: true }),
    };
    const expectedWgsl = {
        scene: '2e4465c334dd4723d6e5c69f6c4cf17ba7b24a55e30a07a93ded11c1146022b2',
        markRoles: 'ed921bd55895bb2a5347ae94369406e3be296ca358263a44796719ce677eb2d5',
        composite: '6312dcede1d3236229e7e50b1f59739718fb9f5cc3729bbb03bc77ffe390efae',
        roles: 'b599d8a31fdfdf1ea572a3dc2e07358180b1201994d0796e1ea03a76956592aa',
        particle: 'df94ec138cd99ac066c2ba1c5fa920e51362e906c73850c98376251ab41c658e',
        rain: 'afa6d39c387db127352be86325b9e71067a62f47781b54bd77483a57aae8d048',
        bloom: '97caacab468f849586cd6876a325a5874f47302c3f788432811d3a942828762a',
        debug: 'a57ce326817ffe35a308e10548e3bc8093101baf981117d46b17d0329cf6133d',
        'surface-v1.wgsl': 'f606fa7fb017941b6ada9fefd709f7518f0b8b2d59e0ca282cc8ba2618686741',
        'surface-particles.wgsl': '31282c1e07c3c53f2b021b2c83676cc0c7eaed4ee030b1dcd852e23e32314bab',
        'terrace-rain': '7fb0fa6a51cd33a899c1165db70f1992c2fcd1cae4eb645cacf460c4a9cc7f59',
    };
    for (const [name, digest] of Object.entries(expectedWgsl)) {
        assert.equal(createHash('sha256').update(shaders[name]).digest('hex'), digest, name);
    }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { QUAD_VERTEX, SCENE_FRAGMENT, quadVertexSource, captureFragmentSource, sceneFragmentSource } from '../../claudeville/src/presentation/character-mode/gpu/glsl/scene.js';
import { PARTICLE_VERTEX, PARTICLE_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/particle.js';
import { RAIN_VERTEX, RAIN_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/rain.js';
import { BLOOM_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/glsl/bloom.js';
import {
    FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT, MARK_FRAGMENT, COMPOSITE_P3_FRAGMENT, MARK_P3_FRAGMENT, DEBUG_LOAD_FRAGMENT,
} from '../../claudeville/src/presentation/character-mode/gpu/glsl/composite.js';

import {
    assembleScene, assembleParticle, assembleComposite, assembleMarkRoles, BLOOM_WGSL, DEBUG_LOAD_WGSL,
} from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { SURFACE_DEPTH_WGSL, surfaceDepthWgsl } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { assembleRain } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/rain.js';

// Final shader bytes for the resident renderer, including native and scaled FX.
const expected = {
    QUAD_VERTEX: 'dac30da9fea78a123ea61669d4583e1841c80ffeb53efaf9f53d0f27e23153ca',
    SCENE_FRAGMENT: '44bcdce24afefee46028366e8d8f82dfd8ce2d099e279153c34dffe4e84d4e94',
    PARTICLE_VERTEX: '701edc474132c792d5f2190ccdd9695e4b5810a653a477c7cc06a03351a63daa',
    PARTICLE_FRAGMENT: 'a947ee9ad26bb8211137f90a8801d127e579d4e28102e9ee8be2cf374bdfaaff',
    RAIN_VERTEX: '6214216c4fea131a6883d3af905694fb66a3273a88a108ec6578ff460ebfcb3a',
    RAIN_FRAGMENT: 'c894ea0e884b51f7e64d10d1e62dc2edbfdd35427f0578cb53c282e8bf430f15',
    FULLSCREEN_VERTEX: '834b0d1a64475b4a84008d29e1c1ab7f10506bd5134d08b54794b4a2e96d187a',
    BLOOM_FRAGMENT: 'd432afd51d64dfd114c39aa949c4bbfa24d12adce188580198767ff4fcada813',
    COMPOSITE_FRAGMENT: '8cef036e420cc28ce13ffe49f0e3979efcb12a65ab6ce4ade7dca15f3ad35cff',
    MARK_FRAGMENT: '35a1b6cc5a662de92e39a13af933880ddd234322b7a5cbb7df58a1fb66b72cbb',
    COMPOSITE_P3_FRAGMENT: 'f35c7258c661f68d49ca891bdb1782cd129940e6d625268aa6c3617b4e6cbf37',
    MARK_P3_FRAGMENT: '1e484ae331d7cc867ab85262927c438fe831edd0b3cb9e235e357368d24240e1',
    DEBUG_LOAD_FRAGMENT: 'edf77c58ca666635a32231f7fe0701e1c0bf2bd3514ab7e9cc4368f2d15cf574',
    spriteFragment: '8fbe83fc1537607756be6d29fa9fc4d8a0bf1d631c5ad4af9455f5fd11c2d344',
    terrainFragment: '82312eb6506e3ed771ff8a9744d682b404849f7f8b8295b8cabcc4fcf02b91ee',
    captureVertex: 'be7e3c0b0cd71b20f297199dfb418333746f7b424548504a9aa27955f81942e0',
    captureFragment: '41d658e08b25ad31426f5a6467a5c2b17c114b637646eece42407c8ff81d0c69',
};

test('assembled WebGL2 shaders match the reviewed sources including P3 and attribution', () => {
    const shaders = {
        QUAD_VERTEX, SCENE_FRAGMENT, PARTICLE_VERTEX, PARTICLE_FRAGMENT, RAIN_VERTEX, RAIN_FRAGMENT,
        FULLSCREEN_VERTEX, BLOOM_FRAGMENT, COMPOSITE_FRAGMENT, MARK_FRAGMENT, COMPOSITE_P3_FRAGMENT,
        MARK_P3_FRAGMENT, DEBUG_LOAD_FRAGMENT,
        captureVertex: quadVertexSource(true),
        captureFragment: captureFragmentSource(),
        spriteFragment: sceneFragmentSource('sprite'),
        terrainFragment: sceneFragmentSource('terrain'),
    };
    for (const [name, digest] of Object.entries(expected)) {
        assert.equal(createHash('sha256').update(shaders[name]).digest('hex'), digest, name);
    }
});

test('assembled WGSL matches the reviewed base and Frontier sources', () => {
    const shaders = {
        scene: assembleScene(),
        sprite: assembleScene({ kind: 'sprite' }),
        terrain: assembleScene({ kind: 'terrain' }),
        cleanBedSprite: assembleScene({ kind: 'sprite', cleanBed: true }),
        surfaceSprite: assembleScene({ kind: 'sprite', cleanBed: true }) + surfaceDepthWgsl('sprite'),
        surfaceTerrain: assembleScene({ kind: 'terrain' }) + surfaceDepthWgsl('terrain'),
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
        scene: 'f96a7ffa2bbd6b273c61af4dada392da1e3c62ead8d592c980b42f09fed786f6',
        sprite: 'd3cc8fc0df8993787da7ff7c0f9f16684143522f39fcbba58d96c7e2eeb01dcc',
        terrain: 'b858479f77b593f287c5fffc82fc099f6ed3e9de89565fcc695126b4344f105d',
        cleanBedSprite: '5b308564e71649538c498eccd9c8b40680c16c07096a2065985077b61f6bc6fe',
        surfaceSprite: '9201287b14825535096d51a6cc3af0c652e99d097b23d928c9c70c51dee8a145',
        surfaceTerrain: 'f6f263cba27d06ca7dc3be1b8925ab939092cb53958b6e38b00370495c708285',
        markRoles: '9b7240555729bb539d354965cf8f2a735af41299a3790361c51c39c9ea69cf3e',
        composite: 'd9cee16955ff9464ac7d9c6eb4476581287a5cd49b3e3ebb44322f57e91d6409',
        roles: 'e8376d92f2e52061490eaca6e160bcb1101db259e28f603e994b124e0ba9b86c',
        particle: '6aabf53fabdfcbae71b83f248c2a525ae87764ce4ed40ef996152c44ea7f218a',
        rain: '55372cf22cdddb3fbfa25f2e2b0987d5ac3ddd4d679e20ebe3f6544c27bd8d68',
        bloom: '97caacab468f849586cd6876a325a5874f47302c3f788432811d3a942828762a',
        debug: 'a57ce326817ffe35a308e10548e3bc8093101baf981117d46b17d0329cf6133d',
        'surface-v1.wgsl': '3b428ff49bb200dab8ebd4f9505efde34b540ef59c42bd7a3f917f6c8dd0be9d',
        'surface-particles.wgsl': '0eb7b24474c3fbc8618ba7e2fb465c97eb52966fcf1f7a8177b985afc9297712',
        'terrace-rain': 'de80ff795237cdd0057851a61ec69ea528ce22dfb4f5e7986b43095e429d69c2',
    };
    for (const [name, digest] of Object.entries(expectedWgsl)) {
        assert.equal(createHash('sha256').update(shaders[name]).digest('hex'), digest, name);
    }
});

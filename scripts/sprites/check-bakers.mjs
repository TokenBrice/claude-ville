import { availableParallelism } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// These checks use inputs shipped in the repository and never write assets.
const bakers = [
    'atlas-bake.mjs',
    'author-roster-channels.mjs',
    'bake-app-icons.mjs',
    'bake-carved-motifs.mjs',
    'bake-depth-channels.mjs',
    'bake-forge-openfront.mjs',
    'bake-harbor-underside.mjs',
    'bake-inspection-glass.mjs',
    'bake-lagoon-spillway.mjs',
    'bake-plaza-props.mjs',
    'bake-portal-slumber.mjs',
    'bake-quota-terrace.mjs',
    'bake-rest-seats.mjs',
    'bake-room-masks.mjs',
    'bake-surface-channel.mjs',
    'bake-terrace-kit.mjs',
    'bake-thresholds.mjs',
    'bake-village-gate.mjs',
    'bake-windmill-sails.mjs',
    'emissive-sidecars.mjs',
    'harmonize-roofs.mjs',
    'outline-landmarks.mjs',
    'paint-facade-materials.mjs',
    'paint-roof-courses.mjs',
    'polish-mine-portal.mjs',
];

const failures = [];
const queue = bakers.values();
async function worker() {
    for (const baker of queue) {
        console.log(`\nChecking ${baker}`);
        const script = fileURLToPath(new URL(baker, import.meta.url));
        await new Promise(resolve => {
            const child = spawn(process.execPath, [script, '--check'], { stdio: 'inherit' });
            let error;
            child.once('error', err => { error = err; });
            child.once('close', (status, signal) => {
                if (status !== 0) failures.push(`${baker}: ${error?.message || signal || `exit ${status}`}`);
                resolve();
            });
        });
    }
}
await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));

console.log(`\n${bakers.length - failures.length}/${bakers.length} sprite baker checks passed`);
if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
}

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// These checks use inputs shipped in the repository and never write assets.
const bakers = [
    'author-roster-channels.mjs',
    'bake-carved-motifs.mjs',
    'bake-cutaway-archive.mjs',
    'bake-cutaway-command.mjs',
    'bake-cutaway-harbor.mjs',
    'bake-cutaway-mine.mjs',
    'bake-cutaway-watchtower.mjs',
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
    'emissive-sidecars.mjs',
    'harmonize-roofs.mjs',
    'outline-landmarks.mjs',
    'paint-facade-materials.mjs',
    'paint-roof-courses.mjs',
    'polish-mine-portal.mjs',
];

const failures = [];
for (const baker of bakers) {
    console.log(`\nChecking ${baker}`);
    const script = fileURLToPath(new URL(baker, import.meta.url));
    const { status, signal, error } = spawnSync(
        process.execPath, [script, '--check'],
        { stdio: 'inherit' },
    );
    if (status !== 0) failures.push(`${baker}: ${error?.message || signal || `exit ${status}`}`);
}

console.log(`\n${bakers.length - failures.length}/${bakers.length} sprite baker checks passed`);
if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
}

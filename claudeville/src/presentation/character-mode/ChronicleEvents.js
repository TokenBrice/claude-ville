// Git commit event helpers used by Chronicle subsystems.
// Extracted from the former ChronicleManifests module so the visual
// "manifest" rendering could be removed without losing event collection.

export { collectCommitEvents } from '../shared/GitEventIdentity.js';

export {
    createVerifiedOutcome,
    verifiedOutcomeFromGitEvent,
    VERIFIED_OUTCOME_EVENT,
    VERIFIED_OUTCOME_KINDS,
} from '../../domain/services/VerifiedOutcome.js';

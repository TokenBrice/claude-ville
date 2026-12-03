/**
 * Localization module
 * Default language: English
 */

const STRINGS = {
    working: 'WORKING',
    idle: 'IDLE',
    waiting: 'WAITING',
    world: 'WORLD',
    dashboard: 'DASHBOARD',

    agents: 'AGENTS',
    unknownProject: 'Unknown Project',

    noActiveAgents: 'NO ACTIVE AGENTS',
    noActiveAgentsSub: 'Start a coding CLI session to see agents here',
    toolHistory: 'TOOL HISTORY',
    noToolUsage: 'No tool usage yet',
    toolRunningScript: 'Running a script',
    nAgents: (n) => `${n} agents`,

    team: 'TEAM',

    statusWaiting: 'WAITING',

    agentJoined: (name) => `${name} joined the village`,
    agentLeft: (name) => `${name} left the village`,
    serverConnected: 'Server connected',
    serverDisconnected: 'Server disconnected, retrying...',
};

export const i18n = {
    lang: 'en',
    t(key) {
        return STRINGS[key] ?? key;
    },
};

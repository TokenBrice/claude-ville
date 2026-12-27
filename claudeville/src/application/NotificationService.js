import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { isActionableStatus } from '../domain/services/SignalLedger.js';
import { i18n } from '../config/i18n.js';

export class NotificationService {
    constructor(toast) {
        this.toast = toast;
        this.wsEverConnected = false;
        this.wsConnected = false;
        // Agents present in the first snapshot are the village as it already
        // was, not arrivals: joins stay silent until that snapshot has been
        // applied (village:state carries its lastSnapshotAt).
        this.snapshotApplied = false;

        this._onVillageState = (state) => {
            if (state?.link?.lastSnapshotAt) this.snapshotApplied = true;
        };

        // Keep only the two names a small batch can show. Larger batches
        // need just the counts, even during a full roster replacement.
        let joined = 0;
        let left = 0;
        const names = [];
        const announce = (key, name) => {
            const msg = i18n.t(key);
            this.toast.show(typeof msg === 'function' ? msg(name) : msg, 'info');
        };
        const rosterChange = (key, agent) => {
            if (!eventBus.isBatching || isActionableStatus(agent.status)) {
                announce(key, agent.name);
                return;
            }
            if (key === 'agentJoined') joined++;
            else left++;
            if (names.length < 2) names.push({ key, name: agent.name });
        };
        this._offBatchEnd = eventBus.onBatchEnd(() => {
            if (!joined && !left) return;
            if (joined + left <= 2) {
                for (const { key, name } of names) announce(key, name);
            } else if (joined && left) {
                const arrivals = joined === 1 ? '1 agent' : i18n.t('nAgents')(joined);
                this.toast.show(`${arrivals} joined, ${left} left the village`, 'info');
            } else {
                announce(joined ? 'agentJoined' : 'agentLeft', i18n.t('nAgents')(joined || left));
            }
            joined = left = names.length = 0;
        });

        this._onAgentAdded = (agent) => {
            if (this.snapshotApplied) rosterChange('agentJoined', agent);
        };
        this._onAgentRemoved = (agent) => rosterChange('agentLeft', agent);

        this._onWsConnected = () => {
            if (this.wsConnected) return;
            this.wsConnected = true;
            // Suppress the toast on the first connection of the page load; only
            // announce genuine reconnections.
            if (this.wsEverConnected) {
                this.toast.show(i18n.t('serverConnected'), 'success');
            }
            this.wsEverConnected = true;
        };

        this._onWsDisconnected = () => {
            if (!this.wsConnected) return;
            this.wsConnected = false;
            this.toast.show(i18n.t('serverDisconnected'), 'error');
        };

        eventBus.on(EVENTS.VILLAGE_STATE, this._onVillageState);
        eventBus.on(EVENTS.AGENT_ADDED, this._onAgentAdded);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        eventBus.on(EVENTS.WS_CONNECTED, this._onWsConnected);
        eventBus.on(EVENTS.WS_DISCONNECTED, this._onWsDisconnected);
    }

    destroy() {
        this._offBatchEnd();
        eventBus.off(EVENTS.VILLAGE_STATE, this._onVillageState);
        eventBus.off(EVENTS.AGENT_ADDED, this._onAgentAdded);
        eventBus.off(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        eventBus.off(EVENTS.WS_CONNECTED, this._onWsConnected);
        eventBus.off(EVENTS.WS_DISCONNECTED, this._onWsDisconnected);
    }
}

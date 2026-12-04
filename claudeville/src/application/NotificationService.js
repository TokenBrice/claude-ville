import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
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

        this._onAgentAdded = (agent) => {
            if (!this.snapshotApplied) return;
            const msg = i18n.t('agentJoined');
            this.toast.show(typeof msg === 'function' ? msg(agent.name) : msg, 'info');
        };

        // A session ending is routine news, not a warning.
        this._onAgentRemoved = (agent) => {
            const msg = i18n.t('agentLeft');
            this.toast.show(typeof msg === 'function' ? msg(agent.name) : msg, 'info');
        };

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
        eventBus.off(EVENTS.VILLAGE_STATE, this._onVillageState);
        eventBus.off(EVENTS.AGENT_ADDED, this._onAgentAdded);
        eventBus.off(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        eventBus.off(EVENTS.WS_CONNECTED, this._onWsConnected);
        eventBus.off(EVENTS.WS_DISCONNECTED, this._onWsDisconnected);
    }
}

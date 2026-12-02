const { test } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const IDENTITIES = { agent: 'agent', session: 'session' };
const EVENTS_DEFINITION = {
    listen: {},
    emit: {
        NEW_AGENT: 'NEW_AGENT',
        AGENTS_CONNECTED: 'AGENTS_CONNECTED',
        NO_SESSIONS: 'SESSION_DISCONNECTED',
        SESSION_RECONNECTED: 'SESSION_RECONNECTED',
        SESSION_ALREADY_CONNECTED: 'SESSION_ALREADY_CONNECTED',
    },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === './assist') return {
        IDENTITIES, EVENTS_DEFINITION,
        processPeerInfo() {}, extractSessionInfo() {}, errorHandler() {},
        agentCanCall: () => true, agentMaySend: () => true,
    };
    if (request === './cache') return { addSession: async () => {}, updateSession: async () => {}, renewSession: async () => {}, removeSession: async () => {} };
    if (request === './stats') return { startAssist() {}, endAssist() {}, handleEvent() {} };
    if (request === './logger') return { logger: { debug() {}, info() {}, warn() {}, error() {} } };
    if (request === '@fastify/deepmerge') return () => (a, b) => ({ ...a, ...b });
    return originalLoad.call(this, request, parent, isMain);
};
const socketModule = require('./socket');
Module._load = originalLoad;

const settle = async () => {
    for (let i = 0; i < 50; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const rooms = new Map();
const sockets = new Map();
let pauseNextFetch = null;

function deliver(target, eventName, data, except) {
    const targets = rooms.has(target) ? [...rooms.get(target)] : [sockets.get(target)].filter(Boolean);
    for (const s of targets) {
        if (s !== except) s.received.push(eventName);
    }
}

const io = {
    in: (roomID) => ({
        fetchSockets: async () => {
            const snapshot = [...(rooms.get(roomID) || [])];
            if (pauseNextFetch) {
                const pause = pauseNextFetch;
                pauseNextFetch = null;
                await pause;
            }
            return snapshot;
        },
    }),
    to: (target) => ({ emit: (eventName, ...data) => deliver(target, eventName, data, null) }),
};

function makeSocket(id, identity) {
    const socket = {
        id,
        received: [],
        handshake: { query: { identity, peerId: 'p', roomId: 'R', tabId: 't1', sessionInfo: {}, sessId: 'S' } },
        join: async (roomID) => {
            if (!rooms.has(roomID)) rooms.set(roomID, new Set());
            rooms.get(roomID).add(socket);
        },
        to: (target) => ({ emit: (eventName, ...data) => deliver(target, eventName, data, socket) }),
        conn: { on() {} },
        on() {},
        onAny() {},
        disconnect() {},
    };
    sockets.set(id, socket);
    return socket;
}

test('agent connecting while the tab connects is seen by the tab', async () => {
    socketModule.setSocketIOServer(io);
    const tab = makeSocket('tab1', IDENTITIES.session);
    const agent = makeSocket('agent1', IDENTITIES.agent);

    let release;
    pauseNextFetch = new Promise((resolve) => { release = resolve; });
    const tabDone = socketModule.onConnect(tab);
    await settle();

    await socketModule.onConnect(agent);
    release();
    await tabDone;

    const tabKnowsAgent = tab.received.includes('NEW_AGENT') || tab.received.includes('AGENTS_CONNECTED');
    assert.strictEqual(tabKnowsAgent, true);
    const agentKnowsTab = agent.received.includes('SESSION_RECONNECTED') || !agent.received.includes('SESSION_DISCONNECTED');
    assert.strictEqual(agentKnowsTab, true);
});

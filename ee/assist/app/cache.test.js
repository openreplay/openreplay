const { test, mock } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const store = new Map();
let failSetPipeline = null;

class FakeRedis {
    on() {}
    pipeline() {
        const cmds = [];
        const p = {
            set: (...args) => { cmds.push(['set', ...args]); return p; },
            expire: (...args) => { cmds.push(['expire', ...args]); return p; },
            del: (...args) => { cmds.push(['del', ...args]); return p; },
            exec: async () => {
                if (failSetPipeline && cmds.some((c) => c[0] === 'set')) {
                    if (failSetPipeline === 'throw') {
                        throw new Error('connection lost');
                    }
                    return cmds.map(() => [new Error('ERR command failed'), null]);
                }
                return cmds.map(([op, key, value]) => {
                    if (op === 'set') store.set(key, value);
                    if (op === 'del') store.delete(key);
                    if (op === 'expire') return [null, store.has(key) ? 1 : 0];
                    return [null, 'OK'];
                });
            },
        };
        return p;
    }
    async set(key, value) { store.set(key, value); return 'OK'; }
    async sadd() { return 1; }
    async rpush() { return 1; }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'ioredis') return FakeRedis;
    if (request === './logger') return { logger: { debug() {}, info() {}, warn() {}, error() {} } };
    return originalLoad.call(this, request, parent, isMain);
};
const cache = require('./cache');
Module._load = originalLoad;

const settle = async () => {
    for (let i = 0; i < 50; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

async function runFailedFlushThenRetry(mode, sessId, now) {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now });
    try {
        const io = { fetchSockets: async () => [{ handshake: { query: { sessId, sessionInfo: { sessionID: sessId } } } }] };
        await cache.addSession(sessId);
        cache.startCacheRefresher(io);

        failSetPipeline = mode;
        mock.timers.tick(2500);
        await settle();
        assert.strictEqual(store.has(`assist:online_sessions:${sessId}`), false);

        failSetPipeline = null;
        await cache.renewSession(sessId);
        mock.timers.tick(5000);
        await settle();
        assert.strictEqual(store.has(`assist:online_sessions:${sessId}`), true);
    } finally {
        failSetPipeline = null;
        mock.timers.reset();
    }
}

test('session is written on the next flush after the SET pipeline throws', async () => {
    await runFailedFlushThenRetry('throw', 's-throw', 1000000);
});

test('session is written on the next flush after the SET pipeline returns command errors', async () => {
    await runFailedFlushThenRetry('error', 's-error', 2000000);
});

const { test, mock } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const sent = [];

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === './cache') return { sendAssistEvent: async (event) => { sent.push(event); } };
    if (request === './logger') return { logger: { debug() {}, info() {}, warn() {}, error() {} } };
    return originalLoad.call(this, request, parent, isMain);
};
const stats = require('./stats');
Module._load = originalLoad;

test('two tabs of the same agent each close their own assist event', () => {
    mock.timers.enable({ apis: ['Date'], now: 1000000 });
    try {
        const query = { sessId: 'S', projectId: '1' };
        const tabA2 = { id: 'a2', handshake: { query } };
        const tabA1 = { id: 'a1', handshake: { query } };

        stats.startAssist(tabA2, 'g1');
        mock.timers.tick(1000);
        stats.startAssist(tabA1, 'g1');
        mock.timers.tick(1000);
        stats.endAssist(tabA2, 'g1');
        mock.timers.tick(1000);
        stats.endAssist(tabA1, 'g1');

        const starts = sent.filter((e) => e.event_state === 'start');
        const ends = sent.filter((e) => e.event_state === 'end');
        assert.strictEqual(starts.length, 2);
        assert.deepStrictEqual(ends.map((e) => e.event_id), [starts[0].event_id, starts[1].event_id]);
    } finally {
        mock.timers.reset();
    }
});

import { beforeEach, expect, jest, test } from '@jest/globals';

import SimpleStore from '../../../player/src/common/SimpleStore';
import WebLivePlayer from '../../../player/src/web/WebLivePlayer';
import MobFileParser from '../../../player/src/web/messages/MobFileParser';
import { MType } from '../../../player/src/web/messages/raw.gen';
import * as files from '../../../player/src/web/network/loadFiles';

let mockLive: (msg: any) => void;
jest.mock('../../../player/src/web/assist/AssistManager', () => ({
  __esModule: true,
  default: class {
    static INITIAL_STATE = {};
    constructor(_s: any, _l: any, onMessage: (msg: any) => void) {
      mockLive = onMessage;
    }
    connect() {}
    clean() {}
  },
}));

const NOT_FOUND = 'No-efs-file';
const log = (time: number, tabId: string, value: string) =>
  ({ tp: MType.ConsoleLog, level: 'log', time, tabId, value }) as any;

/** What the player has per tab after an agent joined at 60 and rewound the live session. */
async function rewind(first: any[] | null, second: any[] | null) {
  const contents = [first, second].filter(Boolean) as any[][];
  jest
    .spyOn(MobFileParser.prototype, 'parse')
    .mockImplementation((data) => contents[data[0]]);
  const file = (msgs: any[] | null) =>
    msgs
      ? Promise.resolve(Uint8Array.from([contents.indexOf(msgs)]))
      : Promise.reject(NOT_FOUND);
  jest.spyOn(files, 'requestEFSDom').mockImplementation(() => file(first));
  jest
    .spyOn(files, 'requestSecondEFSDom')
    .mockImplementation(() => file(second));

  const player = new WebLivePlayer(
    new SimpleStore<any>({ ...WebLivePlayer.INITIAL_STATE }) as any,
    { sessionId: '1', startedAt: 0, duration: { milliseconds: 0 } } as any,
    null,
    1,
    1,
  );
  mockLive(log(60, 'A', 'join'));
  mockLive(log(65, 'A', 'only live'));
  mockLive(log(70, 'A', 'both'));
  // @ts-ignore protected
  const distribute = jest.spyOn(player.messageManager, 'distributeMessage');
  const ok = await player.toggleTimetravel();
  const times = distribute.mock.calls.map(([m]) => m.time);
  // a page that arrives after a later one is dropped
  expect(times).toEqual([...times].sort((a, b) => a - b));
  mockLive(log(90, 'A', 'later'));
  // @ts-ignore protected
  const { tabs } = player.messageManager;
  const got = Object.fromEntries(
    Object.entries(tabs).map(([id, tab]: [string, any]) => [
      id,
      tab.lists.lists.log.list.map((m: any) => m.value),
    ]),
  );
  player.clean();
  return { ok, got };
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

const start = [log(5, 'A', 'start')];
const live = ['join', 'only live', 'both', 'later'];

test('history comes from both files, and from the stream where it has the same moment', async () => {
  const rest = [
    log(30, 'A', 'middle'),
    log(60, 'A', 'join'),
    log(67, 'A', 'agent was disconnected'),
    log(70, 'A', 'both'),
    log(75, 'B', 'tab without a stream'),
  ];
  expect(await rewind(start, rest)).toEqual({
    ok: true,
    got: {
      A: ['start', 'middle', 'join', 'only live', 'agent was disconnected', 'both', 'later'],
      B: ['tab without a stream'],
    },
  });
});

test('a session still in its first file can be rewound', async () => {
  expect(await rewind(start, null)).toEqual({
    ok: true,
    got: { A: ['start', ...live] },
  });
});

test('live messages survive a failed load', async () => {
  expect(await rewind(null, null)).toEqual({ ok: false, got: { A: live } });
});

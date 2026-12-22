import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import React, { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';

import SpotVideoContainer from '../../app/components/Spots/SpotPlayer/components/SpotVideoContainer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
jest.mock('App/player-ui', () => ({ PlayingState: {} }));
jest.mock('Player', () => ({}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let asked: number;

beforeEach(async () => {
  // the 100 ms playback tick would be thousands of steps here
  jest.useFakeTimers({ doNotFake: ['setInterval', 'clearInterval'] });
  asked = 0;
  // jsdom loads no media: every request for the video fails until told not to
  jest
    .spyOn(HTMLMediaElement.prototype, 'src', 'set')
    .mockImplementation(function (this: HTMLMediaElement) {
      asked += 1;
      setTimeout(() => this.dispatchEvent(new Event('error')));
    });
  jest
    .spyOn(HTMLMediaElement.prototype, 'play')
    .mockImplementation(() => Promise.resolve());
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () =>
    root.render(
      <SpotVideoContainer
        videoURL="https://s3/video.webm"
        checkReady={() => Promise.resolve(false)}
      />,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const wait = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

// the link is shared while the video is still uploading
test('waits for a video that is not uploaded yet and plays it', async () => {
  await wait(120_000);
  expect(host.textContent).toContain('may still be uploading');
  expect(host.textContent).not.toContain('original recording');

  const before = asked;
  await act(async () => {
    host.querySelector('video')!.dispatchEvent(new Event('loadeddata'));
  });
  expect(before).toBeGreaterThan(10);
  expect(host.textContent).toContain('original recording');
});

test('says so when the video never comes', async () => {
  await wait(16 * 60_000);
  expect(host.textContent).toContain("couldn't be loaded");

  const before = asked;
  await wait(5 * 60_000);
  expect(asked).toBe(before);
});

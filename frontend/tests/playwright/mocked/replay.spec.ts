import { expect, test } from '@playwright/test';

import { session as recordedSession } from '../../mocks/sessionResponse';
import { MOBS_HOST, PROJECT_ID, login, mockApi } from './mockApi';

const recording = recordedSession.data;

async function openReplay(
  page: any,
  baseURL: string,
  metadata: Record<string, string> = {},
) {
  const api = await mockApi(page, baseURL);
  api.on('GET', new RegExp(`/sessions/${recording.sessionId}/replay$`), () => ({
    data: {
      ...recording,
      metadata,
      domURL: [`${MOBS_HOST}/dom1.mobs`, `${MOBS_HOST}/dom2.mobe`],
      mobsUrl: [],
      devtoolsURL: [],
    },
  }));
  api.on('GET', /\/\d+\/metadata$/, () => ({
    data: Object.keys(metadata).map((key, i) => ({ key, index: i + 1 })),
  }));
  api.on('GET', /\/integrations$/, () => ({ data: [] }));
  api.on('POST', /\/sessions\/search\/ids$/, () => ({ data: [] }));
  api.on('GET', /\/sessions\/\d+\/events$/, () => ({
    data: {
      events: [],
      errors: [],
      issues: [],
      resources: [],
      stackEvents: [],
    },
  }));
  await login(page);
  await page.goto(`/${PROJECT_ID}/session/${recording.sessionId}`);
}

/** counts player.togglePlay calls, whoever makes them */
function countToggles(page: any) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="player-inst"]') as any;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber'))!;
    let f = el[key];
    while (f && !f.memoizedProps?.value?.player?.togglePlay) f = f.return;
    const { player } = f.memoizedProps.value;
    const orig = player.togglePlay;
    (window as any).__toggles = 0;
    player.togglePlay = (...args: any[]) => {
      (window as any).__toggles += 1;
      return orig.apply(player, args);
    };
  });
}

const toggles = (page: any) => page.evaluate(() => (window as any).__toggles);

test.describe('replay', () => {
  test.setTimeout(90_000);

  test('a long recorded URL truncates without widening the player', async ({
    page,
    baseURL,
  }) => {
    await openReplay(page, baseURL!);
    const url = page.locator('a.m-player__url');
    await expect(url).toBeVisible({ timeout: 60_000 });

    // Change only the address text, leaving the binary recording fixture intact.
    const layout = await url.evaluate((link) => {
      link.textContent = 'https://example.com/page?filters=' + 'a'.repeat(2048);
      const player = link.closest('section.m-player')!;
      return {
        playerWidth: player.clientWidth,
        availableWidth: player.parentElement!.clientWidth,
        clipped: link.clientWidth > 0 && link.scrollWidth > link.clientWidth,
        overflow: getComputedStyle(link).textOverflow,
      };
    });
    expect(layout.playerWidth).toBe(layout.availableWidth);
    expect(layout.clipped).toBe(true);
    expect(layout.overflow).toBe('ellipsis');
  });

  test('the details panel links and copies full metadata values', async ({
    page,
    baseURL,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const adminUrl = `https://admin.example.com/users/${'4'.repeat(60)}/edit`;
    await openReplay(page, baseURL!, {
      plan: 'enterprise',
      region: 'eu-west',
      adminUrl,
      script: 'javascript:alert(1)',
    });
    await page
      .getByRole('button', { name: 'More details' })
      .click({ timeout: 60_000 });

    const link = page.getByRole('link', { name: adminUrl });
    await expect(link).toHaveAttribute('href', adminUrl);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);

    await page.getByRole('button', { name: 'Copy adminUrl' }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(adminUrl);
    await page.getByRole('button', { name: 'Copy script' }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('javascript:alert(1)');
  });

  test('Space toggles playback exactly once', async ({ page, baseURL }) => {
    await openReplay(page, baseURL!);
    const button = page.locator(
      'button[aria-label="Pause (Space)"], button[aria-label="Play (Space)"]',
    );
    await expect(button).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    if ((await button.getAttribute('aria-label')) === 'Pause (Space)') {
      await button.click();
    }
    await expect(button).toHaveAttribute('aria-label', 'Play (Space)');
    await countToggles(page);

    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Space');
    await expect(button).toHaveAttribute('aria-label', 'Pause (Space)');
    expect(await toggles(page)).toBe(1);

    // a focused toolbar button must not also be clicked by the same Space
    await page.locator('button[aria-label^="Back "]').focus();
    await page.keyboard.press('Space');
    await expect(button).toHaveAttribute('aria-label', 'Play (Space)');
    expect(await toggles(page)).toBe(2);

    // the playhead keeps Space as play/pause
    await page.locator('[role="slider"][aria-label="Playhead"]').focus();
    await page.keyboard.press('Space');
    expect(await toggles(page)).toBe(3);
    await page.keyboard.press('Space');
    expect(await toggles(page)).toBe(4);

    // a field that owns its keys gets the space, playback is left alone
    await page.evaluate(() => {
      const box = document.createElement('div');
      box.id = 'e2e-editable';
      box.contentEditable = 'true';
      document.body.appendChild(box);
    });
    await page.locator('#e2e-editable').focus();
    await page.keyboard.type('a b');
    expect(await page.locator('#e2e-editable').innerText()).toBe('a b');
    expect(await toggles(page)).toBe(4);
  });
});

import { readFileSync } from 'fs';
import { join } from 'path';

const en: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, '../../app/locales/en.json'), 'utf8'),
);

const loadI18n = async (nodeEnv: string) => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  let mod: typeof import('App/i18n');
  jest.isolateModules(() => {
    mod = require('App/i18n');
  });
  process.env.NODE_ENV = prev;
  await mod!.i18nReady;
  return mod!.default;
};

describe('i18n config', () => {
  it('resolves keys that contain a colon', async () => {
    const i18n = await loadI18n('test');
    const keys = Object.keys(en).filter(
      (k) => k.includes(':') && !k.includes('{{'),
    );
    expect(keys).toContain('Version:');
    keys.forEach((k) => expect(i18n.t(k)).toBe(en[k]));
  });

  it('warns once per missing key in development', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const i18n = await loadI18n('development');
    i18n.t('not a real key 6f1c');
    i18n.t('not a real key 6f1c');
    const hits = warn.mock.calls.filter((c) =>
      String(c[0]).includes('not a real key 6f1c'),
    );
    expect(hits).toHaveLength(1);
    warn.mockRestore();
  });
});

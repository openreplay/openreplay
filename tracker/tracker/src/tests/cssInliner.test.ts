// @ts-nocheck

const mockNextID = jest.fn().mockReturnValue(123);
const mockAdoptedSSInsertRuleURLBased = jest.fn();
const mockAdoptedSSAddOwner = jest.fn();

import { inlineRemoteCss } from '../main/app/observer/cssInliner';
import { describe, test, expect, jest, beforeEach, beforeAll, afterAll } from '@jest/globals';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('inlineRemoteCss', () => {
  let mockNode;
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = jest.fn();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockAdoptedSSInsertRuleURLBased.mockImplementation((id, cssText, index, baseHref) => ({
      type: "AdoptedSSInsertRuleURLBased",
      id,
      cssText,
      index,
      baseHref
    }));

    mockAdoptedSSAddOwner.mockImplementation((sheetId, ownerId) => ({
      type: "AdoptedSSAddOwner",
      sheetId,
      ownerId
    }));
    mockNode = document.createElement('link');
    Object.defineProperty(mockNode, 'sheet', {
      configurable: true,
      value: null,
      writable: true
    });
    globalThis.fetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('body { color: red; }')
    });
  });

  test('should process rules directly if node has a sheet with accessible rules', () => {
    const mockRule = { cssText: 'body { color: red; }' };
    const mockRules = [mockRule];
    Object.defineProperty(mockRules, 'length', { value: 1 });

    const mockSheet = { cssRules: mockRules };
    Object.defineProperty(mockNode, 'sheet', {
      get: () => mockSheet
    });
    inlineRemoteCss(mockNode, 456, 'http://example.com', mockNextID,mockAdoptedSSInsertRuleURLBased,mockAdoptedSSAddOwner);
    expect(mockNextID).toHaveBeenCalledTimes(1);
    expect(mockAdoptedSSAddOwner).toHaveBeenCalledWith(123, 456);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(1);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, 'body { color: red; }', 0, 'http://example.com');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('should handle successful fetch and process CSS text', async () => {
    mockNode.href = 'http://example.com/assets/css/style.css';
    const mockSheet = {};
    globalThis.fetch.mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        text: () => Promise.resolve('body { background: url(../img/bg.png); }')
      })
    );
    Object.defineProperty(mockSheet, 'cssRules', {
      get: () => { throw new Error('CORS error'); }
    });
    Object.defineProperty(mockNode, 'sheet', {
      get: () => mockSheet
    });
    inlineRemoteCss(mockNode, 456,  'http://example.com/app/page',mockNextID,mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    expect(globalThis.fetch).toHaveBeenCalledWith('http://example.com/assets/css/style.css');
    await flush();
    expect(mockNextID).toHaveBeenCalledTimes(1);
    expect(mockAdoptedSSAddOwner).toHaveBeenCalledWith(123, 456);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(1);
    // fetched text keeps its url()s relative to the stylesheet, not the page
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, 'body { background: url(../img/bg.png); }', 0, 'http://example.com/assets/css/style.css'
    );
  });

  test('should handle complex CSS with multiple rules', async () => {
    Object.defineProperty(mockNode, 'sheet', {
      get: () => null
    });
    mockNode.href = 'http://example.com/style.css';
    const complexCss = `
      body { color: red; }
      .class { background: blue; }
      @media (max-width: 600px) { body { font-size: 14px; } }
    `;
    globalThis.fetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(complexCss)
    });
    inlineRemoteCss(mockNode, 456, 'http://example.com',mockNextID,mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    await flush();
    expect(mockNextID).toHaveBeenCalled();
    expect(mockAdoptedSSAddOwner).toHaveBeenCalledWith(123, 456);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, 'body { color: red; }', 0, 'http://example.com/style.css'
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, '.class { background: blue; }', 1, 'http://example.com/style.css'
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, '@media (max-width: 600px) { body { font-size: 14px; } }', 2, 'http://example.com/style.css'
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(3);
  });

  test('should handle CSS with comments', async () => {
    Object.defineProperty(mockNode, 'sheet', {
      get: () => null
    });
    mockNode.href = 'http://example.com/style.css';
    const cssWithComments = `
      /* This is a comment */
      body { color: red; }
      /* Another comment */
      .class { background: blue; }
    `;
    globalThis.fetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(cssWithComments)
    });
    inlineRemoteCss(mockNode, 456,  'http://example.com',mockNextID,mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    await flush();
    expect(mockNextID).toHaveBeenCalled();
    expect(mockAdoptedSSAddOwner).toHaveBeenCalledWith(123, 456);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, 'body { color: red; }', 0, 'http://example.com/style.css'
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(
      123, '.class { background: blue; }', 1, 'http://example.com/style.css'
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(2);
  });

  test('a failed fetch is logged and retried from the sheet once the link loads', async () => {
    let sheet: any = null;
    Object.defineProperty(mockNode, 'sheet', {
      get: () => sheet
    });
    mockNode.href = 'http://example.com/style.css';
    globalThis.fetch.mockRejectedValue(new Error('Network error'));
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    inlineRemoteCss(mockNode, 456,  'http://example.com',mockNextID,mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    await flush();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to fetch CSS from http://example.com/style.css:'),
      expect.any(Error)
    );
    expect(mockAdoptedSSInsertRuleURLBased).not.toHaveBeenCalled();
    sheet = { cssRules: [{ cssText: 'body { color: red; }' }] };
    mockNode.dispatchEvent(new Event('load'));
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, 'body { color: red; }', 0, 'http://example.com/style.css');
    consoleSpy.mockRestore();
  });

  test('a non-OK response is logged and the sheet is read if it loaded meanwhile', async () => {
    let sheet: any = null;
    Object.defineProperty(mockNode, 'sheet', {
      get: () => sheet
    });
    mockNode.href = 'http://example.com/style.css';
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 404,
      text: () => Promise.resolve('')
    });

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();

    inlineRemoteCss(mockNode, 456,  'http://example.com',mockNextID,mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    sheet = { cssRules: [{ cssText: 'body { color: red; }' }] };

    await flush();
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(consoleSpy).toHaveBeenCalledWith(
      'OpenReplay: Failed to fetch CSS from http://example.com/style.css:',
      expect.objectContaining({ message: 'response status 404' })
    );
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(1);
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, 'body { color: red; }', 0, 'http://example.com/style.css');
    consoleSpy.mockRestore();
  });

  test('keeps brace-less at-rules as separate rules', async () => {
    mockNode.href = 'http://example.com/style.css';
    globalThis.fetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('@layer theme, base;\nbody { color: red; }'),
    });
    inlineRemoteCss(mockNode, 456, 'http://example.com', mockNextID, mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    await flush();
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, '@layer theme, base;', 0, 'http://example.com/style.css');
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, 'body { color: red; }', 1, 'http://example.com/style.css');
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(2);
  });

  test('keeps ; inside an unquoted url() of an @import', async () => {
    const imp = '@import url(https://fonts.googleapis.com/css2?family=Roboto:wght@400;700&display=swap);';
    mockNode.href = 'http://example.com/style.css';
    globalThis.fetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(imp + '\nbody { color: red; }'),
    });
    inlineRemoteCss(mockNode, 456, 'http://example.com', mockNextID, mockAdoptedSSInsertRuleURLBased, mockAdoptedSSAddOwner);
    await flush();
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledWith(123, imp, 0, 'http://example.com/style.css');
    expect(mockAdoptedSSInsertRuleURLBased).toHaveBeenCalledTimes(2);
  });
});
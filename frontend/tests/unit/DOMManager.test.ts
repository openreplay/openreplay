import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import DOMManager from '../../../player/src/web/managers/DOM/DOMManager';
import { VElement } from '../../../player/src/web/managers/DOM/VirtualDOM';
import { MType } from '../../../player/src/web/messages/raw.gen';
import { fixMessageOrder } from '../../../player/src/web/messages/messageOrder';

class FrameVElement extends VElement {
  constructor(
    tagName: string,
    private readonly doc: Document,
    nodeId: number,
  ) {
    super(tagName, false, 0, nodeId);
  }

  protected createNode(): Element {
    return this.doc.createElement(this.tagName);
  }
}

class FakeScreen {
  readonly selectMenu = {
    onValueApplied: jest.fn(),
    onFocus: jest.fn(),
    open: jest.fn(),
    hide: jest.fn(),
  };

  constructor(readonly document: Document) {}
}

let frame: HTMLIFrameElement;
let frameDoc: Document;
let screen: FakeScreen;
let manager: DOMManager;

/** Creates an iframe-realm node, mounts it, and registers it under `nodeId`. */
function mount(tagName: string, nodeId: number): any {
  const vElem = new FrameVElement(tagName, frameDoc, nodeId);
  const node = vElem.node;
  frameDoc.body.appendChild(node);
  // @ts-ignore private access
  manager.vElements.set(nodeId, vElem);
  return node;
}

function setInputValue(id: number, value: string, mask = 0): void {
  // @ts-ignore private access
  manager.applyMessage({ tp: MType.SetInputValue, id, value, mask });
}

beforeEach(() => {
  frame = document.createElement('iframe');
  document.body.appendChild(frame);
  frameDoc = frame.contentDocument!;
  screen = new FakeScreen(frameDoc);
  manager = new DOMManager({
    screen: screen as any,
    isMobile: false,
    setCssLoading: jest.fn(),
    time: 0,
    stringDict: {},
    globalDict: { get: () => undefined, all: () => ({}) },
  });
});

afterEach(() => {
  frame.remove();
  jest.restoreAllMocks();
});

describe('SetInputValue on nodes in the replay iframe', () => {
  it('reproduces the cross-realm state the bug depended on', () => {
    const input = mount('input', 973);
    expect(input instanceof HTMLInputElement).toBe(false);
    expect(input.tagName).toBe('INPUT');
  });

  it('applies an incremental value to an input (#4858)', () => {
    const input = mount('input', 973);
    setInputValue(973, '1');
    expect(input.value).toBe('1');

    setInputValue(973, '2');
    expect(input.value).toBe('2');
  });

  it('applies a value to a textarea', () => {
    const textarea = mount('textarea', 42);
    setInputValue(42, 'hello');
    expect(textarea.value).toBe('hello');
  });

  it('dismisses the synthetic select picker after applying a value', () => {
    const input = mount('input', 973);
    setInputValue(973, '2');
    expect(screen.selectMenu.onValueApplied).toHaveBeenCalledWith(input);
  });

  it('masks the value when mask is set', () => {
    const input = mount('input', 973);
    setInputValue(973, 'ignored', 4);
    expect(input.value).toBe('****');
  });

  it('defers the update to blur while the input is focused', () => {
    const input = mount('input', 973);
    input.focus();
    expect(frameDoc.activeElement).toBe(input);

    setInputValue(973, '2');
    expect(input.value).toBe(''); // held back so typing is not clobbered

    input.blur();
    expect(input.value).toBe('2');
  });

  it('defers the update for a focused input inside a shadow root', () => {
    const input = mount('input', 973);
    const host = frameDoc.createElement('div');
    frameDoc.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).appendChild(input);
    input.focus();
    expect(frameDoc.activeElement).toBe(host);

    setInputValue(973, 'ignored', 9);
    expect(input.value).toBe('');

    input.blur();
    expect(input.value).toBe('*********');
  });
});

describe('SetInputValue on a <select>', () => {
  /** <select> values are queued: the options may not have arrived yet. */
  function mountSelect(nodeId: number, values: string[]): any {
    const select = mount('select', nodeId);
    values.forEach((value) => {
      const option = frameDoc.createElement('option');
      option.value = value;
      select.appendChild(option);
    });
    return select;
  }

  it('queues the value and applies it on flush', () => {
    const select = mountSelect(500, ['a', 'b']);
    setInputValue(500, 'b');
    // @ts-ignore private access
    expect(manager.pendingSelectValues.get(500)).toBe('b');

    // @ts-ignore private access
    manager.flushPendingSelectValues();
    expect(select.value).toBe('b');
    // @ts-ignore private access
    expect(manager.pendingSelectValues.size).toBe(0);
  });

  it('keeps the value queued until the options exist', () => {
    const select = mount('select', 501);
    setInputValue(501, 'b');

    // @ts-ignore private access
    manager.flushPendingSelectValues();
    expect(select.value).toBe('');
    // @ts-ignore private access
    expect(manager.pendingSelectValues.get(501)).toBe('b');

    const option = frameDoc.createElement('option');
    option.value = 'b';
    select.appendChild(option);
    // @ts-ignore private access
    manager.flushPendingSelectValues();
    expect(select.value).toBe('b');
  });
});

describe('SetNodeAttribute from a live (JSON) message', () => {
  it('drops a value that is not a string', () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const a = mount('a', 3);
    // @ts-ignore private access
    manager.applyMessage({ tp: MType.SetNodeAttribute, id: 3, name: 'href', value: ['javascript:alert(1)'] });
    // @ts-ignore private access
    manager.vElements.get(3).applyChanges();
    expect(a.hasAttribute('href')).toBe(false);
  });
});

describe('SetInputValue rejections', () => {
  it('logs and skips an element that has no value', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const div = mount('div', 7);

    expect(() => setInputValue(7, '2')).not.toThrow();
    expect(div.value).toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  it('logs and skips an unknown node id', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => setInputValue(999, '2')).not.toThrow();
    expect(error).toHaveBeenCalled();
  });
});

describe('element names createElement() refuses', () => {
  it('become a span, not the element their letters spell', () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mount('div', 1);
    ['ME/TA', 'IF/RAME', 'SCRIPT '].forEach((tag, i) => {
      // @ts-ignore private access
      manager.applyMessage({ tp: MType.CreateElementNode, id: 10 + i, parentID: 1, index: i, tag, svg: false });
      // @ts-ignore private access
      expect(manager.vElements.get(10 + i).node.tagName).toBe('SPAN');
    });
  });
});

// dom.mobs is cut by a batch's first timestamp, so an assets batch in it can end
// after dom.mobe starts; the style below was set in the commit that created h1.
describe('dom.mobs assets batch overlapping dom.mobe', () => {
  const create = { tp: MType.CreateElementNode, id: 10, parentID: 5, index: 0, tag: 'H1', svg: false, time: 20 };
  const style = { tp: MType.SetNodeAttribute, id: 10, name: 'style', value: 'color: red', time: 20 };

  async function replay(mobs: any[], mobe: any[]) {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mount('div', 5);
    [...fixMessageOrder(mobs), ...fixMessageOrder(mobe)].forEach((m) => manager.append(m));
    await manager.moveReady(40);
    // @ts-ignore private access
    const h1 = manager.vElements.get(10);
    h1?.applyChanges();
    return h1?.node as Element | undefined;
  }

  it('creates the node before its same-time attribute at the mobs tail', async () => {
    const h1 = await replay([{ ...style }], [{ ...create }]);
    expect(h1?.getAttribute('style')).toBe('color: red');
  });

  it('creates the node before its same-time attribute inside the mobs range', async () => {
    const later = { tp: MType.SetNodeAttribute, id: 5, name: 'style', value: 'top: 0', time: 30 };
    const h1 = await replay([{ ...style }, later], [{ ...create }]);
    expect(h1?.getAttribute('style')).toBe('color: red');
  });

  it('keeps a same-time removal after the attribute', async () => {
    const remove = { tp: MType.RemoveNode, id: 10, time: 20 };
    await replay([{ ...create }, { ...style }], [remove]);
    expect(manager.list.map((m: any) => m.tp)).toEqual([
      MType.CreateElementNode,
      MType.SetNodeAttribute,
      MType.RemoveNode,
    ]);
  });
});

describe('attributes the replay sets itself', () => {
  const dict: Record<string, string> = { 1: 'autocomplete', 2: 'current-password' };

  beforeEach(() => {
    manager = new DOMManager({
      screen: screen as any,
      isMobile: false,
      setCssLoading: jest.fn(),
      time: 0,
      stringDict: dict,
      globalDict: { get: (key: any) => dict[key], all: () => dict },
    });
    mount('div', 1);
  });

  function apply(msg: object): void {
    // @ts-ignore private access
    manager.applyMessage(msg);
  }

  function create(tag: string): Element {
    apply({ tp: MType.CreateElementNode, id: 10, parentID: 1, index: 0, tag, svg: false });
    // @ts-ignore private access
    return manager.vElements.get(10);
  }

  it('keeps the sandbox of a replayed iframe', () => {
    const vElem: any = create('IFRAME');
    vElem.applyChanges();
    const own = vElem.node.getAttribute('sandbox');
    apply({ tp: MType.SetNodeAttribute, id: 10, name: 'sandbox', value: 'allow-scripts' });
    vElem.applyChanges();
    expect(vElem.node.getAttribute('sandbox')).toBe(own);
  });

  it('marks an input recorded in lower case', () => {
    const vElem: any = create('input');
    vElem.applyChanges();
    expect(vElem.node.getAttribute('autocomplete')).toBe('new-password');
  });

  it('ignores a recorded autocomplete in every attribute message', () => {
    const vElem: any = create('INPUT');
    [
      { tp: MType.SetNodeAttribute, id: 10, name: 'AutoComplete', value: 'current-password' },
      { tp: MType.SetNodeAttributeDictGlobal, id: 10, name: 1, value: 2 },
      { tp: MType.SetNodeAttributeDict, id: 10, name: 1, value: 2 },
      { tp: MType.SetNodeAttributeDictDeprecated, id: 10, nameKey: 1, valueKey: 2 },
      { tp: MType.RemoveNodeAttribute, id: 10, name: 'autocomplete' },
    ].forEach(apply);
    vElem.applyChanges();
    expect(vElem.node.getAttribute('autocomplete')).toBe('new-password');
  });
});

describe('replay DOM changed outside the recording', () => {
  it('is left alone on idle frames and restored by the next message', async () => {
    const at = (time: number, msg: any) => manager.append({ ...msg, time });
    const el = (id: number, parentID: number, index: number, tag: string) => ({
      tp: MType.CreateElementNode,
      id,
      parentID,
      index,
      tag,
      svg: false,
    });
    at(0, { tp: MType.CreateDocument });
    at(0, el(1, 0, 0, 'HEAD'));
    at(0, el(2, 0, 1, 'BODY'));
    at(0, el(3, 2, 0, 'DIV'));
    ['P', 'UL', 'H1'].forEach((tag, i) => at(0, el(4 + i, 3, i, tag)));
    at(100, el(7, 3, 1, 'H2'));
    const editor = () => [...frameDoc.querySelector('div')!.children];
    const tags = () => editor().map((e) => e.tagName);
    for (const t of [0, 10, 20]) await manager.moveReady(t);
    expect(tags()).toEqual(['P', 'UL', 'H1']);

    // an agent with remote control edits a contenteditable
    editor()[1].remove();
    editor()[0].after(frameDoc.createElement('BR'));
    editor()[0].before(editor()[2]);
    for (const t of [30, 40]) await manager.moveReady(t);
    expect(tags()).toEqual(['H1', 'P', 'BR']);

    await manager.moveReady(100);
    expect(tags()).toEqual(['P', 'H2', 'UL', 'H1']);
  });
});

describe('replayed page structure', () => {
  const at = (time: number, ...msgs: any[]) =>
    msgs.forEach((m) => manager.append({ ...m, time }));
  const el = (id: number, parentID: number, index: number, tag: string) => ({
    tp: MType.CreateElementNode,
    id,
    parentID,
    index,
    tag,
    svg: false,
  });
  const page = [
    { tp: MType.CreateDocument },
    el(1, 0, 0, 'HEAD'),
    el(2, 0, 1, 'BODY'),
  ];

  // everything the tracker sends in one commit has the same timestamp
  it('applies the messages of one commit in the order they were recorded', async () => {
    at(0, ...page, el(3, 2, 0, 'UL'));
    at(0, el(4, 3, 0, 'P'), el(5, 3, 1, 'H1'), el(6, 3, 2, 'H2'));
    at(50, { tp: MType.RemoveNode, id: 4 }, el(7, 3, 2, 'H3'));
    for (const t of [0, 50]) await manager.moveReady(t);
    const tags = [...frameDoc.querySelector('ul')!.children].map((e) => e.tagName);
    expect(tags).toEqual(['H1', 'H2', 'H3']);
  });

  it('shows a cross-domain iframe that started again with the same node ids', async () => {
    const block = 2 ** 30 + 2 ** 23;
    // trackers before 19 gave a frame half as many ids: this one is right behind the first
    const nextBlock = block + 2 ** 22;
    const frame = (frameID: number, id: number, tag: string) => [
      { tp: MType.CreateIFrameDocument, frameID, id },
      el(id + 1, id, 0, 'HTML'),
      el(id + 2, id + 1, 0, 'BODY'),
      el(id + 3, id + 2, 0, tag),
    ];
    at(0, ...page, el(3, 2, 0, 'IFRAME'), el(4, 2, 1, 'IFRAME'));
    at(10, ...frame(3, block, 'H1'), ...frame(4, nextBlock, 'H3'));
    at(20, ...frame(3, block, 'H2'));
    at(30, el(nextBlock + 4, nextBlock + 2, 1, 'H4'));
    for (const t of [0, 10, 20, 30, 40]) {
      await manager.moveReady(t);
      await new Promise((r) => setTimeout(r, 10));
    }
    const shown = [...frameDoc.querySelectorAll('iframe')].map((f) =>
      [...f.contentDocument!.querySelectorAll('h1, h2, h3, h4')].map((e) => e.tagName),
    );
    expect(shown).toEqual([['H2'], ['H3', 'H4']]);
  });

  it('gives a restarted iframe its own css, also when that comes before its node', async () => {
    const block = 2 ** 30 + 2 ** 23;
    // the tracker keeps the end of the block for the text of inlined css
    const cssText = block + 2 ** 23 - 5;
    const css = (data: string) => ({ tp: MType.SetCssData, id: cssText, data });
    const style = [
      el(block + 3, block + 1, 0, 'STYLE'),
      { tp: MType.CreateTextNode, id: cssText, parentID: block + 3, index: 0 },
    ];
    const frame = [
      { tp: MType.CreateIFrameDocument, frameID: 3, id: block },
      el(block + 1, block, 0, 'HTML'),
    ];
    at(0, ...page, el(3, 2, 0, 'IFRAME'));
    at(10, ...frame, ...style, css('a{}'));
    at(20, ...frame);
    at(30, css('b{}'), ...style);
    for (const t of [0, 10, 20, 30, 40]) {
      await manager.moveReady(t);
      await new Promise((r) => setTimeout(r, 10));
    }
    const doc = frameDoc.querySelector('iframe')!.contentDocument!;
    expect(doc.querySelector('style')?.textContent).toBe('b{}');
  });
});

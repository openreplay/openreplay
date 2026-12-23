import logger from '../../../logger';
import { isPlayerDebug } from '../../../config';

import {
  isDialogElement,
  isSelectElement,
  isValueElement,
} from '../../../guards';

import ListWalker from '../../../common/ListWalker';
import type Screen from '../../Screen/Screen';
import type {
  Message,
  NodeAnimationResult,
  SetNodeScroll,
} from '../../messages';
import { MType } from '../../messages';
import FocusManager from './FocusManager';
import SelectionManager from './SelectionManager';
import StylesManager from './StylesManager';
import {
  OnloadStyleSheet,
  OnloadVRoot,
  StyleElement,
  VDocument,
  VElement,
  VHTMLElement,
  VShadowRoot,
  VSlot,
  VSpriteMap,
  VText,
} from './VirtualDOM';
import { deleteRule, insertRule } from './safeCSSRules';
import {
  REPLAY_CSP,
  REPLAY_IFRAME_SANDBOX,
  isForbiddenTag,
  sanitizeAttribute,
  sanitizeCssText,
} from './sanitize';

function isStyleVElement(
  vElem: VElement,
): vElem is VElement & { node: StyleElement } {
  return vElem.tagName.toLowerCase() === 'style';
}

function setupWindowLogging(
  vTexts: Map<number, VText>,
  vElements: Map<number, VElement>,
  olVRoots: Map<number, OnloadVRoot>,
) {
  // @ts-ignore
  window.checkVElements = () => vElements;
  // @ts-ignore
  window.checkVTexts = () => vTexts;
  // @ts-ignore
  window.checkVRoots = () => olVRoots;
}

/** the focused element, also inside shadow roots (the document sees their host) */
function deepActiveElement(doc: Document): Element | null {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/** Cross-domain iframes get blocks of node ids of this size (twice that since tracker 19), see the tracker's idSeq.ts */
const FRAME_BLOCK_IDS = 2 ** 22;
const forgetFrameBlock = (
  firstId: number,
  ...stores: (Map<number, unknown> | Set<number>)[]
) =>
  stores.forEach((store) =>
    store.forEach((_: unknown, id: number) => {
      if (id >= firstId && id < firstId + FRAME_BLOCK_IDS) store.delete(id);
    }),
  );
const IGNORED_ATTRS = ['autocomplete', 'sandbox'];
const isIgnoredAttr = (name: string) =>
  IGNORED_ATTRS.includes(name.toLowerCase());
/** Keeps the sprite map last among <body>'s children, whatever indices the message stream uses. */
const SPRITE_MAP_INDEX = Number.MAX_SAFE_INTEGER - 100;
const ATTR_NAME_REGEXP = /([^\t\n\f \/>"'=]+)/;

export default class DOMManager extends ListWalker<Message> {
  private readonly vTexts: Map<number, VText> = new Map(); // map vs object here?
  private readonly vElements: Map<number, VElement> = new Map();
  private readonly olVRoots: Map<number, OnloadVRoot> = new Map();
  private readonly pendingSelectValues: Map<number, string> = new Map();
  /** nodeId -> desired <dialog> top-layer mode; re-asserted every flush (see reconcileDialogModes). */
  private readonly dialogModes: Map<number, string> = new Map();
  private dialogFlushScheduled = false;
  private flushScheduled = false;
  /** required to keep track of iframes, frameId : vnodeId */
  private readonly iframeRoots: Map<number, number> = new Map();
  /** documents of cross-domain iframes, each the first id of its frame's id block */
  private readonly frameBlocks: Set<number> = new Set();
  private readonly createdIds: Set<number> = new Set();
  /** Assets come in batches of their own, which can precede the batch that creates their node (nodeId -> messages). */
  private readonly earlyAssets: Map<number, Message[]> = new Map();
  private shadowRootParentMap: Map<number, number> = new Map();
  /** One per <body> of this page (the top document and any reconstructed iframe). */
  private spriteMaps: VSpriteMap[] = [];
  private readonly spriteHosts: WeakSet<VElement> = new WeakSet();
  private spriteContent = '';
  /** Constructed StyleSheets https://developer.mozilla.org/en-US/docs/Web/API/Document/adoptedStyleSheets
   * as well as <style> tag owned StyleSheets
   */
  private olStyleSheets: Map<number, OnloadStyleSheet> = new Map();
  private pendingStyleRules: Map<number, Message[]> = new Map();
  /** @depreacted since tracker 4.0.2 Mapping by nodeID */
  private upperBodyId: number = -1;
  private nodeScrollManagers: Map<number, ListWalker<SetNodeScroll>> =
    new Map();
  private stylesManager: StylesManager;
  private focusManager: FocusManager = new FocusManager(this.vElements);
  private selectionManager: SelectionManager;
  private readonly screen: Screen;
  private readonly isMobile: boolean;
  private readonly stringDict: Record<number, string>;
  private readonly globalDict: {
    get: (key: string | number) => string | undefined;
    all: () => Record<string, string>;
  };
  public readonly time: number;
  private virtualMode = false;
  private hasSlots = false;
  /** Messages were applied to the virtual tree but not flushed to the DOM yet */
  private dirty = false;
  private showVModeBadge?: () => void;
  /** Subtree roots removed during the current batch; their descendants get forgotten after it. */
  private removedRoots: VElement[] = [];
  /** Moved into an iframe/shadow root that isn't ready yet (maybe for several
   * batches): until the insert applies they sit under their old parent. */
  private pendingRootInserts = new Set<VElement | VText>();
  /** Scrolls that clamped because the node's content or styles weren't laid out yet. */
  private clampedScrolls = new Map<Element, { x: number; y: number; tries: number }>();
  private scrollRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(params: {
    screen: Screen;
    isMobile: boolean;
    setCssLoading: ConstructorParameters<typeof StylesManager>[1];
    time: number;
    stringDict: Record<number, string>;
    globalDict: {
      get: (key: string | number) => string | undefined;
      all: () => Record<string, string>;
    };
    virtualMode?: boolean;
    showVModeBadge?: () => void;
  }) {
    super();
    this.screen = params.screen;
    this.isMobile = params.isMobile;
    this.time = params.time;
    this.stringDict = params.stringDict;
    this.globalDict = params.globalDict;
    this.selectionManager = new SelectionManager(this.vElements, params.screen);
    this.stylesManager = new StylesManager(params.screen, params.setCssLoading);
    this.virtualMode = params.virtualMode || false;
    this.showVModeBadge = params.showVModeBadge;
    if (isPlayerDebug()) {
      setupWindowLogging(this.vTexts, this.vElements, this.olVRoots);
    }
  }

  public clearSelectionManager() {
    this.selectionManager.clearSelection();
  }

  append(m: Message): void {
    if (m.tp === MType.SetNodeScroll) {
      let scrollManager = this.nodeScrollManagers.get(m.id);
      if (!scrollManager) {
        scrollManager = new ListWalker();
        this.nodeScrollManagers.set(m.id, scrollManager);
      }
      scrollManager.append(m);
      return;
    }
    if (m.tp === MType.SetNodeFocus) {
      this.focusManager.append(m);
      return;
    }
    if (m.tp === MType.SelectionChange) {
      this.selectionManager.append(m);
      return;
    }
    if (m.tp === MType.CreateElementNode) {
      if (m.tag === 'BODY' && this.upperBodyId === -1) {
        this.upperBodyId = m.id;
      }
    } else if (
      m.tp === MType.SetNodeAttribute &&
      (isIgnoredAttr(m.name) || !ATTR_NAME_REGEXP.test(m.name))
    ) {
      logger.log('Ignorring message: ', m);
      return; // Ignoring
    }
    super.append(m);

    if (m.tp === MType.CreateDocument) {
      this.createdIds.clear();
    } else if (m.tp === MType.CreateIFrameDocument) {
      if (m.id % FRAME_BLOCK_IDS === 0) forgetFrameBlock(m.id, this.createdIds);
    } else if (m.tp === MType.CreateElementNode || m.tp === MType.CreateTextNode) {
      this.createdIds.add(m.id);
      const early = this.earlyAssets.get(m.id);
      if (!early) return;
      this.earlyAssets.delete(m.id);
      early.forEach((asset) => {
        if (asset.time !== m.time) return;
        this.removeAt(this.list.lastIndexOf(asset));
        super.append(asset);
      });
    } else if (
      (m.tp === MType.SetNodeAttribute || m.tp === MType.SetCssData) &&
      !this.createdIds.has(m.id)
    ) {
      const early = this.earlyAssets.get(m.id);
      if (early) early.push(m);
      else this.earlyAssets.set(m.id, [m]);
    }
  }

  private removeBodyScroll(id: number, vElem: VElement): void {
    if (this.isMobile && this.upperBodyId === id) {
      // Need more type safety!
      (vElem.node as HTMLBodyElement).style.overflow = 'hidden';
    }
  }

  private removeAutocomplete(vElem: VElement): boolean {
    const tag = vElem.isSVG ? vElem.tagName : vElem.tagName.toUpperCase();
    if (['FORM', 'TEXTAREA', 'SELECT'].includes(tag)) {
      vElem.setAttribute('autocomplete', 'off');
      return true;
    }
    if (tag === 'INPUT') {
      vElem.setAttribute('autocomplete', 'new-password');
      return true;
    }
    return false;
  }

  public getNode(id: number) {
    const mappedId = this.shadowRootParentMap.get(id);
    if (mappedId !== undefined) {
      // If this is a shadow root ID, return the parent element instead
      return this.vElements.get(mappedId);
    }
    return this.vElements.get(id) || this.vTexts.get(id);
  }

  private insertNode(msg: {
    parentID: number;
    id: number;
    index: number;
  }): void {
    let { parentID, id, index } = msg;

    // Check if parentID is a shadow root, and get the real parent element if so
    const actualParentID = this.shadowRootParentMap.get(parentID);
    if (actualParentID !== undefined) {
      parentID = actualParentID;
    }

    const child = this.vElements.get(id) || this.vTexts.get(id);
    if (!child) {
      logger.error('Insert error. Node not found', id);
      return;
    }
    if (child instanceof VElement && child.tagName === 'BODY') {
      this.attachSpriteMap(child);
    }

    const parent = this.vElements.get(parentID) || this.olVRoots.get(parentID);
    if (!parent) {
      logger.error(
        `${id} Insert error. Parent vNode ${parentID} not found`,
        msg,
        this.vElements,
        this.olVRoots,
      );
      return;
    }

    if (parent instanceof VElement && isStyleVElement(parent)) {
      // TODO: if this ever happens? ; Maybe do not send empty TextNodes in tracker
      const styleNode = parent.node;
      if (
        styleNode.sheet &&
        styleNode.sheet.cssRules &&
        styleNode.sheet.cssRules.length > 0 &&
        styleNode.textContent &&
        styleNode.textContent.trim().length === 0
      ) {
        logger.log(
          'Trying to insert child to a style tag with virtual rules: ',
          parent,
          child,
        );
        return;
      }
    }

    parent.insertChildAt(child, index);
    if (parent instanceof OnloadVRoot) {
      this.pendingRootInserts.add(child);
      // queued after the insert above, so it runs once the child has moved
      parent.whenReady(() => this.pendingRootInserts.delete(child));
    }
  }

  private attachSpriteMap(body: VElement): void {
    if (this.spriteHosts.has(body)) {
      return;
    }
    this.spriteHosts.add(body);
    const spriteMap = new VSpriteMap(
      'svg',
      true,
      SPRITE_MAP_INDEX,
      SPRITE_MAP_INDEX,
    );
    // Set on the node, not through setAttribute: the queue is flushed by
    // VElement.applyChanges, which VSpriteMap deliberately does not call.
    spriteMap.node.setAttribute('id', 'OPENREPLAY_SPRITES_MAP');
    spriteMap.node.setAttribute('style', 'display: none;');
    body.insertChildAt(spriteMap, SPRITE_MAP_INDEX);
    this.spriteMaps.push(spriteMap);
    this.writeSprites(spriteMap);
  }

  private writeSprites(spriteMap: VSpriteMap): void {
    if (!this.spriteContent) {
      return;
    }
    spriteMap.setContent(this.spriteContent);
    // The symbols have to be in place before the frame that references them is
    // painted, so don't wait for the next flush.
    spriteMap.applyChanges();
  }

  /** Symbol markup reconstructed by MessageManager; re-applied whenever a <body> appears. */
  public setSpriteContent(content: string): void {
    if (content === this.spriteContent) {
      return;
    }
    this.spriteContent = content;
    this.spriteMaps.forEach((spriteMap) => this.writeSprites(spriteMap));
  }

  private setNodeAttribute(msg: { id: number; name: string; value: string }) {
    let { name, value } = msg;
    const vn = this.vElements.get(msg.id);
    if (!vn) {
      logger.error('SetNodeAttribute: Node not found', msg);
      return;
    }

    // Synthetic <dialog> top-layer state, not a real attribute (see reconcileDialogModes).
    if (name === '__openreplay_dialog') {
      this.dialogModes.set(msg.id, value);
      return;
    }

    // Synthetic marker: force recorded color-scheme on the root (inherits) so UA-painted
    // surfaces (e.g. <dialog> Canvas bg) don't follow the replayer's OS theme.
    if (name === '__openreplay_color_scheme') {
      (vn.node as HTMLElement).style.colorScheme = value;
      return;
    }

    // dictionary messages skip append()'s check
    if (isIgnoredAttr(name)) {
      return;
    }

    // Untrusted stream: drop event handlers, script-scheme URLs and iframe
    // navigation sources before they ever reach the real element (see sanitize.ts).
    const sanitized = sanitizeAttribute(vn.tagName, name, value);
    if (!sanitized) {
      logger.log('Rejecting unsafe attribute:', name, msg);
      return;
    }
    value = sanitized.value;

    if (vn.tagName === 'INPUT' && name === 'name') {
      // Otherwise binds local autocomplete values (maybe should ignore on the tracker level?)
      return;
    }
    if (name === 'href' && vn.tagName === 'LINK') {
      // @ts-ignore  ?global ENV type   // It've been done on backend (remove after testing in saas)
      // if (value.startsWith(window.env.ASSETS_HOST || window.location.origin + '/assets')) {
      //   value = value.replace("?", "%3F");
      // }
      if (!value.startsWith('http')) {
        /* blob:... value can happen here for some reason.
         * which will result in that link being unable to load and having 4sec timeout in the below function.
         */
        return;
      }

      // TODOTODO: check if node actually exists on the page, not just in memory
      this.stylesManager.setStyleHandlers(vn.node as HTMLLinkElement, value);
    }
    if (vn.isSVG && value.startsWith('url(')) {
      /* SVG shape ID-s for masks etc. Sometimes referred with the full-page url, which we don't have in replay */
      value = `url(#${value.split('#')[1] || ')'}`;
    }
    vn.setAttribute(name, value);
    this.removeBodyScroll(msg.id, vn);
  }

  private flushPendingStyleRules(
    sheetID: number,
    olStyleSheet: OnloadStyleSheet,
  ) {
    const pending = this.pendingStyleRules.get(sheetID);
    if (!pending) return;
    for (const pendingMsg of pending) {
      if (pendingMsg.tp === MType.AdoptedSsInsertRule) {
        olStyleSheet.insertRule(pendingMsg.rule, pendingMsg.index);
      } else if (pendingMsg.tp === MType.AdoptedSsDeleteRule) {
        olStyleSheet.deleteRule(pendingMsg.index);
      } else if (pendingMsg.tp === MType.AdoptedSsReplace) {
        olStyleSheet.whenReady((s) => {
          // @ts-ignore
          s.replaceSync(sanitizeCssText(pendingMsg.text));
        });
      }
    }
    this.pendingStyleRules.delete(sheetID);
  }

  private applyMessage = (msg: Message): Promise<any> | undefined => {
    this.dirty = true;
    switch (msg.tp) {
      case MType.CreateDocument: {
        const doc = this.screen.document;
        if (!doc) {
          logger.error('No root iframe document found', msg, this.screen);
          return;
        }
        doc.open();
        // we write it here since otherwise it will be destroyyed on VDOM update
        doc.write(
          '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" ' +
            `content="${REPLAY_CSP}"></head></html>`,
        );
        doc.close();
        const fRoot = doc.documentElement;
        fRoot.innerText = '';

        const vHTMLElement = new VHTMLElement(fRoot);
        this.vElements.clear();
        this.vElements.set(0, vHTMLElement);
        // Sessions recorded before the tracker noticed a replaced documentElement
        // carry a synthesized CreateDocument (see TabManager.recoverSwappedRoot):
        // the rest of the page references the new <html> by its tracker id, so
        // alias it onto the document element we just built.
        const rootId = (msg as { rootId?: number }).rootId;
        if (rootId !== undefined) {
          this.vElements.set(rootId, vHTMLElement);
        }
        const vDoc = OnloadVRoot.fromDocumentNode(doc);
        vDoc.insertChildAt(vHTMLElement, 0);
        this.olVRoots.clear();
        this.frameBlocks.clear();
        this.iframeRoots.clear();
        this.pendingRootInserts.clear();
        this.clampedScrolls.clear();
        this.olVRoots.set(0, vDoc); // watchout: id==0 for both Document and documentElement
        // this is done for the AdoptedCSS logic
        // Maybetodo: start Document as 0-node in tracker
        this.vTexts.clear();
        this.spriteMaps.length = 0;
        this.olStyleSheets.clear();
        this.pendingStyleRules.clear();
        this.pendingSelectValues.clear();
        this.dialogModes.clear();
        this.dialogFlushScheduled = false;
        this.flushScheduled = false;
        this.stylesManager.reset();
        return;
      }
      case MType.CreateTextNode: {
        const vText = new VText(msg.id);
        this.vTexts.set(msg.id, vText);
        this.insertNode(msg);
        return;
      }
      case MType.CreateElementNode: {
        // Untrusted stream: never build a node that can execute script or
        // hijack URL resolution in the player origin (see sanitize.ts).
        if (isForbiddenTag(msg.tag)) {
          logger.log('Rejecting forbidden element node:', msg.tag, msg);
          return;
        }
        // if (msg.tag.toLowerCase() === 'canvas') msg.tag = 'video'
        const vElem =
          msg.tag === 'SLOT'
            ? new VSlot(msg.tag, msg.svg, msg.index, msg.id)
            : new VElement(msg.tag, msg.svg, msg.index, msg.id);
        if (['STYLE', 'style', 'LINK'].includes(msg.tag)) {
          vElem.prioritized = true;
        }
        if (this.vElements.has(msg.id)) {
          logger.error('CreateElementNode: Node already exists', msg);
          return;
        }
        if (vElem.tagName === 'IFRAME') {
          // The iframe's content is rebuilt from messages (CreateIFrameDocument),
          // so it never needs to load anything itself. Sandbox it without
          // allow-scripts so a crafted remote/inline src can't run JS, while
          // keeping allow-same-origin so the player can write its contentDocument.
          vElem.setAttribute('sandbox', REPLAY_IFRAME_SANDBOX);
        }
        this.vElements.set(msg.id, vElem);
        this.insertNode(msg);
        this.removeBodyScroll(msg.id, vElem);
        this.removeAutocomplete(vElem);
        if (msg.tag === 'SLOT') {
          this.hasSlots = true;
        }
        return;
      }
      case MType.MoveNode: {
        // if the parent ID is in shadow root map -> custom elements case
        if (this.shadowRootParentMap.has(msg.parentID)) {
          msg.parentID = this.shadowRootParentMap.get(msg.parentID)!;
        }
        this.insertNode(msg);
        return;
      }
      case MType.RemoveNode: {
        const vChild = this.vElements.get(msg.id) || this.vTexts.get(msg.id);
        if (!vChild) {
          logger.error('RemoveNode: Node not found', msg);
          return;
        }
        if (!vChild.parentNode && !vChild.pendingRoot) {
          logger.error('RemoveNode: Parent node not found', msg);
          return;
        }
        // cancels an insert deferred until its shadow root / iframe document is ready
        vChild.pendingRoot = null;
        vChild.parentNode?.removeChild(vChild);
        this.vElements.delete(msg.id);
        this.vTexts.delete(msg.id);
        if (vChild instanceof VElement) {
          this.removedRoots.push(vChild);
        }
        return;
      }
      case MType.SetNodeAttribute:
        this.setNodeAttribute(msg);
        return;
      case MType.SetNodeAttributeDictGlobal:
      case MType.SetNodeAttributeDict:
        const name = this.globalDict.get(msg.name);
        const value = this.globalDict.get(msg.value);
        if (name === undefined) {
          logger.error(
            "No dictionary key for msg 'name': ",
            msg,
            this.globalDict.all(),
          );
          return;
        }
        if (value === undefined) {
          logger.error(
            "No dictionary key for msg 'value': ",
            msg,
            this.globalDict.all(),
          );
          return;
        }
        this.setNodeAttribute({
          id: msg.id,
          name,
          value,
        });
        return;
      case MType.SetNodeAttributeDictDeprecated:
        this.stringDict[msg.nameKey] === undefined &&
          logger.error(
            "No local dictionary key for msg 'name': ",
            msg,
            this.stringDict,
          );
        this.stringDict[msg.valueKey] === undefined &&
          logger.error(
            "No local dictionary key for msg 'value': ",
            msg,
            this.stringDict,
          );
        if (
          this.stringDict[msg.nameKey] === undefined ||
          this.stringDict[msg.valueKey] === undefined
        ) {
          return;
        }
        this.setNodeAttribute({
          id: msg.id,
          name: this.stringDict[msg.nameKey],
          value: this.stringDict[msg.valueKey],
        });
        return;
      case MType.RemoveNodeAttribute: {
        const vElem = this.vElements.get(msg.id);
        if (!vElem) {
          logger.error('RemoveNodeAttribute: Node not found', msg);
          return;
        }
        if (isIgnoredAttr(msg.name)) {
          return;
        }
        vElem.removeAttribute(msg.name);
        return;
      }
      case MType.SetInputValue: {
        const vElem = this.vElements.get(msg.id);
        if (!vElem) {
          logger.error('SetInoputValue: Node not found', msg);
          return;
        }
        const nodeWithValue = vElem.node;
        if (!isValueElement(nodeWithValue)) {
          logger.error('Trying to set value of non-Input element', msg);
          return;
        }
        const val = msg.mask > 0 ? '*'.repeat(msg.mask) : msg.value;
        const doc = this.screen.document;
        if (doc && nodeWithValue === deepActiveElement(doc)) {
          // For the case of Remote Control
          nodeWithValue.onblur = () => {
            nodeWithValue.value = val;
          };
          return;
        }
        if (isSelectElement(nodeWithValue)) {
          this.pendingSelectValues.set(msg.id, val);
        } else {
          nodeWithValue.value = val; // Maybe make special VInputValueElement type for lazy value update
          // Input on another element dismisses the synthetic <select> picker.
          this.screen.selectMenu.onValueApplied(nodeWithValue);
        }
        return;
      }
      case MType.SetInputChecked: {
        const vElem = this.vElements.get(msg.id);
        if (!vElem) {
          logger.error('SetInputChecked: Node not found', msg);
          return;
        }
        (vElem.node as HTMLInputElement).checked = msg.checked; // Maybe make special VCheckableElement type for lazy checking
        // Input on another element dismisses the synthetic <select> picker.
        this.screen.selectMenu.onValueApplied(vElem.node);
        return;
      }
      case MType.SetNodeData:
      case MType.SetCssData: {
        const vText = this.vTexts.get(msg.id);
        if (!vText) {
          logger.error('SetNodeData/SetCssData: Node not found', msg);
          return;
        }
        vText.setData(msg.data);
        return;
      }
      case MType.CreateIFrameDocument: {
        const vElem = this.vElements.get(msg.frameID);
        if (!vElem) {
          logger.error('CreateIFrameDocument: Node not found', msg);
          return;
        }
        // shadow DOM for a custom element + SALESFORCE (<slot> without shadow root)
        const isCustomElement =
          vElem.tagName.includes('-') || vElem.tagName === 'SLOT';

        if (isCustomElement) {
          if (this.virtualMode) {
            // Store the mapping but don't create the actual shadow root
            this.shadowRootParentMap.set(msg.id, msg.frameID);
            return;
          } else if (this.hasSlots) {
            this.showVModeBadge?.();
            // once
            this.showVModeBadge = undefined;
          }
        }

        if (msg.id > 0 && msg.id % FRAME_BLOCK_IDS === 0) {
          // the frame started again, or took the ids of one that is gone
          if (this.frameBlocks.has(msg.id)) {
            forgetFrameBlock(
              msg.id,
              this.vElements,
              this.vTexts,
              this.olVRoots,
              this.iframeRoots,
              this.shadowRootParentMap,
              this.olStyleSheets,
              this.pendingStyleRules,
              this.pendingSelectValues,
              this.dialogModes,
            );
          }
          this.frameBlocks.add(msg.id);
        }

        // Real iframes
        const previous = this.iframeRoots.get(msg.frameID);
        if (previous !== undefined && !this.olVRoots.has(msg.id)) {
          this.olVRoots.delete(previous);
        }
        this.iframeRoots.set(msg.frameID, msg.id);
        const vRoot = OnloadVRoot.fromVElement(vElem);
        if (previous !== undefined && !isCustomElement) {
          // the replay's document outlives the recorded one, with the sheets it adopted
          vRoot.onNode((doc) => {
            doc.adoptedStyleSheets = [];
          });
        }
        vRoot.catch((e) => logger.warn(e, msg));
        this.olVRoots.set(msg.id, vRoot);
        return;
      }
      case MType.AdoptedSsInsertRule: {
        const styleSheet = this.olStyleSheets.get(msg.sheetID);
        if (!styleSheet) {
          logger.warn(
            'No stylesheet was created for ',
            msg,
            this.olStyleSheets,
            'added to pending',
            this.pendingStyleRules,
          );
          let pending = this.pendingStyleRules.get(msg.sheetID);
          if (!pending) {
            pending = [];
            this.pendingStyleRules.set(msg.sheetID, pending);
          }
          pending.push(msg);
          return;
        }
        insertRule(styleSheet, msg);
        return;
      }
      case MType.AdoptedSsDeleteRule: {
        const styleSheet = this.olStyleSheets.get(msg.sheetID);
        if (!styleSheet) {
          logger.warn(
            'No stylesheet was created for ',
            msg,
            this.olStyleSheets,
            'added to pending',
            this.pendingStyleRules,
          );
          let pending = this.pendingStyleRules.get(msg.sheetID);
          if (!pending) {
            pending = [];
            this.pendingStyleRules.set(msg.sheetID, pending);
          }
          pending.push(msg);
          return;
        }
        deleteRule(styleSheet, msg);
        return;
      }
      case MType.AdoptedSsReplace: {
        const styleSheet = this.olStyleSheets.get(msg.sheetID);
        if (!styleSheet) {
          logger.warn(
            'No stylesheet was created for ',
            msg,
            this.olStyleSheets,
            'added to pending',
            this.pendingStyleRules,
          );
          let pending = this.pendingStyleRules.get(msg.sheetID);
          if (!pending) {
            pending = [];
            this.pendingStyleRules.set(msg.sheetID, pending);
          }
          pending.push(msg);
          return;
        }
        styleSheet.whenReady((s) =>
          // @ts-ignore (configure ts with recent WebAPI)
          s.replaceSync(sanitizeCssText(msg.text)),
        );
        return;
      }
      case MType.AdoptedSsAddOwner: {
        const vRoot = this.olVRoots.get(msg.id);
        if (!vRoot) {
          /* <style> tag case */
          const vElem = this.vElements.get(msg.id);
          if (!vElem) {
            logger.error('AdoptedSsAddOwner: Node not found', msg);
            return;
          }
          if (!isStyleVElement(vElem)) {
            logger.error('Non-style owner', msg);
            return;
          }
          const olSheet = OnloadStyleSheet.fromStyleElement(vElem.node);
          this.olStyleSheets.set(msg.sheetID, olSheet);
          this.flushPendingStyleRules(msg.sheetID, olSheet);
          return;
        }
        /* Constructed StyleSheet case */
        let olStyleSheet = this.olStyleSheets.get(msg.sheetID);
        if (!olStyleSheet) {
          olStyleSheet = OnloadStyleSheet.fromVRootContext(vRoot);
          this.olStyleSheets.set(msg.sheetID, olStyleSheet);
        } else {
          olStyleSheet.addOwnerContext(vRoot);
        }
        this.flushPendingStyleRules(msg.sheetID, olStyleSheet);
        olStyleSheet.whenReady((styleSheet) => {
          vRoot.onNode((node) => {
            const anyNode = node as any;
            const existingSheets = anyNode.adoptedStyleSheets || [];
            // @ts-ignore
            anyNode.adoptedStyleSheets = [...existingSheets, styleSheet];
          });
        });
        return;
      }
      case MType.AdoptedSsRemoveOwner: {
        const olStyleSheet = this.olStyleSheets.get(msg.sheetID);
        if (!olStyleSheet) {
          logger.warn(
            'AdoptedSsRemoveOwner: No stylesheet was created for ',
            msg,
          );
          return;
        }
        const vRoot = this.olVRoots.get(msg.id);
        if (!vRoot) {
          logger.error('AdoptedSsRemoveOwner: Owner node not found', msg);
          return;
        }
        olStyleSheet.whenReady((styleSheet) => {
          vRoot.onNode((node) => {
            const anyNode = node as any;
            anyNode.adoptedStyleSheets = [
              ...(anyNode.adoptedStyleSheets || []),
            ].filter((s) => s !== styleSheet);
          });
        });
        return;
      }
      case MType.LoadFontFace: {
        const vRoot = this.olVRoots.get(msg.parentID);
        if (!vRoot) {
          logger.error('LoadFontFace: Node not found', msg);
          return;
        }
        vRoot.whenReady((vNode) => {
          if (vNode instanceof VShadowRoot) {
            logger.error(`Node ${vNode} expected to be a Document`, msg);
            return;
          }
          let descr: object | undefined;
          if (msg.descriptors) {
            try {
              descr = JSON.parse(msg.descriptors);
              descr = typeof descr === 'object' ? descr : undefined;
            } catch {
              logger.warn("Can't parse font-face descriptors: ", msg);
            }
          }
          const ff = new FontFace(msg.family, msg.source, descr);
          // lib.dom doesn't model FontFaceSet's set methods
          (vNode.node.fonts as FontFaceSet & Pick<Set<FontFace>, 'add'>).add(
            ff,
          );
          void ff.load();
        });
        return;
      }
      case MType.SetNodeSlot: {
        const vChild = this.vElements.get(msg.id) || this.vTexts.get(msg.id);
        if (!vChild) {
          logger.error('SetNodeSlot: Node not found', msg);
          return;
        }

        if (msg.slotID > 0) {
          const slotElem = this.vElements.get(msg.slotID);
          if (!(slotElem instanceof VSlot)) {
            logger.error('SetNodeSlot: Slot not found', msg);
            return;
          }

          if (vChild instanceof VElement) {
            const slotName =
              slotElem.getAttribute('name') ||
              (slotElem.node as HTMLSlotElement).name;
            if (slotName && slotName !== 'default') {
              vChild.setAttribute('slot', slotName);
            } else {
              // if el goes to default slot, we don't need attr
              vChild.removeAttribute('slot');
            }
          }
        } else {
          if (vChild instanceof VElement) {
            vChild.removeAttribute('slot');
          }
        }
        return;
      }
      case MType.NodeAnimationResult: {
        const vElem = this.vElements.get(msg.id);
        const styles: Record<string, string> = msg.styles
          ? JSON.parse(msg.styles)
          : {};
        if (!vElem) {
          logger.error('NodeAnimationResult: Node not found', msg);
          return;
        }
        vElem.applyAnimationResult(styles);
      }
    }
  };

  /** Re-assert recorded <dialog> top-layer state (showModal/show/close) once the node is connected. */
  private reconcileDialogModes = (): void => {
    this.dialogFlushScheduled = false;
    if (this.dialogModes.size === 0) return;
    this.dialogModes.forEach((mode, id) => {
      const vElem = this.vElements.get(id);
      if (!vElem) {
        this.dialogModes.delete(id);
        return;
      }
      const node = vElem.node;
      if (!isDialogElement(node) || !node.isConnected) {
        return; // not mounted yet — retry next flush
      }
      // `:modal` is the only reliable read of top-layer membership (`open` is set for both).
      let isModal = false;
      try {
        isModal = node.matches('dialog:modal');
      } catch (e) {
        /* :modal unsupported */
      }
      try {
        if (mode === 'modal') {
          if (!isModal) {
            if (node.hasAttribute('open')) node.removeAttribute('open'); // showModal() throws if already open
            node.showModal();
          }
        } else if (mode === 'nonmodal') {
          if (isModal) node.close();
          if (!node.open) node.show();
        } else {
          if (node.open || isModal) node.close();
          this.dialogModes.delete(id); // 'closed' is terminal
        }
      } catch (e) {
        logger.log('Dialog top-layer replay failed', id, mode, e);
      }
    });
  };

  private flushPendingSelectValues = (): void => {
    this.flushScheduled = false;
    if (this.pendingSelectValues.size === 0) return;
    this.pendingSelectValues.forEach((val, id) => {
      const vElem = this.vElements.get(id);
      if (!vElem) {
        this.pendingSelectValues.delete(id);
        return;
      }
      const node = vElem.node;
      if (!isSelectElement(node)) {
        this.pendingSelectValues.delete(id);
        return;
      }
      node.value = val;
      if (node.value === val || node.options.length > 0) {
        this.pendingSelectValues.delete(id);
        // If the synthetic picker for this select is open, move its highlight to
        // the applied value and dismiss it shortly after.
        this.screen.selectMenu.onValueApplied(node);
      }
    });
  };

  /**
   * Moves and applies all the messages from the current (or from the beginning, if t < current.time)
   * to the one with msg[time] >= `t`
   *
   * This function autoresets pointer if necessary (better name?)
   *
   * @returns Promise that fulfills when necessary changes get applied
   *   (the async part exists mostly due to styles loading)
   */
  /**
   * The tracker sends one RemoveNode per removed subtree root, so descendants
   * would otherwise stay referenced until the next CreateDocument. Done after
   * the batch: a descendant moved elsewhere in the same mutation is re-parented
   * (no longer under the removed root) by then.
   */
  private forgetRemovedSubtrees() {
    if (this.removedRoots.length === 0) return;
    const pending = this.pendingRootInserts;
    const stack: VElement[] = this.removedRoots.filter((r) => !r.parentNode);
    this.removedRoots = [];
    while (stack.length) {
      const parent = stack.pop()!;
      parent.getChildren().forEach((child) => {
        if (pending.has(child)) return;
        if (child instanceof VElement) {
          if (this.vElements.get(child.nodeId) === child) {
            this.vElements.delete(child.nodeId);
            this.pendingSelectValues.delete(child.nodeId);
            this.dialogModes.delete(child.nodeId);
          }
          stack.push(child);
        } else if (this.vTexts.get(child.nodeId) === child) {
          this.vTexts.delete(child.nodeId);
        }
      });
    }
  }

  private applyNodeScroll(node: Element, x: number, y: number) {
    node.scrollLeft = x;
    node.scrollTop = y;
    if (Math.abs(node.scrollLeft - x) > 1 || Math.abs(node.scrollTop - y) > 1) {
      this.clampedScrolls.set(node, { x, y, tries: 0 });
      this.scheduleScrollRetry();
    } else {
      this.clampedScrolls.delete(node);
    }
  }

  private scheduleScrollRetry() {
    if (this.scrollRetryTimer !== null) return;
    this.scrollRetryTimer = setTimeout(() => {
      this.scrollRetryTimer = null;
      this.clampedScrolls.forEach((s, node) => {
        node.scrollLeft = s.x;
        node.scrollTop = s.y;
        const reached =
          Math.abs(node.scrollLeft - s.x) <= 1 &&
          Math.abs(node.scrollTop - s.y) <= 1;
        if (reached || ++s.tries >= 20) this.clampedScrolls.delete(node);
      });
      if (this.clampedScrolls.size > 0) this.scheduleScrollRetry();
    }, 100);
  }

  async moveReady(t: number): Promise<void> {
    this.moveApply(t, this.applyMessage);
    if (this.dirty) {
      this.dirty = false;
      this.forgetRemovedSubtrees();
      this.olVRoots.forEach((rt) => rt.applyChanges());
    }
    // applyChanges() mutates the DOM on a microtask; reconcile dialogs after it (macrotask).
    if (this.dialogModes.size > 0 && !this.dialogFlushScheduled) {
      this.dialogFlushScheduled = true;
      setTimeout(this.reconcileDialogModes, 0);
    }
    if (this.pendingSelectValues.size > 0 && !this.flushScheduled) {
      this.flushScheduled = true;
      setTimeout(this.flushPendingSelectValues, 0);
    }
    // Thinkabout (read): css preload
    // What if we go back before it is ready? We'll have two handlres?
    return this.stylesManager.moveReady().then(() => {
      /* Waiting for styles to be applied first */
      /* Applying focus */
      const focusChange = this.focusManager.move(t);
      // A focus landing anywhere but the open <select> (or a blur) dismisses the
      // synthetic picker; focus on the select itself (its opening click) is kept.
      if (focusChange !== undefined) {
        this.screen.selectMenu.onFocus(focusChange);
      }
      /* Applying text selections */
      this.selectionManager.move(t);
      /* Applying all scrolls */
      this.nodeScrollManagers.forEach((manager) => {
        const msg = manager.moveGetLast(t);
        if (msg) {
          let scrollVHost: VElement | OnloadVRoot | undefined;
          if ((scrollVHost = this.vElements.get(msg.id))) {
            this.applyNodeScroll(scrollVHost.node, msg.x, msg.y);
          } else if ((scrollVHost = this.olVRoots.get(msg.id))) {
            scrollVHost.whenReady((vNode) => {
              if (vNode instanceof VDocument) {
                vNode.node.defaultView?.scrollTo(msg.x, msg.y);
              }
            });
          }
        }
      });
    });
  }
}

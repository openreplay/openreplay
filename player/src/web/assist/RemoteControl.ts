import AnnotationCanvas from './AnnotationCanvas';
import type { Socket } from './types';
import { createEmitter, listen, safeQuery } from './utils';
import type Screen from '../Screen/Screen';
import type { Store } from '../../common/types';
import {
  isHTMLElement,
  isInputElement,
  isSelectElement,
  isTextAreaElement,
} from '../../guards';

export enum RemoteControlStatus {
  Disabled = 0,
  Requesting,
  Enabled,
}

export interface State {
  annotating: boolean;
  remoteControl: RemoteControlStatus;
  currentTab?: string;
}

const REQUEST_TIMEOUT = 35000;

export default class RemoteControl {
  private isDragging = false;
  private dragStart: any | null = null;
  private readonly dragThreshold = 3;
  private readonly unsubscribe: () => void;
  private readonly emitData: (event: string, data?: any) => void;
  private requestTimeout?: ReturnType<typeof setTimeout>;

  static readonly INITIAL_STATE: Readonly<State> = {
    remoteControl: RemoteControlStatus.Disabled,
    annotating: false,
  };

  onReject: () => void = () => {};

  onStart: () => void = () => {};

  onEnd: () => void = () => {};

  onBusy: () => void = () => {};

  constructor(
    private store: Store<State>,
    private socket: Socket,
    private screen: Screen,
    private agentInfo: object,
    private onToggle: (active: boolean) => void,
    private getAssistVersion: () => number,
  ) {
    this.emitData = createEmitter(
      socket,
      getAssistVersion,
      () => this.store.get().currentTab,
    );
    // control events are broadcast to every agent in the room; `data` is the
    // socket id of the agent they are meant for
    this.unsubscribe = listen(socket, {
      control_granted: ({ data }) => {
        if (data === socket.id) {
          this.toggleRemoteControl(true);
          this.onStart();
        }
      },
      control_rejected: ({ data }) => {
        if (data !== socket.id) return;
        const { remoteControl } = this.store.get();
        if (remoteControl === RemoteControlStatus.Requesting) {
          this.onReject();
        } else if (remoteControl === RemoteControlStatus.Enabled) {
          this.onEnd();
        }
        this.toggleRemoteControl(false);
      },
      control_busy: ({ data }) => {
        if (data !== socket.id) return;
        this.onBusy();
        if (this.store.get().remoteControl === RemoteControlStatus.Requesting) {
          this.clearRequestTimeout();
          this.store.update({ remoteControl: RemoteControlStatus.Disabled });
        }
      },
      SESSION_DISCONNECTED: () => {
        // an enabled control survives the user's page reload
        if (this.store.get().remoteControl === RemoteControlStatus.Requesting) {
          this.toggleRemoteControl(false);
        }
      },
      disconnect: () => this.toggleRemoteControl(false),
      error: () => this.toggleRemoteControl(false),
    });
  }

  private onMouseMove = (e: MouseEvent): void => {
    if (this.isDragging) return;
    const data = this.screen.getInternalCoordinates(e);
    this.emitData('move', [data.x, data.y]);
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    // throttling makes movements less smooth, so it is omitted
    // this.onMouseMove(e)
    this.emitData('scroll', [e.deltaX, e.deltaY]);
  };

  public setCallbacks = ({
    onReject,
    onStart,
    onEnd,
    onBusy,
  }: {
    onReject: () => void;
    onStart: () => void;
    onEnd: () => void;
    onBusy: () => void;
  }) => {
    this.onReject = onReject;
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.onBusy = onBusy;
  };

  private onMouseClick = (e: MouseEvent): void => {
    if (this.store.get().annotating) {
      return;
    } // ignore clicks while annotating

    const data = this.screen.getInternalViewportCoordinates(e);
    // const el = this.screen.getElementFromPoint(e); // requires requestiong node_id from domManager
    let el = this.screen.getElementFromInternalPoint(data);
    // web components keep their inputs in shadow roots
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(data.x, data.y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (isHTMLElement(el)) {
      el.focus();
      el.oninput = (e) => {
        if (isTextAreaElement(el) || isInputElement(el)) {
          this.socket && this.emitData('input', el.value);
        } else if (el.isContentEditable) {
          this.socket && this.emitData('input', el.innerText);
        }
      };
      // Native <select>: the overlay swallows the click, so the dropdown can't
      // be opened by the click itself. We open the native picker on the mirrored
      // element so the agent can pick an option, then forward the chosen value
      // to the tracker which applies it to the real <select>.
      if (isSelectElement(el)) {
        el.onchange = () => {
          this.socket && this.emitData('select', el.value);
        };
        try {
          // showPicker is gated behind transient activation; we're inside the
          // synchronous click handler so the user gesture is still valid.
          // @ts-ignore - showPicker may be missing from older TS lib defs
          el.showPicker?.();
        } catch (err) {
          // Some browsers throw if the picker can't be shown programmatically;
          // the agent can still change the value once the dropdown is opened.
        }
      }
      // TODO: send "focus" event to assist with the nodeID
      el.onkeydown = (e) => {
        if (e.key == 'Tab') {
          e.preventDefault();
        }
      };
      el.onblur = () => {
        el.oninput = null;
        el.onchange = null;
        el.onblur = null;
      };
    }
    this.emitData('click', [data.x, data.y]);
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (this.store.get().annotating) return;

    const { x, y } = this.screen.getInternalViewportCoordinates(e);
    this.dragStart = [x, y];
    this.isDragging = false;

    const handleMove = (moveEvent: MouseEvent) => {
      const { x: mx, y: my } =
        this.screen.getInternalViewportCoordinates(moveEvent);
      const [sx, sy] = this.dragStart!;
      const dx = Math.abs(mx - sx);
      const dy = Math.abs(my - sy);

      if (
        !this.isDragging &&
        (dx > this.dragThreshold || dy > this.dragThreshold)
      ) {
        this.emitData('startDrag', [sx, sy]);
        this.isDragging = true;
      }

      if (this.isDragging) {
        this.emitData('drag', [mx, my, mx - sx, my - sy]);
      }
    };

    const handleUp = () => {
      if (this.isDragging) {
        this.emitData('stopDrag');
      }

      this.dragStart = null;
      this.isDragging = false;

      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
  };

  private clearRequestTimeout() {
    clearTimeout(this.requestTimeout);
    this.requestTimeout = undefined;
  }

  private toggleRemoteControl(enable: boolean) {
    this.clearRequestTimeout();
    // Suppress the synthetic <select> replay picker while the agent controls the
    // real element (they get the native picker via their own gesture).
    this.screen.setRemoteControlActive(enable);
    if (enable) {
      this.screen.overlay.addEventListener('mousemove', this.onMouseMove);
      this.screen.overlay.addEventListener('click', this.onMouseClick);
      this.screen.overlay.addEventListener('wheel', this.onWheel);
      this.screen.overlay.addEventListener('mousedown', this.onMouseDown);
      this.store.update({ remoteControl: RemoteControlStatus.Enabled });
    } else {
      this.screen.overlay.removeEventListener('mousemove', this.onMouseMove);
      this.screen.overlay.removeEventListener('click', this.onMouseClick);
      this.screen.overlay.removeEventListener('wheel', this.onWheel);
      this.screen.overlay.removeEventListener('mousedown', this.onMouseDown);
      this.store.update({ remoteControl: RemoteControlStatus.Disabled });
      this.toggleAnnotation(false);
    }
    this.onToggle(enable);
  }

  requestReleaseRemoteControl = () => {
    const { remoteControl } = this.store.get();
    if (remoteControl === RemoteControlStatus.Requesting) {
      return;
    }
    if (remoteControl === RemoteControlStatus.Disabled) {
      this.store.update({ remoteControl: RemoteControlStatus.Requesting });
      // the tracker drops a request that competes with another pending one without
      // answering it, and times its own requests out after 30s
      this.clearRequestTimeout();
      this.requestTimeout = setTimeout(() => {
        if (this.store.get().remoteControl === RemoteControlStatus.Requesting) {
          this.onReject();
          this.toggleRemoteControl(false);
        }
      }, REQUEST_TIMEOUT);
      this.emitData(
        'request_control',
        JSON.stringify({
          ...this.agentInfo,
          query: safeQuery(),
        }),
      );
    } else {
      this.onEnd();
      this.releaseRemoteControl();
    }
  };

  releaseRemoteControl = () => {
    this.emitData('release_control');
    this.toggleRemoteControl(false);
  };

  private annot: AnnotationCanvas | null = null;

  toggleAnnotation(enable?: boolean) {
    if (typeof enable !== 'boolean') {
      enable = this.store.get().annotating;
    }
    if (enable && !this.annot) {
      const annot = (this.annot = new AnnotationCanvas());
      annot.mount(this.screen.overlay);
      annot.canvas.addEventListener('mousedown', (e) => {
        const data = this.screen.getInternalViewportCoordinates(e);
        annot.start([data.x, data.y]);
        this.emitData('startAnnotation', [data.x, data.y]);
      });
      const stop = () => {
        if (!annot.isPainting()) return;
        annot.stop();
        this.emitData('stopAnnotation');
      };
      annot.canvas.addEventListener('mouseleave', stop);
      annot.canvas.addEventListener('mouseup', stop);
      annot.canvas.addEventListener('mousemove', (e) => {
        if (!annot.isPainting()) {
          return;
        }

        const data = this.screen.getInternalViewportCoordinates(e);
        annot.move([data.x, data.y]);
        this.emitData('moveAnnotation', [data.x, data.y]);
      });
      this.store.update({ annotating: true });
    } else if (!enable && !!this.annot) {
      this.annot.remove();
      this.annot = null;
      this.store.update({ annotating: false });
    }
  }

  clean() {
    this.unsubscribe();
    this.toggleRemoteControl(false);
    if (this.annot) {
      this.annot.remove();
      this.annot = null;
    }
  }
}

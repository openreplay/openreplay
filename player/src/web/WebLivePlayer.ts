import type { Store, SessionFilesInfo, PlayerMsg } from '../index';
import WebPlayer from './WebPlayer';
import AssistManager from './assist/AssistManager';
import { fixMessageOrder } from './messages/messageOrder';
import { requestEFSDom, requestSecondEFSDom } from './network/loadFiles';

export default class WebLivePlayer extends WebPlayer {
  static readonly INITIAL_STATE = {
    ...WebPlayer.INITIAL_STATE,
    ...AssistManager.INITIAL_STATE,
    liveTimeTravel: false,
  };

  assistManager: AssistManager; // public so far

  /**
   * Live messages kept until the first successful time travel: the EFS file lags the
   * stream (tracker flush + ingestion), and if it fails to load they rebuild the page.
   */
  private incomingMessages: PlayerMsg[] = [];

  private cleaned = false;

  private historyFileIsLoading = false;

  private timetravelPromise: Promise<boolean> | null = null;

  constructor(
    wpState: Store<typeof WebLivePlayer.INITIAL_STATE>,
    private session: SessionFilesInfo,
    config: RTCIceServer[] | null,
    agentId: number,
    projectId: number,
    uiErrorHandler?: { error: (msg: string) => void },
  ) {
    super(wpState, session, true, false, uiErrorHandler);

    this.assistManager = new AssistManager(
      session,
      (f) => this.messageManager.setMessagesLoading(f),
      (msg) => {
        if (!this.wpState.get().liveTimeTravel) {
          this.incomingMessages.push(msg);
        }
        if (!this.historyFileIsLoading) {
          this.messageManager.distributeMessage(msg);
        }
      },
      this.screen,
      config,
      wpState,
      (id) => this.messageManager.getNode(id),
      agentId,
      this.messageManager.updateSpriteMap,
      uiErrorHandler,
    );
    this.assistManager.connect(session.agentToken!, agentId, projectId);
  }

  /**
   * Loads in-progress dom file from EFS directly
   * then reads it to add everything happened before "now" to message manager
   * to be able to replay it like usual
   * */
  toggleTimetravel = () => {
    if (
      (this.wpState.get() as typeof WebLivePlayer.INITIAL_STATE).liveTimeTravel
    ) {
      return Promise.resolve(false);
    }
    // repeated timeline clicks while the file is loading share one load
    if (!this.timetravelPromise) {
      this.timetravelPromise = this.loadTimetravel().finally(() => {
        this.timetravelPromise = null;
      });
    }
    return this.timetravelPromise;
  };

  private loadTimetravel = async () => {
    let result = false;
    this.historyFileIsLoading = true;
    this.messageManager.setMessagesLoading(true); // do it in one place. update unique  loading states each time instead
    this.messageManager.resetMessageManagers();
    const missed: PlayerMsg[] = [];

    try {
      const [bytes, endBytes] = await Promise.all([
        requestEFSDom(this.session.sessionId),
        // missing until the recording outgrows the first file
        requestSecondEFSDom(this.session.sessionId).catch(() => null),
      ]);
      if (this.cleaned) return false;
      // a commit has the same time in the stream and in the file, which may lag the stream but also
      // has what this agent missed while disconnected
      const streamed = new Map<string, Set<number>>();
      this.incomingMessages.forEach(({ tabId, time }) => {
        if (!streamed.has(tabId)) streamed.set(tabId, new Set());
        streamed.get(tabId)!.add(time);
      });
      const reader = this.messageLoader.createNewParser(
        false,
        (msgs) => {
          msgs.forEach((msg) => {
            if (!streamed.get(msg.tabId)?.has(msg.time)) missed.push(msg);
          });
        },
        'cobrowse dom',
      );
      await reader(bytes);
      if (endBytes) await reader(endBytes);

      this.wpState.update({
        liveTimeTravel: true,
      });
      result = true;
      // here we need to update also lists state, if we're going use them this.messageManager.onFileReadSuccess
    } catch (e) {
      if (this.cleaned) return false;
      this.uiErrorHandler?.error('Error requesting a session file');
      console.error('EFS file download error:', e);
    }
    if (this.cleaned) return false;

    // in order of time: a page is dropped when a later one is already there
    fixMessageOrder(missed.concat(this.incomingMessages)).forEach((msg) =>
      this.messageManager.distributeMessage(msg),
    );
    if (result) {
      // after a successful time travel the managers hold everything
      this.incomingMessages = [];
    }

    this.historyFileIsLoading = false;
    this.messageManager.setMessagesLoading(false);
    return result;
  };

  jumpToLive = () => {
    this.wpState.update({
      live: true,
      livePlay: true,
    });
    this.jump(this.wpState.get().lastMessageTime);
  };

  clean() {
    this.cleaned = true;
    this.incomingMessages = [];
    this.assistManager.clean();
    super.clean();
  }
}

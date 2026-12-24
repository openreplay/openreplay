import { toast } from '@/ui/overlays/toast';
import withLocationHandlers from 'HOCs/withLocationHandlers';
import withPermissions from 'HOCs/withPermissions';
import { createLiveWebPlayer } from 'Player';
import { observer } from 'mobx-react-lite';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import APIClient from 'App/api_client';
import { useStore } from 'App/mstore';
import { useLocation } from 'App/routing';
import { sessionService } from 'App/services';
import Session from 'App/types/session';
import { audioContextManager } from 'App/utils/screenRecorder';
import { wrapPlayerStore } from 'Components/Session/playerStore';

import styles from '../Session_/session.module.css';
import PlayerBlock from './Player/LivePlayer/LivePlayerBlock';
import LiveActions, {
  useLiveBack,
} from './Player/LivePlayer/LivePlayerBlockHeader';
import ReplayLead from './ReplayScreen/ReplayLead';
import { ReplayScreen } from './ReplayScreen/ReplayScreen';
import {
  ILivePlayerContext,
  PlayerContext,
  defaultContextValue,
} from './playerContext';

interface Props {
  customSession?: Session;
  isMultiview?: boolean;
  query?: Record<string, (key: string) => any>;
}

function LivePlayer({ isMultiview, customSession, query }: Props) {
  const { t } = useTranslation();
  const { projectsStore, sessionStore, userStore } = useStore();
  const { isEnterprise } = userStore;
  const userEmail = userStore.account.email;
  const userName = userStore.account.name;
  const userId = userStore.account.id;
  const session = sessionStore.current;
  // `sessionId` says which session the player was made for
  const [contextValue, setContextValue] = useState<
    ILivePlayerContext & { sessionId?: string }
  >(defaultContextValue as any);
  const [fullView, setFullView] = useState(false);
  const openedFromMultiview = query?.get('multi') === 'true';
  const usedSession = isMultiview ? customSession! : session;
  const location = useLocation();

  useEffect(() => {
    const { sessionId } = usedSession;
    if (!sessionId) return;
    const projectId = projectsStore.getSiteId().siteId;
    console.debug('creating live player for', sessionId);
    const sessionWithAgentData = {
      ...usedSession,
      agentInfo: {
        email: userEmail,
        name: userName,
      },
    };
    let player: ILivePlayerContext['player'] | undefined;
    let left = false;

    const initPlayer = (credentials = null) => {
      if (left) return;
      const [inst, store] = createLiveWebPlayer(
        sessionWithAgentData,
        credentials,
        userId,
        projectId,
        wrapPlayerStore,
        toast,
      );
      player = inst;
      setContextValue({ player, store, sessionId });
    };

    console.trace('Initializing live player');
    if (isEnterprise) {
      void sessionService
        .getAssistCredentials()
        .catch(() => {
          if (!left) {
            toast.error(
              t('Could not load the call servers. Calls may not connect.'),
              { toastId: 'assist-credentials' },
            );
          }
          return null;
        })
        .then(initPlayer);
    } else {
      initPlayer();
    }

    return () => {
      left = true;
      console.debug('cleaning live player for', sessionId);
      if (!isMultiview) audioContextManager.clear();
      player?.clean();
      setContextValue(defaultContextValue as any);
    };
  }, [usedSession.sessionId]);

  // LAYOUT (TODO: local layout state - useContext or something..)
  useEffect(() => {
    const queryParams = new URLSearchParams(window.location.search);
    if (
      queryParams.get('fullScreen') === 'true' ||
      (queryParams.has('fullView') && queryParams.get('fullView') === 'true') ||
      location.pathname.includes('multiview')
    ) {
      setFullView(true);
    }
  }, []);

  if (!contextValue.player) return null;

  return (
    <PlayerContext.Provider key={contextValue.sessionId} value={contextValue}>
      {fullView ? (
        <div
          className={styles.session}
          style={{
            height: isMultiview ? '100%' : undefined,
            width: isMultiview ? '100%' : undefined,
          }}
        >
          <PlayerBlock isMultiview={isMultiview} fullView={fullView} />
        </div>
      ) : (
        <LiveFrame isMultiview={openedFromMultiview}>
          <PlayerBlock isMultiview={isMultiview} fullView={fullView} />
        </LiveFrame>
      )}
    </PlayerContext.Provider>
  );
}

const LiveFrame = observer(
  ({
    isMultiview,
    children,
  }: {
    isMultiview?: boolean;
    children: React.ReactNode;
  }) => {
    const { store } = React.useContext(PlayerContext);
    const { width, height } = store.get();
    const back = useLiveBack(isMultiview);
    return (
      <div className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        <ReplayScreen
          back={back}
          lead={<ReplayLead width={width} height={height} />}
          actions={<LiveActions />}
        >
          {children}
        </ReplayScreen>
      </div>
    );
  },
);

export default withPermissions(
  ['ASSIST_LIVE', 'SERVICE_ASSIST_LIVE'],
  '',
  true,
  false,
)(withLocationHandlers()(observer(LivePlayer)));

import { observer } from 'mobx-react-lite';
import React from 'react';

import { NetworkPanelComp } from 'Components/shared/DevTools/NetworkPanel/NetworkPanelComp';

import spotPlayerStore from '../../spotPlayerStore';

function SpotNetwork({
  panelHeight,
  onClose,
}: {
  panelHeight: number;
  onClose: () => void;
}) {
  const list = spotPlayerStore.network;
  const { index } = spotPlayerStore.getHighlightedEvent(
    spotPlayerStore.time,
    list,
  );
  // the slice changes only when the index does, not on every tick
  const listNow = React.useMemo(() => list.slice(0, index), [list, index]);

  return (
    <NetworkPanelComp
      panelHeight={panelHeight}
      fetchList={list}
      fetchListNow={listNow}
      startedAt={spotPlayerStore.startTs}
      zoomEnabled={false}
      resourceList={[]}
      resourceListNow={[]}
      websocketList={[]}
      websocketListNow={[]}
      isSpot
      /* @ts-ignore */
      // rows carry ms, the store keeps seconds
      player={{ jump: (t) => spotPlayerStore.setTime(t / 1000) }}
      activeOutsideIndex={index}
      onClose={onClose}
    />
  );
}

export default observer(SpotNetwork);

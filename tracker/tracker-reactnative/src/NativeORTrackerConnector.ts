import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  start(
    projectKey: string,
    optionsDict: Object,
    projectUrl: string | null
  ): void;
  startSession(
    projectKey: string,
    optionsDict: Object,
    projectUrl: string | null
  ): void;
  stop(): void;
  getSessionID(): Promise<string>;
  setMetadata(key: string, value: string): void;
  event(name: string, object: string | null): void;
  setUserID(userID: string): void;
  userAnonymousID(userID: string): void;
  networkRequest(
    url: string,
    method: string,
    requestJSON: string,
    responseJSON: string,
    status: number,
    duration: number
  ): void;
  sendMessage(msgType: string, msg: string): void;
  analyticsTrack(
    name: string,
    propertiesJSON: string,
    sendImmediately: boolean
  ): void;
  analyticsIdentify(userID: string): void;
  analyticsReset(): void;
  analyticsRegister(propertiesJSON: string): void;
  analyticsRegisterOnce(propertiesJSON: string): void;
  analyticsUnregister(keysJSON: string): void;
  analyticsResetSuperProperties(): void;
  analyticsPeopleSet(propertiesJSON: string): void;
  analyticsPeopleSetOnce(propertiesJSON: string): void;
  analyticsPeopleIncrement(key: string, by: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('ORTrackerConnector');

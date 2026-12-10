import Openreplay

@objc(ORTrackerConnector)
public class ORTrackerConnector: NSObject {
    @objc public static func moduleName() -> String {
        return "ORTrackerConnector"
    }

    @objc public static func requiresMainQueueSetup() -> Bool {
        return true
    }

    @objc(start:optionsDict:projectUrl:)
    open func start(_ projectKey: String, optionsDict: NSDictionary, projectUrl: String?) {
        let options = OROptions(
          crashes: optionsDict["crashes"] as? Bool ?? true,
          analytics: optionsDict["analytics"] as? Bool ?? true,
          performances: optionsDict["performances"] as? Bool ?? true,
          logs: optionsDict["logs"] as? Bool ?? true,
          screen: optionsDict["screen"] as? Bool ?? true,
          screenshotBatchSize: .normal,
          wifiOnly: optionsDict["wifiOnly"] as? Bool ?? true,
          debugLogs: optionsDict["debugLogs"] as? Bool ?? false,
          debugImages: false
        )
        Openreplay.shared.serverURL = projectUrl ?? "https://api.openreplay.com/ingest"
        Openreplay.shared.useTouchSwizzle()
        Openreplay.shared.start(projectKey: projectKey, options: options)
        print("Starting for \(options) \(projectKey) \(projectUrl ?? "no url")")
    }

    @objc open func stop() {
        Openreplay.shared.stop()
    }

    @objc(startSession:optionsDict:projectUrl:)
    open func startSession(_ projectKey: String, optionsDict: NSDictionary, projectUrl: String?) {
        let options = OROptions(
          crashes: optionsDict["crashes"] as? Bool ?? true,
          analytics: optionsDict["analytics"] as? Bool ?? true,
          performances: optionsDict["performances"] as? Bool ?? true,
          logs: optionsDict["logs"] as? Bool ?? true,
          screen: optionsDict["screen"] as? Bool ?? true,
          wifiOnly: false,
          debugLogs: optionsDict["debugLogs"] as? Bool ?? false,
          debugImages: false
        )
        Openreplay.shared.serverURL = projectUrl ?? "https://api.openreplay.com/ingest"
        Openreplay.shared.useTouchSwizzle()
        // startSession() doesn't keep them; the session analytics.reset() starts and resume() read them.
        Openreplay.shared.options = options
        Openreplay.shared.startSession(projectKey: projectKey, options: options)
        print("Starting for \(options) \(projectKey) \(projectUrl ?? "no url")")
    }

    @objc(setMetadata:value:)
    open func setMetadata(_ key: String, value: String) {
        Openreplay.shared.setMetadata(key: key, value: value)
    }

    @objc(event:object:)
    open func event(_ name: String, object: String?) {
        Openreplay.shared.eventStr(name: name, payload: object)
    }


    @objc(setUserID:)
    open func setUserID(_ userID: String) {
        Openreplay.shared.setUserID(userID)
    }

    @objc(userAnonymousID:)
    open func userAnonymousID(_ userID: String) {
        Openreplay.shared.userAnonymousID(userID)
    }

    @objc(networkRequest:method:requestJSON:responseJSON:status:duration:)
    open func networkRequest(_ url: String, method: String, requestJSON: String, responseJSON: String, status: NSNumber, duration: NSNumber) {
        Openreplay.shared.networkRequest(url: url, method: method, requestJSON: requestJSON, responseJSON: responseJSON, status: Int(truncating: status), duration: UInt64(truncating: duration))
    }

    @objc(getSessionID:rejecter:)
    open func getSessionID(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        let sessionID = Openreplay.shared.getSessionID()
        resolve(sessionID)
    }

    @objc(sendMessage:msg:)
    open func sendMessage(_ msgType: String, msg: String) {
        Openreplay.shared.sendMessage(msgType, msg)
    }

    // MARK: Product analytics; properties come as JSON from src/analytics.ts

    @objc(analyticsTrack:propertiesJSON:sendImmediately:)
    open func analyticsTrack(_ name: String, propertiesJSON: String, sendImmediately: Bool) {
        Openreplay.shared.analytics.track(name, properties: jsonObject(propertiesJSON), sendImmediately: sendImmediately)
    }

    @objc(analyticsIdentify:)
    open func analyticsIdentify(_ userID: String) {
        Openreplay.shared.analytics.identify(userID)
    }

    @objc open func analyticsReset() {
        Openreplay.shared.analytics.reset()
    }

    @objc(analyticsRegister:)
    open func analyticsRegister(_ propertiesJSON: String) {
        Openreplay.shared.analytics.events.register(jsonObject(propertiesJSON))
    }

    @objc(analyticsRegisterOnce:)
    open func analyticsRegisterOnce(_ propertiesJSON: String) {
        Openreplay.shared.analytics.events.registerOnce(jsonObject(propertiesJSON))
    }

    @objc(analyticsUnregister:)
    open func analyticsUnregister(_ keysJSON: String) {
        let keys = (try? JSONSerialization.jsonObject(with: Data(keysJSON.utf8))) as? [String] ?? []
        Openreplay.shared.analytics.events.unregister(keys)
    }

    @objc open func analyticsResetSuperProperties() {
        Openreplay.shared.analytics.events.reset()
    }

    @objc(analyticsPeopleSet:)
    open func analyticsPeopleSet(_ propertiesJSON: String) {
        Openreplay.shared.analytics.people.set(jsonObject(propertiesJSON))
    }

    @objc(analyticsPeopleSetOnce:)
    open func analyticsPeopleSetOnce(_ propertiesJSON: String) {
        Openreplay.shared.analytics.people.setOnce(jsonObject(propertiesJSON))
    }

    @objc(analyticsPeopleIncrement:by:)
    open func analyticsPeopleIncrement(_ key: String, by: NSNumber) {
        Openreplay.shared.analytics.people.increment(key, by: by.doubleValue)
    }

    private func jsonObject(_ json: String) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:]
    }
}

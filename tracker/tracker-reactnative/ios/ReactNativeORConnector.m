#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(ORTrackerConnector, NSObject)

RCT_EXTERN_METHOD(start:(NSString *)projectKey
           optionsDict:(NSDictionary *)optionsDict
             projectUrl:(NSString *)projectUrl)

RCT_EXTERN_METHOD(startSession:(NSString *)projectKey
                   optionsDict:(NSDictionary *)optionsDict
                     projectUrl:(NSString *)projectUrl)

RCT_EXTERN_METHOD(stop)

RCT_EXTERN_METHOD(getSessionID:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setMetadata:(NSString *)key value:(NSString *)value)

RCT_EXTERN_METHOD(event:(NSString *)name object:(NSString *)object)

RCT_EXTERN_METHOD(setUserID:(NSString *)userID)

RCT_EXTERN_METHOD(userAnonymousID:(NSString *)userID)

RCT_EXTERN_METHOD(sendMessage:(NSString *)msgType msg:(NSString *)msg)

RCT_EXTERN_METHOD(analyticsTrack:(NSString *)name
                  propertiesJSON:(NSString *)propertiesJSON
                 sendImmediately:(BOOL)sendImmediately)

RCT_EXTERN_METHOD(analyticsIdentify:(NSString *)userID)

RCT_EXTERN_METHOD(analyticsReset)

RCT_EXTERN_METHOD(analyticsRegister:(NSString *)propertiesJSON)

RCT_EXTERN_METHOD(analyticsRegisterOnce:(NSString *)propertiesJSON)

RCT_EXTERN_METHOD(analyticsUnregister:(NSString *)keysJSON)

RCT_EXTERN_METHOD(analyticsResetSuperProperties)

RCT_EXTERN_METHOD(analyticsPeopleSet:(NSString *)propertiesJSON)

RCT_EXTERN_METHOD(analyticsPeopleSetOnce:(NSString *)propertiesJSON)

RCT_EXTERN_METHOD(analyticsPeopleIncrement:(NSString *)key by:(nonnull NSNumber *)by)

RCT_EXTERN_METHOD(networkRequest:(NSString *)url
                           method:(NSString *)method
                      requestJSON:(NSString *)requestJSON
                     responseJSON:(NSString *)responseJSON
                           status:(nonnull NSNumber *)status
                         duration:(nonnull NSNumber *)duration)

@end

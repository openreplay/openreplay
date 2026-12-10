package com.openreplay.reactnative

import android.app.Activity
import com.facebook.react.bridge.*
import com.openreplay.tracker.OpenReplay
import com.openreplay.tracker.models.OROptions
import com.openreplay.tracker.models.RecordingFrequency
import com.openreplay.tracker.models.RecordingQuality
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import kotlin.math.abs

class ReactNativeModule(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String {
    return NAME
  }

  companion object {
    const val NAME = "ORTrackerConnector"
  }

  private fun getBooleanOrDefault(map: ReadableMap, key: String, default: Boolean): Boolean {
    return if (map.hasKey(key)) map.getBoolean(key) else default
  }

  private fun getIntOrDefault(map: ReadableMap, key: String, default: Int): Int {
    return if (map.hasKey(key)) map.getInt(key) else default
  }

  private fun getStringOrDefault(map: ReadableMap, key: String, default: String): String {
    return if (map.hasKey(key)) map.getString(key) ?: default else default
  }

  private fun parseRecordingFrequency(value: String): RecordingFrequency {
    return when (value.lowercase()) {
      "standard" -> RecordingFrequency.Standard
      "high" -> RecordingFrequency.High
      else -> RecordingFrequency.Low
    }
  }

  private fun parseRecordingQuality(value: String): RecordingQuality {
    return when (value.lowercase()) {
      "standard" -> RecordingQuality.Standard
      "high" -> RecordingQuality.High
      else -> RecordingQuality.Low
    }
  }

  private fun safeGetCurrentActivity(): Activity? {
    return reactApplicationContext.currentActivity
  }

  @ReactMethod
  fun startSession(
    projectKey: String,
    optionsMap: ReadableMap,
    projectUrl: String?,
    promise: Promise
  ) {
    val serverURL = projectUrl ?: "https://api.openreplay.com/ingest"
    val options = OROptions(
      crashes = getBooleanOrDefault(optionsMap, "crashes", true),
      analytics = getBooleanOrDefault(optionsMap, "analytics", true),
      performances = getBooleanOrDefault(optionsMap, "performances", true),
      logs = getBooleanOrDefault(optionsMap, "logs", false),
      screen = getBooleanOrDefault(optionsMap, "screen", true),
      debugLogs = getBooleanOrDefault(optionsMap, "debugLogs", false),
      debugImages = getBooleanOrDefault(optionsMap, "debugImages", false),
      wifiOnly = getBooleanOrDefault(optionsMap, "wifiOnly", true),
      fps = getIntOrDefault(optionsMap, "fps", 1),
      screenshotFrequency = parseRecordingFrequency(getStringOrDefault(optionsMap, "screenshotFrequency", "low")),
      screenshotQuality = parseRecordingQuality(getStringOrDefault(optionsMap, "screenshotQuality", "low")),
    )

    val activity = safeGetCurrentActivity()
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "No current activity available")
      return
    }

    OpenReplay.serverURL = serverURL

    OpenReplay.start(activity, projectKey, options, onStarted = {
      reactApplicationContext.runOnNativeModulesQueueThread {
        promise.resolve("OpenReplay Started")
      }
    })
  }

  @ReactMethod
  fun stop() {
    OpenReplay.stop()
  }


  @ReactMethod
  fun setMetadata(key: String, value: String) {
    OpenReplay.setMetadata(key, value)
  }

  @ReactMethod
  fun event(name: String, obj: String?) {
    OpenReplay.event(name, obj)
  }

  @ReactMethod
  fun setUserID(userID: String) {
    OpenReplay.setUserID(userID)
  }

  @ReactMethod
  fun userAnonymousID(userID: String) {
    OpenReplay.userAnonymousID(userID)
  }

  @ReactMethod
  fun getSessionID(promise: Promise) {
    try {
      val sessionId = OpenReplay.getSessionID()
      promise.resolve(sessionId)
    } catch (e: Exception) {
      promise.reject("GET_SESSION_ID_ERROR", "Failed to retrieve session ID", e)
    }
  }

  @ReactMethod
  fun networkRequest(
    url: String,
    method: String,
    requestJSON: String,
    responseJSON: String,
    status: Int,
    duration: Double
  ) {
    val durationULong: ULong = maxOf(0L, duration.toLong()).toULong()

    OpenReplay.networkRequest(
      url = url,
      method = method,
      requestJSON = requestJSON,
      responseJSON = responseJSON,
      status = status,
      duration = durationULong
    )
  }

  @ReactMethod
  fun sendMessage(type: String, message: String) {
    OpenReplay.sendMessage(type, message)
  }

  // Product analytics; properties come as JSON from src/analytics.ts

  @ReactMethod
  fun analyticsTrack(name: String, propertiesJSON: String, sendImmediately: Boolean) {
    OpenReplay.analytics.track(name, jsonToMap(propertiesJSON), sendImmediately)
  }

  @ReactMethod
  fun analyticsIdentify(userID: String) {
    OpenReplay.analytics.identify(userID)
  }

  @ReactMethod
  fun analyticsReset() {
    OpenReplay.analytics.reset()
  }

  @ReactMethod
  fun analyticsRegister(propertiesJSON: String) {
    OpenReplay.analytics.events.register(jsonToMap(propertiesJSON))
  }

  @ReactMethod
  fun analyticsRegisterOnce(propertiesJSON: String) {
    OpenReplay.analytics.events.registerOnce(jsonToMap(propertiesJSON))
  }

  @ReactMethod
  fun analyticsUnregister(keysJSON: String) {
    val keys = try {
      val array = JSONArray(keysJSON)
      (0 until array.length()).mapNotNull { array.optString(it, null) }
    } catch (e: JSONException) {
      emptyList()
    }
    OpenReplay.analytics.events.unregister(keys)
  }

  @ReactMethod
  fun analyticsResetSuperProperties() {
    OpenReplay.analytics.events.reset()
  }

  @ReactMethod
  fun analyticsPeopleSet(propertiesJSON: String) {
    OpenReplay.analytics.people.set(jsonToMap(propertiesJSON))
  }

  @ReactMethod
  fun analyticsPeopleSetOnce(propertiesJSON: String) {
    OpenReplay.analytics.people.setOnce(jsonToMap(propertiesJSON))
  }

  @ReactMethod
  fun analyticsPeopleIncrement(key: String, by: Double) {
    // JS numbers arrive as doubles; whole ones go out as integers
    val value: Number = if (by % 1.0 == 0.0 && abs(by) < 1e15) by.toLong() else by
    OpenReplay.analytics.people.increment(key, value)
  }

  @Suppress("UNCHECKED_CAST")
  private fun jsonToMap(json: String): Map<String, Any?> = try {
    jsonValue(JSONObject(json)) as Map<String, Any?>
  } catch (e: JSONException) {
    emptyMap()
  }

  private fun jsonValue(value: Any?): Any? = when (value) {
    null, JSONObject.NULL -> null
    is JSONObject -> value.keys().asSequence().associateWith { jsonValue(value.opt(it)) }
    is JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
    else -> value
  }
}

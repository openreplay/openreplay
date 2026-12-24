import createNetworkProxy from "@openreplay/network-proxy";
import type { INetworkMessage } from "@openreplay/network-proxy";
import {
  capBody,
  filterBody,
  filterHeaders,
  getTopWindow,
  getNetworkRequestType,
  tryFilterUrl,
} from "./networkTrackingUtils";
import type { SpotNetworkRequest } from "./networkTrackingUtils";
import { pageMessages } from "~/utils/pageMessages";

let restoreNetwork: (() => void) | undefined;

export function startNetwork() {
  restoreNetwork?.();
  restoreNetwork = createNetworkProxy(getTopWindow(), {
    // webRequest has all there is to know about a beacon
    modules: { beacon: false },
    sendMessage: (msg) => {
      const event = createSpotNetworkRequest(msg);
      window.postMessage(
        { type: pageMessages.injected.bumpNetwork, event },
        "*",
      );
    },
    isServiceUrl: (url) =>
      url.includes("/spot/") || url.includes(".mob?") || url.includes(".mobe?"),
  });
}

function getBody(req: { body?: string | Record<string, any> }): string {
  let body;

  if (req.body) {
    try {
      body = req.body;
    } catch (e) {
      body = "Error parsing body";
      console.error(e);
    }
  } else {
    body = "";
  }

  return body;
}

export function createSpotNetworkRequest(
  msg: INetworkMessage,
): SpotNetworkRequest {
  let request: Record<string, any> = {}
  let response: Record<string, any> = {};
  try {
    request = JSON.parse(msg.request);
  } catch (e) {
    console.error("Error parsing request", e);
  }
  try {
    response = JSON.parse(msg.response);
  } catch (e) {
    console.error("Error parsing response", e);
  }
  const reqHeaders = request.headers ?? {};
  const resHeaders = response.headers ?? {};
  const responseBodySize = msg.responseSize || 0;
  const reqSize = msg.request ? msg.request.length : 0;
  // the proxy puts the query here for a GET
  const body = msg.method === "GET" ? "" : filterBody(getBody(request));
  const responseBody = getBody(response);

  return {
    method: msg.method,
    type: getNetworkRequestType(msg.requestType, msg.url),
    body: capBody(body),
    responseBody: capBody(responseBody),
    requestHeaders: filterHeaders(reqHeaders),
    responseHeaders: filterHeaders(resHeaders),
    // msg.startTime counts from the page load
    time: Date.now() - msg.duration,
    timestamp: Date.now(),
    statusCode: msg.status || 0,
    error: undefined,
    url: tryFilterUrl(msg.url),
    fromCache: false,
    encodedBodySize: reqSize,
    responseBodySize,
    duration: msg.duration,
  };
}

export function stopNetwork() {
  restoreNetwork?.();
  restoreNetwork = undefined;
}

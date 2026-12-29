import type { WebRequest } from "webextension-polyfill";

// UI types used by NetworkPanelComp: xhr, js, css, img, media, other, websocket, graphql
export type NetworkRequestType = 'xhr' | 'js' | 'css' | 'img' | 'media' | 'other' | 'websocket' | 'graphql';

const extensionToType: Record<string, NetworkRequestType> = {
  js: 'js',
  mjs: 'js',
  jsx: 'js',
  ts: 'js',
  tsx: 'js',
  css: 'css',
  png: 'img',
  jpg: 'img',
  jpeg: 'img',
  gif: 'img',
  svg: 'img',
  webp: 'img',
  ico: 'img',
  avif: 'img',
  woff: 'other',
  woff2: 'other',
  ttf: 'other',
  eot: 'other',
  otf: 'other',
  mp4: 'media',
  webm: 'media',
  mp3: 'media',
  wav: 'media',
  ogg: 'media',
  m3u8: 'media',
};

export function getExtensionFromUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    const match = pathname.match(/\.([a-z0-9]+)(?:[?#]|$)/i);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Maps various request type sources to unified UI types.
 * Works with: webRequest API types, CDP types, and network-proxy types.
 */
export function getNetworkRequestType(sourceType: string, url: string): NetworkRequestType {
  const lowerType = sourceType.toLowerCase();
  const lowerUrl = url.toLowerCase();

  // WebSocket detection
  if (lowerType === 'websocket' || lowerUrl.startsWith('ws://') || lowerUrl.startsWith('wss://')) {
    return 'websocket';
  }

  // GraphQL detection
  if (lowerType === 'graphql' || lowerUrl.includes('/graphql') || lowerUrl.includes('/gql')) {
    return 'graphql';
  }

  // Check URL extension for resources (handles fetch-loaded resources)
  const ext = getExtensionFromUrl(url);
  if (ext && extensionToType[ext]) {
    return extensionToType[ext];
  }

  // Map source types (webRequest, CDP, network-proxy) to UI types
  switch (lowerType) {
    case 'script':
      return 'js';
    case 'stylesheet':
      return 'css';
    case 'image':
      return 'img';
    case 'media':
      return 'media';
    case 'font':
      return 'other';
    case 'fetch':
    case 'xhr':
    case 'xmlhttprequest':
      return 'xhr';
    default:
      return 'other';
  }
}
export type TrackedRequest = {
  statusCode: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
} & (
  | WebRequest.OnBeforeRequestDetailsType
  | WebRequest.OnBeforeSendHeadersDetailsType
  | WebRequest.OnCompletedDetailsType
  | WebRequest.OnErrorOccurredDetailsType
  | WebRequest.OnResponseStartedDetailsType
);

export function getTopWindow(): Window & typeof globalThis {
  let currentWindow: Window & typeof globalThis = window;
  try {
    while (currentWindow !== currentWindow.parent) {
      currentWindow = currentWindow.parent as Window & typeof globalThis;
    }
  } catch (e) {
    // currentWindow.parent threw on a cross-origin frame; currentWindow is the
    // topmost window we can reach.
  }
  return currentWindow;
}

export interface SpotNetworkRequest {
  encodedBodySize: number;
  responseBodySize: number;
  duration: number;
  method: TrackedRequest["method"];
  type: string;
  time: TrackedRequest["timeStamp"];
  statusCode: number;
  error?: string;
  url: TrackedRequest["url"];
  fromCache: boolean;
  body: string;
  responseBody: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  timestamp: number;
}

export const sensitiveParams = new Set([
  "password",
  "pass",
  "pwd",
  "mdp",
  "token",
  "bearer",
  "jwt",
  "api_key",
  "api-key",
  "apikey",
  "key",
  "secret",
  "id",
  "user",
  "userid",
  "email",
  "ssn",
  "name",
  "firstname",
  "lastname",
  "birthdate",
  "dob",
  "address",
  "zip",
  "zipcode",
  "x-api-key",
  "www-authenticate",
  "x-csrf-token",
  "x-requested-with",
  "x-forwarded-for",
  "x-real-ip",
  "cookie",
  "authorization",
  "auth",
  "proxy-authorization",
  "set-cookie",
  "account_key",
]);

export function filterHeaders(
  headers: Record<string, string> | { name: string; value: string }[],
) {
  const filteredHeaders: Record<string, string> = {};
  if (Array.isArray(headers)) {
    headers.forEach(({ name, value }) => {
      if (sensitiveParams.has(name.toLowerCase())) {
        filteredHeaders[name] = "******";
      } else {
        filteredHeaders[name] = value;
      }
    });
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (sensitiveParams.has(key.toLowerCase())) {
        filteredHeaders[key] = "******";
      } else {
        filteredHeaders[key] = value;
      }
    }
  }
  return filteredHeaders;
}

// "a=1&b=2", or "a=1,b=2" as the network proxy writes form data
const formField = /(^|[&,])([^=&,]+)=([\s\S]*?)(?=[&,][^=&,]+=|$)/g;

/** A name may be percent-encoded: "pass%77ord". */
function isSensitiveField(name: string): boolean {
  const decoded = new URLSearchParams(name).keys().next().value ?? "";
  return sensitiveParams.has(decoded.trim().toLowerCase());
}

// JSON or form data
export function filterBody(body: any): string {
  if (!body) {
    return body;
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  try {
    const parsedBody = JSON.parse(text);
    obscureSensitiveData(parsedBody);
    return JSON.stringify(parsedBody);
  } catch (e) {
    return text.replace(formField, (field, separator, key) =>
      isSensitiveField(key) ? `${separator}${key}=******` : field,
    );
  }
}

export function obscureSensitiveData(obj: Record<string, any> | any[]) {
  if (Array.isArray(obj)) {
    obj.forEach(obscureSensitiveData);
  } else if (obj && typeof obj === "object") {
    for (const key in obj) {
      if (Object.hasOwn(obj, key)) {
        if (sensitiveParams.has(key.toLowerCase())) {
          obj[key] = "******";
        } else if (obj[key] !== null && typeof obj[key] === "object") {
          obscureSensitiveData(obj[key]);
        }
      }
    }
  }
}

export function tryFilterUrl(url: string) {
  if (!url) return "";
  try {
    const urlObj = new URL(url);
    if (urlObj.searchParams) {
      for (const key of urlObj.searchParams.keys()) {
        if (sensitiveParams.has(key.toLowerCase())) {
          urlObj.searchParams.set(key, "******");
        }
      }
    }
    return urlObj.toString();
  } catch (e) {
    return url;
  }
}

const MAX_BODY_CHARS = 200_000;
/** Keeps the events well under the 64 MB an extension message can carry. */
const MAX_ALL_BODIES_CHARS = 5_000_000;
const CUT_NOTE = "... [truncated by Spot]";

/** Call it on masked bodies only: a cut JSON can't be parsed to be masked. */
export function capBody(body: string, max = MAX_BODY_CHARS): string {
  if (!body || body.length <= max) return body;
  return body.slice(0, Math.max(0, max - CUT_NOTE.length)) + CUT_NOTE;
}

/** The newest requests keep their bodies first: the bug is usually at the end. */
export function capBodies(requests: SpotNetworkRequest[]): SpotNetworkRequest[] {
  let left = MAX_ALL_BODIES_CHARS;
  const take = (body: string) => {
    const kept = capBody(body, Math.min(left, MAX_BODY_CHARS));
    left = Math.max(0, left - (kept?.length ?? 0));
    return kept;
  };
  return [...requests]
    .sort((a, b) => b.time - a.time)
    .map((r) => ({
      ...r,
      responseBody: take(r.responseBody),
      body: take(r.body),
    }))
    .reverse();
}

/** How far apart the two captures of one request may complete. */
const MERGE_WINDOW_MS = 2000;

export function mergeRequests(
  webTrackedRequests: SpotNetworkRequest[],
  proxyNetworkRequests: SpotNetworkRequest[],
): SpotNetworkRequest[] {
  const makeKey = (r: SpotNetworkRequest) =>
    `${r.method.toUpperCase()}::${tryFilterUrl(r.url)}`;
  const byKey = new Map<string, SpotNetworkRequest[]>();
  for (const proxyReq of proxyNetworkRequests) {
    const key = makeKey(proxyReq);
    const list = byKey.get(key);
    if (list) list.push(proxyReq);
    else byKey.set(key, [proxyReq]);
  }

  const takeNearest = (r: SpotNetworkRequest, within: number) => {
    const candidates = byKey.get(makeKey(r));
    let best = -1;
    let bestDiff = within;
    candidates?.forEach((c, i) => {
      const diff = Math.abs(c.timestamp - r.timestamp);
      if (diff <= bestDiff) {
        best = i;
        bestDiff = diff;
      }
    });
    return best >= 0 ? candidates!.splice(best, 1)[0] : undefined;
  };

  const isIngest = (r: SpotNetworkRequest) => r.url.includes("ingest/v1/web/i");
  const merged: SpotNetworkRequest[] = [];
  const unpaired: SpotNetworkRequest[] = [];
  for (const original of webTrackedRequests) {
    if (isIngest(original)) continue;
    const webReq = { ...original };
    const found = takeNearest(webReq, MERGE_WINDOW_MS);
    if (found) {
      // webRequest only gives us POST bodies
      webReq.body ||= found.body;
      if (
        found.responseBody &&
        found.responseBody.length > 0 &&
        found.responseBody !== "{}"
      ) {
        webReq.responseBody = found.responseBody;
        webReq.responseBodySize = found.responseBodySize;
        if (webReq.encodedBodySize < found.encodedBodySize) {
          webReq.encodedBodySize = found.encodedBodySize;
        }
      }
    } else {
      unpaired.push(webReq);
      webReq.responseBody = JSON.stringify({
        message: "Spot was unable to track this request's data",
      });
    }
    merged.push(webReq);
  }

  // these are in the list already, only too far apart in time to be paired
  unpaired.forEach((r) => takeNearest(r, Infinity));
  // the rest was answered by the site's service worker: webRequest never saw it
  for (const r of [...byKey.values()].flat()) {
    if (r.url.startsWith("http") && !isIngest(r)) merged.push(r);
  }

  return merged;
}

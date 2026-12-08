export function safeApiUrl(url: string) {
  let str = url;
  const urlObj = new URL(str);
  if (urlObj.hostname === 'app.openreplay.com') {
    urlObj.hostname = 'api.openreplay.com';
    str = urlObj.toString();
  }
  if (str.endsWith('/')) {
    str = str.slice(0, -1);
  }
  return str;
}

/** Where the web app lives for an ingest point (no trailing slash). */
export function webappUrl(ingestPoint: string) {
  const urlObj = new URL(ingestPoint);
  if (urlObj.hostname === 'api.openreplay.com') {
    urlObj.hostname = 'app.openreplay.com';
  }
  return urlObj.toString().replace(/\/+$/, '');
}

const decodeBase64 = (b64: string): Uint8Array => {
  // native and much faster where available (Chrome 140+)
  const native = (Uint8Array as any).fromBase64;
  if (typeof native === 'function') return native.call(Uint8Array, b64);
  const byteString = atob(b64);
  const bytes = new Uint8Array(byteString.length);
  for (let j = 0; j < byteString.length; j++) {
    bytes[j] = byteString.charCodeAt(j);
  }
  return bytes;
};

export const base64ToBlob = (
  base64OrParts: string | string[],
  mime = 'video/webm',
) => {
  const parts = Array.isArray(base64OrParts) ? base64OrParts : [base64OrParts];
  const byteArrays = parts.map((p) => {
    const idx = p.indexOf(',');
    return decodeBase64(idx >= 0 ? p.slice(idx + 1) : p);
  });
  return new Blob(byteArrays as BlobPart[], { type: mime });
};

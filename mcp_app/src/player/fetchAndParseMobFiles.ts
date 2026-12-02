import MobFileParser from '@openreplay/player/web/messages/MobFileParser';
import { fixMessageOrder } from '@openreplay/player/web/messages/messageOrder';
import { decryptSessionBytes } from '@openreplay/player/web/network/crypto';

type CallServerTool = (req: { name: string; arguments: Record<string, unknown> }) => Promise<any>;

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** `{ code, error }` payload returned by the server's fetch proxies. */
function readProxyError(text: string): { code?: string; error?: string } | null {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

class ProxyError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

// The server hands a file over in chunks (hosts cap the size of one tool
// result); read until it says there is no more.
async function readMobFile(
  url: string,
  callServerTool: CallServerTool,
  onBytes: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const result = await callServerTool({
      name: '_fetch_mob_file',
      arguments: { url, offset },
    });
    const text = result?.content?.[0]?.text;
    const chunk = text ? readProxyError(text) as any : null;
    if (!chunk || result.isError || typeof chunk.bytes !== 'string') {
      throw new ProxyError(`server proxy error - ${chunk?.error || text || 'empty response'}`, chunk?.code);
    }
    const bytes = base64ToUint8Array(chunk.bytes);
    parts.push(bytes);
    offset += bytes.length;
    onBytes(offset, chunk.totalBytes);
    if (!chunk.hasMore || bytes.length === 0) break;
  }
  const out = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export async function fetchAndParseMobFiles(
  fileUrls: string[],
  startTs: number,
  callServerTool: CallServerTool,
  fileKey?: string,
  trackerVersion?: string,
  /** 0..1 over all files; each file counts the same since sizes aren't known up front. */
  onProgress?: (fraction: number) => void,
): Promise<{ messages: any[]; error?: string; expired?: boolean }> {
  const errors: string[] = [];
  const allMessages: any[] = [];
  let successCount = 0;
  let expired = false;

  // Single parser instance across all batches — format detected from the
  // first file, reader state shared across continuation files (dom.mobs +
  // dom.mobe). Mirrors MessageLoader's per-session parser pipeline.
  const parser = new MobFileParser(startTs, { trackerVersion });

  for (let i = 0; i < fileUrls.length; i++) {
    const url = fileUrls[i];
    try {
      // Fetch via server proxy (sandbox CSP blocks direct fetch)
      let data = await readMobFile(url, callServerTool, (loaded, total) => {
        onProgress?.((i + (total > 0 ? loaded / total : 0)) / fileUrls.length);
      });
      // Instances with file encryption enabled hand back AES-CBC cyphertext;
      // the key travels with the replay metadata. MessageLoader wraps every
      // parser in the same decrypt step.
      if (fileKey) {
        data = await decryptSessionBytes(data, fileKey);
      }
      const batch = parser.feed(data);
      for (const msg of batch) {
        if ((msg.tp as number) === 9999) continue;
        allMessages.push(msg);
      }

      successCount++;
    } catch (err) {
      // Stale URLs: expired signatures, or a restarted server that no longer knows them.
      if (err instanceof ProxyError && (err.code === 'expired' || err.code === 'invalid_url')) expired = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      errors.push(`File ${i}: ${errMsg}`);
      continue;
    }
  }

  // Stale URLs on some files: playing the part that did load would be a
  // silently truncated replay, when fresh URLs fix all of it.
  if (successCount === 0 || (expired && errors.length > 0)) {
    return {
      messages: [],
      expired,
      error: `Failed to fetch mob files (${fileUrls.length} URLs). Errors: ${errors.join('; ') || 'unknown'}`,
    };
  }

  // Cross-batch ordering only; MobFileParser already ordered each batch.
  const sorted = fixMessageOrder(allMessages);
  return { messages: sorted };
}

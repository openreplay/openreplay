// Serves page/ on 127.0.0.1:8096. config.js comes from page/config.js,
// which e2e.sh writes for each run.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const root = new URL('./page/', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.map': 'application/json' };

http.createServer(async (req, res) => {
  const p = normalize(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  try {
    const body = await readFile(join(root, p));
    res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(8096, '127.0.0.1');

/* Dev-only static server. Injects dev/shim.js ahead of each page's module
   script so the extension UI renders in an ordinary tab. Not shipped. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
                '.json': 'application/json', '.png': 'image/png' };

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(ROOT, path === '/' ? '/dev/index.html' : path);
  try {
    let body = await readFile(file);
    if (extname(file) === '.html' && path.startsWith('/src/')) {
      body = Buffer.from(String(body).replace('</head>', '<script src="/dev/shim.js"></script></head>'));
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(8731, () => console.log('preview on http://localhost:8731'));

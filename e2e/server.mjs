import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const assets = new Map([
  ['/', join(root, 'e2e', 'harness.html')],
  ['/harness.js', join(root, 'e2e', 'harness.js')],
  ['/client.js', join(root, 'client.js')],
  ['/vendor/react.js', join(root, 'node_modules', 'react', 'umd', 'react.development.js')],
  ['/vendor/react-dom.js', join(root, 'node_modules', 'react-dom', 'umd', 'react-dom.development.js')],
]);
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (path === '/health') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ok');
    return;
  }
  const file = assets.get(path);
  if (!file || request.method !== 'GET') {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  try {
    const body = await readFile(file);
    const type = contentTypes[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream';
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
  } catch (error) {
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(error.message);
  }
});

server.listen(4178, '127.0.0.1');

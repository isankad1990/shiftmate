// Serves app/ over http://localhost:8800 for the end-to-end tests.
// localhost is a secure context, so IndexedDB, WebCrypto and the service worker behave
// the way they do on the real HTTPS site.
//
// Run directly (Playwright's webServer does) it serves app/ as it is on disk. Required as
// a module, start() also takes `overrides`: a map of path -> body that stands in for the
// file on disk. tests/e2e/pwa.spec.js uses it to publish a new js/version.js without
// touching the repo, which is what a release looks like to a tablet.
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'app');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

const typeOf = (file) => TYPES[path.extname(file)] || 'application/octet-stream';

/**
 * start({ port, overrides }) -> { port, origin, overrides, stop }
 *
 * `overrides` is live: a test can set or delete entries after the server is listening,
 * and the next request sees the change.
 */
function start(options) {
  const opts = Object.assign({ port: Number(process.env.APP_PORT || 8800), overrides: {} }, options);
  const overrides = opts.overrides;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');

    const send = (body, file) => {
      res.writeHead(200, {
        'Content-Type': typeOf(file),
        'Cache-Control': 'no-store',          // tests must always see the current files
      });
      res.end(body);
    };

    if (Object.prototype.hasOwnProperty.call(overrides, rel)) return send(overrides[rel], rel);

    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end('no');
      return;
    }
    fs.readFile(file, (err, body) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
        return;
      }
      send(body, file);
    });
  });

  return new Promise((resolve) => {
    server.listen(opts.port, '127.0.0.1', () => resolve({
      port: opts.port,
      origin: `http://localhost:${opts.port}`,
      overrides,
      stop: () => new Promise((done) => server.close(done)),
    }));
  });
}

module.exports = { start, ROOT };

if (require.main === module) {
  start().then((s) => console.log(`app on ${s.origin}`));
}

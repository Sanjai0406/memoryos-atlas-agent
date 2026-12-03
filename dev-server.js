'use strict';

/**
 * Local runner with no dependencies: serves /public and mounts the same
 * serverless handler that Netlify runs, so `npm run dev` and production behave
 * identically.
 *
 *   cp .env.example .env    # then paste your key into .env
 *   npm run dev             # http://localhost:8888
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// --- tiny .env loader (no dotenv dependency) --------------------------------
function loadEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnv();

const { handler } = require('./netlify/functions/api');

const PORT = Number(process.env.PORT || 8888);
const ROOT = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/api/')) {
    const raw = await readBody(req);
    const event = {
      httpMethod: req.method,
      path: url.pathname,
      headers: req.headers,
      queryStringParameters: Object.fromEntries(url.searchParams.entries()),
      body: raw || null,
      isBase64Encoded: false,
    };
    try {
      const out = await handler(event);
      res.writeHead(out.statusCode, out.headers);
      res.end(out.body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'LOCAL_HANDLER_CRASH', message: String(err && err.message) } }));
    }
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, () => {
  const configured = Boolean(process.env.MEMORYOS_API_KEY);
  console.log(`atlas-agent  →  http://localhost:${PORT}`);
  console.log(`memoryos     →  ${process.env.MEMORYOS_API_URL || 'https://api.memoryo.dev'}`);
  console.log(`api key      →  ${configured ? 'loaded from environment' : 'MISSING (set MEMORYOS_API_KEY in .env)'}`);
});

const fs = require('fs');
const http = require('http');
const path = require('path');

loadEnvFile(path.join(__dirname, '.env'));

const { main } = require('./main');

const port = Number(process.env.PORT || 8090);
const publicRoot = path.join(__dirname, 'public');
const courseRoot = process.env.COURSE_ROOT
  ? path.resolve(process.env.COURSE_ROOT)
  : path.resolve(__dirname, '..', 'Referencias', 'scorm-course');
const bodyLimit = 2 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.vtt': 'text/vtt; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.xml': 'application/xml',
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/scorm-runtime' || url.pathname.startsWith('/scorm-runtime/')) {
      await serveRuntime(req, res, url.pathname);
      return;
    }
    if (url.pathname === '/' || url.pathname === '/player.html' || url.pathname === '/scorm12-api.js') {
      const file = url.pathname === '/scorm12-api.js' ? 'scorm12-api.js' : 'player.html';
      serveFile(req, res, path.join(publicRoot, file));
      return;
    }
    if (url.pathname.startsWith('/course/')) {
      const relative = decodeURIComponent(url.pathname.slice('/course/'.length));
      const file = safeJoin(courseRoot, relative);
      if (!file) {
        res.writeHead(400).end('Bad path');
        return;
      }
      serveFile(req, res, file);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  } catch (error) {
    console.error(error && error.message ? error.message : error);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal error');
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Set PORT in .env to a free port.`);
    process.exit(1);
  }
  throw error;
});

server.listen(port, () => {
  console.log(`SCORM runtime at http://localhost:${port}/scorm-runtime`);
  console.log(`Player at http://localhost:${port}/player.html`);
  console.log(`Course files from ${courseRoot}`);
});

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 */
async function serveRuntime(req, res, pathname) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > bodyLimit) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'body_too_large', message: 'The commit is larger than 2 MB.' }));
      return;
    }
    chunks.push(chunk);
  }
  const result = await main({
    __ce_method: req.method,
    __ce_path: pathname,
    __ce_headers: req.headers,
    __ce_body: Buffer.concat(chunks).toString('utf8'),
  });
  const body = typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {});
  res.writeHead(result.statusCode || 200, result.headers || { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} filePath
 */
function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  if (stat.isDirectory()) {
    const index = path.join(filePath, 'index.html');
    if (fs.existsSync(index)) {
      serveFile(req, res, index);
      return;
    }
    res.writeHead(404).end('Not found');
    return;
  }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (range && stat.size > 0) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Number(match[2]) : stat.size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
      return;
    }
    const capped = Math.min(end, stat.size - 1);
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': capped - start + 1,
      'Content-Range': `bytes ${start}-${capped}/${stat.size}`,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath, { start, end: capped }).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  });
  fs.createReadStream(filePath).pipe(res);
}

/**
 * @param {string} root
 * @param {string} requestPath
 * @returns {string | null}
 */
function safeJoin(root, requestPath) {
  if (requestPath.includes('\0')) return null;
  const relative = requestPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!relative || relative.split('/').some((part) => part === '..')) return null;
  const base = path.resolve(root);
  const target = path.resolve(base, ...relative.split('/').filter(Boolean));
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (target !== base && !target.startsWith(prefix)) return null;
  return target;
}

/**
 * @param {string} file
 */
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value;
  }
}

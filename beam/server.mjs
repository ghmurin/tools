import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8765);
const AUTO_EXIT = process.argv.includes('--auto-exit') || process.env.BEAM_AUTO_EXIT === '1';
const AUTO_EXIT_DELAY_MS = 3000;
const STORAGE_DIR = process.env.BEAM_DIR || path.join(os.homedir(), 'Downloads', 'Beam');
const HISTORY_FILE = path.join(STORAGE_DIR, '.beam-history.json');
const HOST_DISPLAY_NAME = os.hostname().replace(/\.local$/i, '') || '本机电脑';

fs.mkdirSync(STORAGE_DIR, { recursive: true });

// ================= HELPERS =================
function getLanIp() {
  const nets = os.networkInterfaces();
  const preferred = ['en0', 'en1', 'en2'];
  for (const name of preferred) {
    const list = nets[name] || [];
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

function getLocalHostName() {
  const raw = os.hostname().replace(/\.local$/i, '');
  return `${raw}.local`;
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
      if (Array.isArray(data)) return data;
    }
  } catch (err) {
    console.error('Failed to load history:', err.message);
  }
  return [];
}

let messages = loadHistory();

function saveHistory() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(messages, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save history:', err.message);
  }
}

function sanitizeFileName(name) {
  const base = path.basename(name || 'file').replace(/[\/\\?%*:|"<>]/g, '_').trim();
  return base || `file_${Date.now()}`;
}

function uniqueStoredName(originalName) {
  const safe = sanitizeFileName(originalName);
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length) || 'file';
  let candidate = safe;
  let counter = 1;
  while (fs.existsSync(path.join(STORAGE_DIR, candidate))) {
    candidate = `${stem}_${counter}${ext}`;
    counter++;
  }
  return candidate;
}

function guessMime(fileName, headerMime) {
  if (headerMime && headerMime !== 'application/octet-stream') return headerMime;
  const ext = path.extname(fileName).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
    '.heif': 'image/heif', '.svg': 'image/svg+xml', '.avif': 'image/avif',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.m4v': 'video/x-m4v', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
    '.wav': 'audio/wav', '.pdf': 'application/pdf', '.zip': 'application/zip',
    '.txt': 'text/plain; charset=utf-8', '.json': 'application/json',
    '.md': 'text/markdown; charset=utf-8'
  };
  return map[ext] || 'application/octet-stream';
}

function classifyKind(mime, fileName) {
  if (mime.startsWith('image/')) return 'photo';
  const ext = path.extname(fileName).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif'].includes(ext)) {
    return 'photo';
  }
  return 'file';
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// ================= SSE CLIENTS & DEVICES =================
const clients = new Map(); // id -> { res, device, ip, isHost, connectedAt }
let hostEverConnected = false;
let shutdownTimer = null;

function isLocalIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '' || ip === getLanIp();
}

function countHostClients() {
  let count = 0;
  for (const c of clients.values()) {
    if (c.isHost) count++;
  }
  return count;
}

function scheduleAutoExitCheck() {
  if (!AUTO_EXIT || !hostEverConnected) return;
  if (countHostClients() > 0) {
    if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
    return;
  }
  if (!shutdownTimer) {
    shutdownTimer = setTimeout(() => {
      if (countHostClients() === 0) {
        console.log('Mac web page closed. Shutting down Beam server cleanly...');
        for (const c of clients.values()) {
          try { c.res.end(); } catch {}
        }
        server.closeAllConnections?.();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 200);
      }
    }, AUTO_EXIT_DELAY_MS);
  }
}

function getOnlineDevices() {
  const seen = new Map();
  seen.set('__host__', { name: HOST_DISPLAY_NAME, role: '本机 · 服务端', kind: 'desktop', online: true });
  for (const c of clients.values()) {
    const key = `${c.device}|${c.ip}`;
    if (c.isHost || c.ip === '127.0.0.1' || c.ip === '::1') {
      continue;
    }
    if (!seen.has(key)) {
      const lower = c.device.toLowerCase();
      const kind = lower.includes('iphone') || lower.includes('android') || lower.includes('mobile')
        ? 'phone'
        : lower.includes('ipad') ? 'tablet' : 'desktop';
      seen.set(key, { name: c.device, role: `Wi-Fi · ${c.ip}`, kind, online: true });
    }
  }
  return Array.from(seen.values());
}

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const [id, client] of clients.entries()) {
    try {
      client.res.write(frame);
    } catch {
      clients.delete(id);
    }
  }
}

setInterval(() => {
  for (const [id, client] of clients.entries()) {
    try {
      client.res.write(': ping\n\n');
    } catch {
      clients.delete(id);
    }
  }
}, 25000).unref();

// ================= ICON & MANIFEST =================
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2299FF"/>
      <stop offset="100%" stop-color="#007AFF"/>
    </linearGradient>
  </defs>
  <rect width="180" height="180" rx="42" fill="url(#g)"/>
  <path d="M97 32L44 100h42l-7 48 57-68H94l3-48z" fill="#fff"/>
</svg>`;

// ================= HTTP SERVER =================
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // Static UI
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(ICON_SVG);
      return;
    }

    if (req.method === 'GET' && pathname === '/manifest.json') {
      sendJson(res, 200, {
        name: 'Beam 局域网传输助手',
        short_name: 'Beam',
        start_url: '/',
        display: 'standalone',
        background_color: '#E9EFF8',
        theme_color: '#007AFF',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
      });
      return;
    }

    // Server Info + Real QR SVG
    if (req.method === 'GET' && pathname === '/api/info') {
      const lanIp = getLanIp();
      const localHost = getLocalHostName();
      const lanUrl = `http://${lanIp}:${PORT}`;
      const localUrl = `http://${localHost}:${PORT}`;
      const qrSvg = await QRCode.toString(lanUrl, {
        type: 'svg',
        margin: 1,
        width: 180,
        color: { dark: '#1C1C1E', light: '#FFFFFF' }
      });
      sendJson(res, 200, {
        lanIp,
        localHost,
        hostDisplayName: HOST_DISPLAY_NAME,
        platform: process.platform,
        port: PORT,
        lanUrl,
        localUrl,
        storageDir: STORAGE_DIR,
        qrSvg,
        devices: getOnlineDevices()
      });
      return;
    }

    // List Messages
    if (req.method === 'GET' && pathname === '/api/messages') {
      sendJson(res, 200, { messages });
      return;
    }

    // SSE Stream
    if (req.method === 'GET' && pathname === '/api/events') {
      const device = (url.searchParams.get('device') || '未知设备').slice(0, 40);
      const clientId = (url.searchParams.get('clientId') || crypto.randomUUID()).slice(0, 64);
      const rawIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const isHost = url.searchParams.get('host') === '1' || isLocalIp(rawIp);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      clients.set(clientId, { res, device, ip: rawIp, isHost, connectedAt: Date.now() });
      if (isHost) {
        hostEverConnected = true;
        if (shutdownTimer) {
          clearTimeout(shutdownTimer);
          shutdownTimer = null;
        }
      }

      res.write(`event: devices\ndata: ${JSON.stringify(getOnlineDevices())}\n\n`);
      broadcast('devices', getOnlineDevices());

      req.on('close', () => {
        clients.delete(clientId);
        broadcast('devices', getOnlineDevices());
        scheduleAutoExitCheck();
      });
      return;
    }

    // Fast beacon when tab closes
    if (req.method === 'POST' && pathname === '/api/client-leave') {
      const clientId = (url.searchParams.get('clientId') || '').slice(0, 64);
      if (clientId && clients.has(clientId)) {
        const c = clients.get(clientId);
        clients.delete(clientId);
        try { c.res.end(); } catch {}
        broadcast('devices', getOnlineDevices());
        scheduleAutoExitCheck();
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // Send Text
    if (req.method === 'POST' && pathname === '/api/messages/text') {
      const body = await readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        sendJson(res, 400, { error: '内容不能为空' });
        return;
      }
      const device = typeof body.device === 'string' && body.device.trim()
        ? body.device.trim().slice(0, 40)
        : '未知设备';
      const msg = {
        id: crypto.randomUUID(),
        kind: 'text',
        text,
        device,
        createdAt: Date.now()
      };
      messages.push(msg);
      saveHistory();
      broadcast('message', msg);
      sendJson(res, 200, { message: msg });
      return;
    }

    // Streaming File / Photo Upload
    if (req.method === 'POST' && pathname === '/api/upload') {
      const start = Date.now();
      const rawName = req.headers['x-file-name']
        ? decodeURIComponent(String(req.headers['x-file-name']))
        : `file_${Date.now()}`;
      const device = req.headers['x-device']
        ? decodeURIComponent(String(req.headers['x-device'])).slice(0, 40)
        : '未知设备';
      const headerMime = String(req.headers['x-mime-type'] || 'application/octet-stream');

      const storedName = uniqueStoredName(rawName);
      const targetPath = path.join(STORAGE_DIR, storedName);
      const writeStream = fs.createWriteStream(targetPath);

      let bytes = 0;
      req.on('data', chunk => { bytes += chunk.length; });

      await new Promise((resolve, reject) => {
        req.pipe(writeStream);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        req.on('error', reject);
        req.on('aborted', () => {
          writeStream.destroy();
          fs.rmSync(targetPath, { force: true });
          reject(new Error('Upload aborted'));
        });
      });

      const elapsedMs = Math.max(1, Date.now() - start);
      const mime = guessMime(storedName, headerMime);
      const kind = classifyKind(mime, storedName);

      const msg = {
        id: crypto.randomUUID(),
        kind,
        fileName: sanitizeFileName(rawName),
        storedName,
        size: bytes,
        mime,
        elapsedMs,
        device,
        url: `/api/files/${encodeURIComponent(storedName)}`,
        createdAt: Date.now()
      };
      messages.push(msg);
      saveHistory();
      broadcast('message', msg);
      sendJson(res, 200, { message: msg });
      return;
    }

    // Serve / Download Uploaded Files (with HTTP Range support)
    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      const storedName = path.basename(decodeURIComponent(pathname.slice('/api/files/'.length)));
      const filePath = path.join(STORAGE_DIR, storedName);
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('File not found');
        return;
      }

      const stat = fs.statSync(filePath);
      const total = stat.size;
      const mime = guessMime(storedName);
      const forceDownload = url.searchParams.get('download') === '1';
      const headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=31536000, immutable'
      };
      if (forceDownload) {
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(storedName)}`;
      }

      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d*)-(\d*)/.exec(range);
        const start = match && match[1] ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
        if (start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        headers['Content-Length'] = total;
        res.writeHead(200, headers);
        fs.createReadStream(filePath).pipe(res);
      }
      return;
    }

    // Reveal in local file manager (localhost only, cross-platform)
    if (req.method === 'POST' && pathname.startsWith('/api/messages/') && pathname.endsWith('/reveal')) {
      const rawIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (rawIp !== '127.0.0.1' && rawIp !== '::1') {
        sendJson(res, 403, { error: '仅允许在本机打开文件夹' });
        return;
      }
      const id = pathname.slice('/api/messages/'.length, -'/reveal'.length);
      const msg = messages.find(m => m.id === id);
      if (!msg || !msg.storedName) {
        sendJson(res, 404, { error: '文件不存在' });
        return;
      }
      const filePath = path.join(STORAGE_DIR, msg.storedName);
      if (fs.existsSync(filePath)) {
        if (process.platform === 'darwin') {
          execFile('open', ['-R', filePath], () => {});
        } else if (process.platform === 'win32') {
          execFile('explorer', [`/select,${filePath}`], () => {});
        } else {
          execFile('xdg-open', [STORAGE_DIR], () => {});
        }
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Delete Message
    if (req.method === 'DELETE' && pathname.startsWith('/api/messages/')) {
      const id = pathname.slice('/api/messages/'.length);
      const idx = messages.findIndex(m => m.id === id);
      if (idx === -1) {
        sendJson(res, 404, { error: '记录不存在' });
        return;
      }
      const [removed] = messages.splice(idx, 1);
      if (removed.storedName) {
        const filePath = path.join(STORAGE_DIR, removed.storedName);
        fs.rmSync(filePath, { force: true });
      }
      saveHistory();
      broadcast('delete', { id });
      sendJson(res, 200, { ok: true });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error('[Beam Error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal Error' });
    }
  }
});

// Disable 5-minute default request timeout so very large LAN file uploads never abort
server.requestTimeout = 0;

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请改用其他端口启动，例如：PORT=8766 npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  const localHost = getLocalHostName();
  console.log(`Beam LAN Server running:`);
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  LAN IP:  http://${lanIp}:${PORT}`);
  console.log(`  Bonjour: http://${localHost}:${PORT}`);
  console.log(`  Storage: ${STORAGE_DIR}`);
});

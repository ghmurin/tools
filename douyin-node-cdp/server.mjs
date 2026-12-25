/**
 * Local HTTP server for Douyin Node CDP resolver.
 * Zero external dependencies — requires Node.js 22+ (built-in fetch & WebSocket).
 */

const major = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(major) || major < 22 || typeof globalThis.WebSocket !== 'function') {
  console.error(
    `[错误] 需要 Node.js 22.0.0 及以上版本（当前为 v${process.versions.node}）。请升级 Node.js 后重试。`
  );
  process.exit(1);
}

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CDP_URL,
  checkChromeStatus,
  getManagedState,
  launchManagedChrome,
  stopManagedChrome,
} from './cdp.mjs';
import { DEFAULT_DOWNLOAD_DIR, DownloadManager } from './downloader.mjs';
import { extractInputs, parseDouyin } from './resolver.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_PORT = Number(process.env.PORT || 8765);
const HOST = '127.0.0.1';
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const JOBS = new Map();
const DOWNLOADS = new DownloadManager();
let runningJobId = null;
let activePort = BASE_PORT;

function revealFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('文件不存在或已被移动');
  }
  if (process.platform === 'darwin') {
    spawn('open', ['-R', filePath], { stdio: 'ignore', detached: true }).unref();
  } else if (process.platform === 'win32') {
    spawn('explorer', [`/select,${filePath}`], { stdio: 'ignore', detached: true }).unref();
  } else {
    spawn('xdg-open', [path.dirname(filePath)], { stdio: 'ignore', detached: true }).unref();
  }
}

function sendJson(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 64000) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('输入过长'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('无效的 JSON 请求'));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedOrigin(req) {
  const host = req.headers.host || '';
  const origin = req.headers.origin || '';
  if (host !== `${HOST}:${activePort}` && host !== `localhost:${activePort}`) return false;
  return origin === '' || origin === `http://${host}`;
}

export function sanitizeCdpUrl(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    const managed = getManagedState();
    return managed.running ? managed.cdpUrl : DEFAULT_CDP_URL;
  }
  const u = new URL(raw.trim());
  const allowedProto =
    u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:';
  if (!allowedProto || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) {
    throw new Error('CDP 地址仅允许本机 127.0.0.1 或 localhost');
  }
  return u.protocol.startsWith('ws') ? u.href : u.origin;
}

function safeFilename(name) {
  return (
    String(name || 'douyin-media')
      .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
      .trim()
      .slice(0, 60) || 'douyin-media'
  );
}

function resolveDownloadTarget(job, urlObj) {
  const itemIdx = Number(urlObj.searchParams.get('item') || '0');
  const kind = urlObj.searchParams.get('kind') || 'original';
  const entry = job?.items?.[itemIdx];
  if (!entry || !entry.ok || !entry.data) return null;
  const data = entry.data;

  if (kind === 'image') {
    const imgIdx = Number(urlObj.searchParams.get('img') || '0');
    const img = data.images?.[imgIdx];
    const url = img?.urls?.[0];
    if (!url) return null;
    return {
      url,
      fallbackExt: 'jpg',
      fallbackName: `${data.video_id}-img-${imgIdx + 1}`,
      title: `${data.video_id}-图${imgIdx + 1}-${data.title}`,
    };
  }

  if (kind === 'music') {
    if (!data.music_url) return null;
    return {
      url: data.music_url,
      fallbackExt: 'mp3',
      fallbackName: `${data.video_id}-music`,
      title: `${data.video_id}-音频-${data.title}`,
    };
  }

  const track = kind === 'original' ? data.original?.track : data.highest;
  const url = track?.urls?.[0];
  if (!url) return null;
  return {
    url,
    fallbackExt: 'mp4',
    fallbackName: `${data.video_id}-${kind}`,
    title: `${data.video_id}-${kind === 'original' ? '原片' : '最高画质'}-${data.title}`,
  };
}

function extFromContentType(ctype, fallback) {
  const lower = String(ctype || '').toLowerCase();
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('mp4')) return 'mp4';
  return fallback;
}

async function handleDownload(req, res, urlObj) {
  const jobId = urlObj.searchParams.get('job') || '';
  const job = JOBS.get(jobId);
  if (!job || !job.items?.length) {
    return sendJson(res, 404, { error: '任务不存在或尚未完成' });
  }
  const target = resolveDownloadTarget(job, urlObj);
  if (!target) {
    return sendJson(res, 404, { error: '没有可下载的媒体地址' });
  }

  try {
    const upstreamHeaders = {
      Referer: 'https://www.douyin.com/',
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    const upstream = await fetch(target.url, { headers: upstreamHeaders });
    if ((!upstream.ok && upstream.status !== 206) || !upstream.body) {
      return sendJson(res, 502, { error: `上游下载失败：HTTP ${upstream.status}` });
    }

    const ctype = upstream.headers.get('content-type') || 'application/octet-stream';
    const ext = extFromContentType(ctype, target.fallbackExt);
    const base = safeFilename(target.title);
    const headers = {
      'Content-Type': ctype,
      'Content-Disposition': `attachment; filename="${target.fallbackName}.${ext}"; filename*=UTF-8''${encodeURIComponent(base + '.' + ext)}`,
      'Cache-Control': 'no-store',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
    };
    const len = upstream.headers.get('content-length');
    if (len) headers['Content-Length'] = len;
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) headers['Content-Range'] = contentRange;

    res.writeHead(upstream.status === 206 ? 206 : 200, headers);
    const stream = Readable.fromWeb(upstream.body);
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 502, { error: `下载流异常：${err.message}` });
    }
  }
}

async function runBatchJob(job, inputs, { cdpUrl, foreground }) {
  try {
    for (let i = 0; i < inputs.length; i++) {
      const raw = inputs[i];
      const prefix = inputs.length > 1 ? `[${i + 1}/${inputs.length}] ` : '';
      try {
        const data = await parseDouyin(raw, {
          cdpUrl,
          foreground,
          emit: (msg) => {
            job.message = prefix + msg;
          },
        });
        job.items.push({ index: i, input: raw, ok: true, data });
      } catch (err) {
        job.items.push({ index: i, input: raw, ok: false, error: err?.message || String(err) });
      }
      job.completed = i + 1;
    }
    const succeeded = job.items.filter((x) => x.ok).length;
    const failed = job.items.length - succeeded;
    job.state = succeeded > 0 ? 'done' : 'error';
    job.message =
      inputs.length === 1
        ? succeeded === 1
          ? '解析完成'
          : job.items[0].error
        : `批量解析完成：成功 ${succeeded} 条${failed ? `，失败 ${failed} 条` : ''}`;
  } finally {
    if (runningJobId === job.id) runningJobId = null;
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${activePort}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET') {
      if (pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': INDEX_HTML.length,
          'Cache-Control': 'no-store',
        });
        return res.end(INDEX_HTML);
      }
      if (pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, node: process.version, port: activePort });
      }
      if (pathname === '/api/chrome/status') {
        try {
          const cdpUrl = sanitizeCdpUrl(urlObj.searchParams.get('cdp_url'));
          const status = await checkChromeStatus(cdpUrl);
          return sendJson(res, 200, status);
        } catch (err) {
          return sendJson(res, 400, { connected: false, message: err.message });
        }
      }
      if (pathname.startsWith('/api/jobs/')) {
        const id = pathname.slice('/api/jobs/'.length);
        const job = JOBS.get(id);
        return sendJson(res, job ? 200 : 404, job || { error: '任务不存在' });
      }
      if (pathname === '/api/download') {
        return handleDownload(req, res, urlObj);
      }
      if (pathname === '/api/downloads') {
        return sendJson(res, 200, { defaultDir: DEFAULT_DOWNLOAD_DIR, tasks: DOWNLOADS.list() });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'POST') {
      if (!isAllowedOrigin(req)) {
        return sendJson(res, 403, { error: '仅接受本地同源请求' });
      }

      if (pathname === '/api/chrome/launch-managed') {
        try {
          const info = await launchManagedChrome();
          return sendJson(res, 200, { ok: true, ...info });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/chrome/stop-managed') {
        stopManagedChrome();
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/downloads') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        try {
          let url = typeof body.url === 'string' ? body.url.trim() : '';
          let filename = typeof body.filename === 'string' ? body.filename.trim() : '';
          let fallbackExt = 'mp4';

          if (!url && body.jobId) {
            const job = JOBS.get(String(body.jobId));
            const fakeUrl = new URL('http://127.0.0.1/api/download');
            fakeUrl.searchParams.set('item', String(body.itemIndex ?? 0));
            fakeUrl.searchParams.set('kind', String(body.kind || 'original'));
            if (body.imgIndex !== undefined) fakeUrl.searchParams.set('img', String(body.imgIndex));
            const target = resolveDownloadTarget(job, fakeUrl);
            if (!target) {
              return sendJson(res, 404, { error: '没有找到对应的解析媒体地址' });
            }
            url = target.url;
            filename = filename || target.title;
            fallbackExt = target.fallbackExt;
          }

          if (!url) {
            return sendJson(res, 400, { error: '请提供要下载的直链 URL' });
          }
          const task = DOWNLOADS.start({
            url,
            filename,
            fallbackExt,
            dir: body.dir || DEFAULT_DOWNLOAD_DIR,
            concurrency: body.concurrency || 8,
          });
          return sendJson(res, 202, { ok: true, task });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (pathname.startsWith('/api/downloads/') && pathname.endsWith('/cancel')) {
        const id = pathname.slice('/api/downloads/'.length, -'/cancel'.length);
        const ok = DOWNLOADS.cancel(id);
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: '下载任务不存在' });
      }

      if (pathname.startsWith('/api/downloads/') && pathname.endsWith('/reveal')) {
        const id = pathname.slice('/api/downloads/'.length, -'/reveal'.length);
        const task = DOWNLOADS.get(id);
        if (!task) return sendJson(res, 404, { error: '下载任务不存在' });
        try {
          revealFile(task.filePath);
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (pathname === '/api/parse') {
        if (runningJobId) {
          return sendJson(res, 409, { error: '已有解析任务在运行，请稍候' });
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        const inputs = extractInputs(body.input);
        if (!inputs.length) {
          return sendJson(res, 400, { error: '没有识别到有效的抖音分享链接或作品 ID' });
        }
        if (inputs.length > 20) {
          return sendJson(res, 400, { error: '单次批量解析最多支持 20 条链接' });
        }
        let cdpUrl;
        try {
          cdpUrl = sanitizeCdpUrl(body.cdp_url);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }

        while (JOBS.size >= 20) {
          JOBS.delete(JOBS.keys().next().value);
        }
        const jobId = crypto.randomBytes(12).toString('hex');
        const job = {
          id: jobId,
          state: 'running',
          message: `准备解析（共 ${inputs.length} 条）…`,
          total: inputs.length,
          completed: 0,
          items: [],
        };
        JOBS.set(jobId, job);
        runningJobId = jobId;

        runBatchJob(job, inputs, { cdpUrl, foreground: body.foreground === true });
        return sendJson(res, 202, { job_id: jobId, total: inputs.length });
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  });
}

function listenWithFallback(server, startPort, maxTries = 20) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && port < startPort + maxTries) {
        port += 1;
        server.listen(port, HOST);
      } else {
        reject(err);
      }
    };
    server.on('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      activePort = port;
      resolve(port);
    });
    server.listen(port, HOST);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  listenWithFallback(server, BASE_PORT)
    .then((port) => {
      console.log(`Douyin Node CDP ready at http://${HOST}:${port}`);
      console.log(`Default Chrome CDP: ${DEFAULT_CDP_URL}`);
    })
    .catch((err) => {
      console.error('启动服务失败：', err.message);
      process.exit(1);
    });

  const cleanup = () => {
    stopManagedChrome();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

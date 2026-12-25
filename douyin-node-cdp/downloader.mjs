/**
 * High-speed multi-connection HTTP Range downloader (IDM-style).
 * Pure Node.js standard library — zero external dependencies.
 *
 * Strategy:
 *   1. Probe with `Range: bytes=0-0` to detect total size and 206 Range support.
 *   2. Split into dynamic chunks (2 MB - 4 MB) pulled by N concurrent workers (default 8).
 *   3. Write each chunk directly to its exact file offset in a `.part` file (no temp-file merge, low RAM).
 *   4. Per-chunk automatic retry (up to 3 times) + AbortController cancellation + rolling speed & ETA.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
export const DEFAULT_DOWNLOAD_DIR = path.join(os.homedir(), 'Downloads', 'douyin-downloads');

export function sanitizeFilename(name, fallback = 'douyin-media') {
  const cleaned = String(name || fallback)
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

export function extFromContentType(ctype, fallback = 'mp4') {
  const lower = String(ctype || '').toLowerCase();
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('mp4')) return 'mp4';
  return fallback;
}

export function buildChunks(totalBytes, chunkSizeBytes = 2 * 1024 * 1024) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return [];
  const chunks = [];
  let start = 0;
  let index = 0;
  while (start < totalBytes) {
    const end = Math.min(totalBytes - 1, start + chunkSizeBytes - 1);
    chunks.push({ index: index++, start, end, size: end - start + 1 });
    start = end + 1;
  }
  return chunks;
}

export function chooseChunkSize(totalBytes, concurrency) {
  // Aim for enough chunks to keep all workers busy while avoiding tiny HTTP overhead
  if (totalBytes <= 8 * 1024 * 1024) return Math.max(512 * 1024, Math.ceil(totalBytes / concurrency));
  if (totalBytes <= 100 * 1024 * 1024) return 2 * 1024 * 1024; // 2 MB
  return 4 * 1024 * 1024; // 4 MB for huge 100MB+ originals
}

function uniqueFilePath(dir, baseName, ext) {
  const cleanExt = ext.replace(/^\./, '');
  let candidate = path.join(dir, `${baseName}.${cleanExt}`);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${baseName} (${n++}).${cleanExt}`);
  }
  return candidate;
}

function defaultHeadersFor(url) {
  const headers = { 'User-Agent': DEFAULT_UA };
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes('douyin') || host.includes('zjcdn') || host.includes('byte')) {
      headers.Referer = 'https://www.douyin.com/';
    }
  } catch {
    // ignore
  }
  return headers;
}

async function probeDownload(url, headers, signal) {
  const res = await fetch(url, {
    headers: { ...headers, Range: 'bytes=0-0' },
    signal,
  });
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const contentRange = res.headers.get('content-range') || '';
  const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase();
  const status = res.status;
  await res.body?.cancel();

  if (status === 206 && contentRange.includes('/')) {
    const total = Number(contentRange.split('/').pop());
    if (Number.isFinite(total) && total > 0) {
      return { supportsRange: true, totalBytes: total, contentType };
    }
  }
  if (status >= 200 && status < 300) {
    const len = Number(res.headers.get('content-length') || 0);
    return {
      supportsRange: acceptRanges === 'bytes' && len > 0,
      totalBytes: Number.isFinite(len) && len > 0 ? len : 0,
      contentType,
    };
  }
  throw new Error(`探测失败：HTTP ${status}`);
}

export class DownloadManager {
  constructor() {
    this.tasks = new Map();
  }

  list() {
    return [...this.tasks.values()].map((t) => this._serialize(t)).reverse();
  }

  get(id) {
    const t = this.tasks.get(id);
    return t ? this._serialize(t) : null;
  }

  getRaw(id) {
    return this.tasks.get(id) || null;
  }

  _serialize(t) {
    const now = Date.now();
    // Compute rolling speed over the last ~1.5s
    const cutoff = now - 1500;
    while (t._samples.length > 1 && t._samples[0].t < cutoff) {
      t._samples.shift();
    }
    let speedBps = 0;
    if (t.state === 'running' && t._samples.length >= 2) {
      const first = t._samples[0];
      const last = t._samples[t._samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0.05) {
        speedBps = Math.max(0, Math.round((last.bytes - first.bytes) / dt));
      }
    } else if (t.state === 'done' && t.endedAt && t.startedAt) {
      const dt = Math.max(0.05, (t.endedAt - t.startedAt) / 1000);
      speedBps = Math.round(t.downloadedBytes / dt);
    }

    const remaining = t.totalBytes > 0 ? Math.max(0, t.totalBytes - t.downloadedBytes) : 0;
    const etaSeconds = speedBps > 0 && remaining > 0 ? Math.ceil(remaining / speedBps) : 0;
    const percent =
      t.totalBytes > 0 ? Math.min(100, Number(((t.downloadedBytes / t.totalBytes) * 100).toFixed(1))) : 0;

    return {
      id: t.id,
      url: t.url,
      filename: t.filename,
      filePath: t.filePath,
      dir: t.dir,
      state: t.state,
      error: t.error,
      concurrency: t.concurrency,
      activeWorkers: t.activeWorkers,
      multiThreaded: t.multiThreaded,
      totalBytes: t.totalBytes,
      downloadedBytes: t.downloadedBytes,
      percent,
      speedBps,
      etaSeconds,
      completedChunks: t.completedChunks,
      totalChunks: t.totalChunks,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
    };
  }

  start({ url, filename, fallbackExt = 'mp4', dir = DEFAULT_DOWNLOAD_DIR, concurrency = 8 }) {
    const parsedUrl = new URL(String(url || '').trim());
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('仅支持 http/https 下载链接');
    }

    const threads = Math.min(16, Math.max(1, Number(concurrency) || 8));
    const saveDir = path.resolve(String(dir || DEFAULT_DOWNLOAD_DIR).replace(/^~(?=\/|$)/, os.homedir()));
    const id = crypto.randomBytes(8).toString('hex');
    const controller = new AbortController();

    while (this.tasks.size >= 40) {
      const oldestKey = this.tasks.keys().next().value;
      const oldest = this.tasks.get(oldestKey);
      if (oldest && oldest.state !== 'running') {
        this.tasks.delete(oldestKey);
      } else {
        break;
      }
    }

    const task = {
      id,
      url: parsedUrl.href,
      rawName: filename || path.basename(parsedUrl.pathname) || 'download',
      fallbackExt,
      filename: sanitizeFilename(filename || 'download'),
      dir: saveDir,
      filePath: '',
      state: 'running',
      error: '',
      concurrency: threads,
      activeWorkers: 0,
      multiThreaded: false,
      totalBytes: 0,
      downloadedBytes: 0,
      completedChunks: 0,
      totalChunks: 0,
      startedAt: Date.now(),
      endedAt: 0,
      controller,
      _samples: [{ t: Date.now(), bytes: 0 }],
    };

    this.tasks.set(id, task);
    this._run(task).catch(() => {});
    return this._serialize(task);
  }

  cancel(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.state === 'running') {
      task.state = 'cancelled';
      task.error = '用户已取消下载';
      task.endedAt = Date.now();
      task.controller.abort();
    }
    return true;
  }

  _recordProgress(task, delta) {
    task.downloadedBytes += delta;
    const now = Date.now();
    const last = task._samples[task._samples.length - 1];
    if (!last || now - last.t >= 120) {
      task._samples.push({ t: now, bytes: task.downloadedBytes });
    }
  }

  async _run(task) {
    let fh = null;
    let partPath = '';
    try {
      await fsp.mkdir(task.dir, { recursive: true });
      const headers = defaultHeadersFor(task.url);
      const probe = await probeDownload(task.url, headers, task.controller.signal);

      const ext = extFromContentType(probe.contentType, task.fallbackExt);
      const base = sanitizeFilename(task.rawName.replace(/\.[a-z0-9]{2,5}$/i, ''), 'douyin-media');
      const finalPath = uniqueFilePath(task.dir, base, ext);
      partPath = `${finalPath}.part`;

      task.filename = path.basename(finalPath);
      task.filePath = finalPath;
      task.totalBytes = probe.totalBytes;

      fh = await fsp.open(partPath, 'w');

      if (probe.supportsRange && probe.totalBytes >= 1024 * 1024 && task.concurrency > 1) {
        task.multiThreaded = true;
        const chunkSize = chooseChunkSize(probe.totalBytes, task.concurrency);
        const queue = buildChunks(probe.totalBytes, chunkSize);
        task.totalChunks = queue.length;
        let nextIndex = 0;

        const worker = async () => {
          task.activeWorkers += 1;
          try {
            while (!task.controller.signal.aborted) {
              const idx = nextIndex++;
              if (idx >= queue.length) break;
              const chunk = queue[idx];
              await this._downloadChunkWithRetry(task, fh, headers, chunk);
              task.completedChunks += 1;
            }
          } finally {
            task.activeWorkers = Math.max(0, task.activeWorkers - 1);
          }
        };

        const workerCount = Math.min(task.concurrency, queue.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } else {
        // Single-stream fallback for small files or servers without Range support
        task.multiThreaded = false;
        task.totalChunks = 1;
        task.activeWorkers = 1;
        const res = await fetch(task.url, { headers, signal: task.controller.signal });
        if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
        let offset = 0;
        for await (const piece of res.body) {
          const buf = Buffer.from(piece);
          await fh.write(buf, 0, buf.length, offset);
          offset += buf.length;
          this._recordProgress(task, buf.length);
        }
        task.completedChunks = 1;
        task.activeWorkers = 0;
      }

      if (task.controller.signal.aborted) {
        throw new Error('cancelled');
      }

      await fh.close();
      fh = null;
      await fsp.rename(partPath, finalPath);
      partPath = '';
      task.state = 'done';
      task.endedAt = Date.now();
    } catch (err) {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // ignore
        }
      }
      if (partPath) {
        try {
          await fsp.unlink(partPath);
        } catch {
          // ignore
        }
      }
      if (task.state !== 'cancelled') {
        task.state = 'error';
        task.error = err?.message || String(err);
        task.endedAt = Date.now();
      }
    }
  }

  async _downloadChunkWithRetry(task, fh, headers, chunk, maxRetries = 3) {
    let lastErr;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let writtenInAttempt = 0;
      try {
        const res = await fetch(task.url, {
          headers: { ...headers, Range: `bytes=${chunk.start}-${chunk.end}` },
          signal: task.controller.signal,
        });
        if (res.status !== 206 && res.status !== 200) {
          throw new Error(`分片 ${chunk.index} 返回 HTTP ${res.status}`);
        }
        if (!res.body) throw new Error(`分片 ${chunk.index} 无响应体`);

        let offset = chunk.start;
        for await (const piece of res.body) {
          const buf = Buffer.from(piece);
          const remaining = chunk.end - offset + 1;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          if (slice.length > 0) {
            await fh.write(slice, 0, slice.length, offset);
            offset += slice.length;
            writtenInAttempt += slice.length;
            this._recordProgress(task, slice.length);
          }
          if (offset > chunk.end) break;
        }
        if (offset <= chunk.end) {
          throw new Error(`分片 ${chunk.index} 下载不完整`);
        }
        return;
      } catch (err) {
        if (writtenInAttempt > 0) {
          task.downloadedBytes = Math.max(0, task.downloadedBytes - writtenInAttempt);
        }
        if (task.controller.signal.aborted) throw err;
        lastErr = err;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw lastErr || new Error(`分片 ${chunk.index} 下载失败`);
  }
}

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DownloadManager, buildChunks, chooseChunkSize } from '../downloader.mjs';

test('buildChunks splits total size into contiguous non-overlapping ranges', () => {
  const chunks = buildChunks(10 * 1024 * 1024 + 123, 2 * 1024 * 1024);
  assert.equal(chunks.length, 6);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[0].end, 2 * 1024 * 1024 - 1);
  assert.equal(chunks[5].end, 10 * 1024 * 1024 + 122);
  const sum = chunks.reduce((acc, c) => acc + c.size, 0);
  assert.equal(sum, 10 * 1024 * 1024 + 123);
  assert.ok(chooseChunkSize(150 * 1024 * 1024, 8) === 4 * 1024 * 1024);
});

test('DownloadManager downloads a 6 MB file across 8 concurrent Range workers with exact SHA-256 match', async () => {
  const payload = crypto.randomBytes(6 * 1024 * 1024 + 777);
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

  let rangeRequests = 0;
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      rangeRequests++;
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length,
      });
      return res.end(slice);
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
    res.end(payload);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-dl-test-'));

  try {
    const dm = new DownloadManager();
    const started = dm.start({
      url: `http://127.0.0.1:${port}/huge-original.mp4`,
      filename: '测试原片-4K',
      dir: tmpDir,
      concurrency: 8,
    });

    let current = started;
    const deadline = Date.now() + 15000;
    while (current.state === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      current = dm.get(started.id);
    }

    assert.equal(current.state, 'done', `Expected done, got ${current.state}: ${current.error}`);
    assert.equal(current.multiThreaded, true);
    assert.ok(current.totalChunks >= 4, `Expected >= 4 chunks, got ${current.totalChunks}`);
    assert.ok(rangeRequests >= 5, `Expected probe + multi-chunk Range requests, got ${rangeRequests}`);
    assert.equal(current.downloadedBytes, payload.length);
    assert.ok(fs.existsSync(current.filePath));
    assert.equal(fs.existsSync(current.filePath + '.part'), false);

    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(current.filePath)).digest('hex');
    assert.equal(actualHash, expectedHash);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

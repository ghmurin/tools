import assert from 'node:assert/strict';
import test from 'node:test';

import { getActivePortCandidates, parseDevToolsActivePortContent } from '../cdp.mjs';
import { parseMp4Buffer } from '../mp4_probe.mjs';
import {
  cookieHeaderForUrl,
  embeddedData,
  extractInputs,
  findAweme,
  findId,
  normalizeImages,
  normalizeTracks,
  originalParams,
  recommendTrack,
  selectHighest,
  validShareUrl,
} from '../resolver.mjs';
import { sanitizeCdpUrl } from '../server.mjs';

function box(kind, body) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(kind, 4, 'latin1');
  return Buffer.concat([header, body]);
}

test('findId and validShareUrl parse Douyin inputs safely', () => {
  assert.equal(findId('7307825330654285092'), '7307825330654285092');
  assert.equal(findId('https://www.douyin.com/video/7307825330654285092?foo=1'), '7307825330654285092');
  assert.equal(findId('https://www.douyin.com/note/7307825330654285092'), '7307825330654285092');
  assert.equal(findId('https://www.douyin.com/discover?modal_id=7307825330654285092'), '7307825330654285092');
  assert.equal(validShareUrl('https://v.douyin.com/abc123/'), 'https://v.douyin.com/abc123/');
  assert.throws(() => validShareUrl('https://evil.example.com/video/1234567890123'));
});

test('extractInputs parses batch share texts, URLs, and standalone IDs without duplicates', () => {
  const raw = `
    复制打开抖音 https://v.douyin.com/aaa111/ 看看！
    https://www.douyin.com/video/7307825330654285092
    https://v.douyin.com/aaa111/
    7646720957369570146
    https://ignored.example.com/not-douyin
  `;
  const list = extractInputs(raw);
  assert.deepEqual(list, [
    'https://v.douyin.com/aaa111/',
    'https://www.douyin.com/video/7307825330654285092',
    '7646720957369570146',
  ]);
});

test('findAweme, normalizeTracks, selectHighest, and recommendTrack work together', () => {
  const payload = {
    other: { aweme_id: '9999999999999999999', video: {} },
    target: {
      aweme_id: '7307825330654285092',
      video: {
        bit_rate: [
          {
            gear_name: 'normal_720',
            bit_rate: 5000000,
            is_h265: 0,
            play_addr: { width: 720, height: 1280, data_size: 2000000, url_list: ['https://v1.douyinvod.com/a?file_id=1'] },
          },
          {
            gear_name: 'high_1080_low',
            bit_rate: 2500000,
            is_h265: 0,
            play_addr: { width: 1080, height: 1920, data_size: 3000000, url_list: ['https://v1.douyinvod.com/b?file_id=2'] },
          },
          {
            gear_name: 'high_1080_max',
            bit_rate: 4200000,
            is_h265: 1,
            play_addr: { width: 1080, height: 1920, data_size: 4600000, url_list: ['https://v1.douyinvod.com/c?file_id=3'] },
          },
        ],
      },
    },
  };
  const aweme = findAweme(payload, '7307825330654285092');
  assert.ok(aweme);
  const tracks = normalizeTracks(aweme);
  assert.equal(tracks.length, 3);
  const highest = selectHighest(tracks);
  assert.equal(highest.label, 'high_1080_max');
  assert.equal(highest.codec, 'H.265');

  // Lower-resolution original -> recommend highest
  assert.equal(
    recommendTrack(highest, { available: true, track: { width: 720, height: 1280, size_bytes: 9000000 } }),
    'highest'
  );
  // Same resolution but much larger original -> recommend original
  assert.equal(
    recommendTrack(highest, { available: true, track: { width: 1080, height: 1920, size_bytes: 25000000 } }),
    'original'
  );
  // Higher resolution original -> recommend original
  assert.equal(
    recommendTrack(highest, { available: true, track: { width: 2160, height: 3840, size_bytes: 20000000 } }),
    'original'
  );
});

test('normalizeImages extracts watermark-free image URLs preferring download_url_list', () => {
  const aweme = {
    aweme_id: '7307825330654285092',
    aweme_type: 68,
    images: [
      {
        width: 1440,
        height: 1920,
        download_url_list: ['https://p3.douyinpic.com/original-1.jpeg'],
        url_list: ['https://p3.douyinpic.com/preview-1.webp'],
      },
      {
        width: 1080,
        height: 1080,
        url_list: ['//p3.douyinpic.com/preview-2.webp'],
      },
    ],
  };
  assert.ok(findAweme({ data: aweme }, '7307825330654285092'));
  const imgs = normalizeImages(aweme);
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].urls[0], 'https://p3.douyinpic.com/original-1.jpeg');
  assert.equal(imgs[1].urls[0], 'https://p3.douyinpic.com/preview-2.webp');
});

test('originalParams sets ratio=default, PackSourceEnum_PUBLISH, and improve_bitrate=1', () => {
  const p1 = originalParams('v0300fg10000test', false, false);
  assert.equal(p1.get('ratio'), 'default');
  assert.equal(p1.get('source'), 'PackSourceEnum_PUBLISH');
  assert.equal(p1.get('improve_bitrate'), null);

  const p2 = originalParams('v0300fg10000test', true, true);
  assert.equal(p2.get('improve_bitrate'), '1');
  assert.equal(p2.get('ss_is_p_v_ss'), '1');
});

test('cookieHeaderForUrl scopes Douyin cookies away from CDN hosts', () => {
  const cookies = [
    { name: 'sessionid', value: 'secret', domain: '.douyin.com', path: '/', secure: true, expires: -1 },
    { name: 'expired', value: 'old', domain: '.douyin.com', path: '/', secure: true, expires: 1000 },
  ];
  assert.equal(cookieHeaderForUrl(cookies, 'https://www.douyin.com/aweme/v1/play/'), 'sessionid=secret');
  assert.equal(cookieHeaderForUrl(cookies, 'https://v26-web.douyinvod.com/video.mp4'), '');
});

test('embeddedData decodes RENDER_DATA JSON', () => {
  const encoded = encodeURIComponent(JSON.stringify({ aweme_id: '7307825330654285092' }));
  const html = `<html><script id="RENDER_DATA" type="application/json">${encoded}</script></html>`;
  const items = [...embeddedData(html)];
  assert.equal(items.length, 1);
  assert.equal(items[0].aweme_id, '7307825330654285092');
});

test('parseMp4Buffer extracts resolution, duration, and codec from moov atom', () => {
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(2160 << 16, tkhd.length - 8);
  tkhd.writeUInt32BE(3840 << 16, tkhd.length - 4);

  const mdhd = Buffer.alloc(24);
  mdhd[0] = 0;
  mdhd.writeUInt32BE(1000, 12);
  mdhd.writeUInt32BE(12500, 16);

  const stsd = Buffer.alloc(24);
  stsd.write('hvc1', 12, 'ascii');

  const moov = box(
    'moov',
    box(
      'trak',
      Buffer.concat([
        box('tkhd', tkhd),
        box('mdia', Buffer.concat([box('mdhd', mdhd), box('minf', box('stbl', box('stsd', stsd)))])),
      ])
    )
  );
  const fakeFile = Buffer.concat([Buffer.from('garbage-prefix'), moov]);
  const meta = parseMp4Buffer(fakeFile);
  assert.equal(meta.width, 2160);
  assert.equal(meta.height, 3840);
  assert.equal(meta.quality, '2160p');
  assert.equal(meta.codec, 'H.265');
  assert.equal(meta.duration_seconds, 12.5);
});

test('CDP cross-platform paths, DevToolsActivePort parser, and sanitizeCdpUrl', () => {
  const winPaths = getActivePortCandidates('win32', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }, 'C:\\Users\\demo');
  assert.ok(winPaths.some((p) => p.includes('Google') && p.includes('DevToolsActivePort')));
  assert.ok(winPaths.some((p) => p.includes('Edge')));

  const macPaths = getActivePortCandidates('darwin', {}, '/Users/demo');
  assert.ok(macPaths.some((p) => p.includes('Library/Application Support/Google/Chrome/DevToolsActivePort')));

  const parsed = parseDevToolsActivePortContent('9222\n/devtools/browser/abc-123\n');
  assert.equal(parsed.wsUrl, 'ws://127.0.0.1:9222/devtools/browser/abc-123');
  assert.equal(parseDevToolsActivePortContent('invalid'), null);

  assert.equal(sanitizeCdpUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.equal(
    sanitizeCdpUrl('ws://127.0.0.1:9222/devtools/browser/abc'),
    'ws://127.0.0.1:9222/devtools/browser/abc'
  );
  assert.throws(() => sanitizeCdpUrl('http://192.168.1.5:9222'));
});

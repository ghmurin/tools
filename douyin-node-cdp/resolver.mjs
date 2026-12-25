/**
 * Pure Node.js Douyin resolver.
 * Supports:
 *   - Videos: highest platform track + ratio=default / improve_bitrate=1 original candidate + smart recommendation
 *   - Image/Note posts (图文/图集): full-resolution watermark-free image extraction + background audio
 *   - Batch input: multiple links / share texts / IDs in one submission
 */

import { DEFAULT_CDP_URL, withChromeTab } from './cdp.mjs';
import { mp4Metadata } from './mp4_probe.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
export const SHARE_HOSTS = new Set([
  'douyin.com',
  'www.douyin.com',
  'v.douyin.com',
  'www.iesdouyin.com',
  'iesdouyin.com',
]);

export function validShareUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('请使用抖音分享链接或作品 ID。');
  }
  if (
    (u.protocol !== 'http:' && u.protocol !== 'https:') ||
    !SHARE_HOSTS.has(u.hostname) ||
    u.username ||
    u.password ||
    (u.port && u.port !== '80' && u.port !== '443')
  ) {
    throw new Error('请使用抖音分享链接或作品 ID。');
  }
  return u.href;
}

export function findId(value) {
  const trimmed = String(value || '').trim();
  if (/^\d{10,30}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/\/(?:video|note)\/(\d{10,30})|[?&](?:modal_id|aweme_id|item_id)=(\d{10,30})/);
  return m ? (m[1] || m[2]) : null;
}

/**
 * Extract one or more Douyin share URLs or standalone item IDs from user text (supports batch paste).
 */
export function extractInputs(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const results = [];
  const seen = new Set();

  const urlMatches = text.match(/https?:\/\/[^\s<>"\u201c\u201d]+/g) || [];
  for (const raw of urlMatches) {
    const cleaned = raw.replace(/[。，！!）),;]+$/, '');
    try {
      const valid = validShareUrl(cleaned);
      if (!seen.has(valid)) {
        seen.add(valid);
        results.push(valid);
      }
    } catch {
      // ignore non-douyin URLs in share copy
    }
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\d{10,30}$/.test(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      results.push(trimmed);
    }
  }

  if (results.length === 0) {
    const id = findId(text);
    if (id) results.push(id);
  }
  return results;
}

export async function resolveInput(value) {
  const trimmed = String(value || '').trim();
  const match = trimmed.match(/https?:\/\/[^\s<>"\u201c\u201d]+/);
  if (!match) {
    const id = findId(trimmed);
    if (id && trimmed === id) {
      return { videoId: id, canonical: `https://www.douyin.com/video/${id}` };
    }
    throw new Error('没有找到抖音链接，请粘贴完整分享文字或作品 ID。');
  }
  let current = validShareUrl(match[0].replace(/[。，！!）),;]+$/, ''));
  let videoId = findId(current);
  if (videoId) {
    const kind = current.includes('/note/') ? 'note' : 'video';
    return { videoId, canonical: `https://www.douyin.com/${kind}/${videoId}` };
  }

  for (let hop = 0; hop < 8; hop++) {
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(15000),
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = validShareUrl(new URL(loc, current).href);
      videoId = findId(current);
      if (videoId) {
        const kind = current.includes('/note/') ? 'note' : 'video';
        return { videoId, canonical: `https://www.douyin.com/${kind}/${videoId}` };
      }
      continue;
    }
    videoId = findId(res.url || current);
    break;
  }

  if (!videoId) {
    throw new Error('短链接跳转后没有作品 ID，可能已经失效。');
  }
  return { videoId, canonical: `https://www.douyin.com/video/${videoId}` };
}

export function findAweme(data, videoId) {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findAweme(item, videoId);
      if (found) return found;
    }
    return null;
  }
  const hasMedia =
    (data.video && typeof data.video === 'object') ||
    (Array.isArray(data.images) && data.images.length > 0);
  if (String(data.aweme_id || data.awemeId || '') === String(videoId) && hasMedia) {
    return data;
  }
  for (const val of Object.values(data)) {
    const found = findAweme(val, videoId);
    if (found) return found;
  }
  return null;
}

function unescapeHtml(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractLeadingJson(text) {
  const s = text.trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return null;
  try {
    return JSON.parse(s);
  } catch {
    const trimmed = s.replace(/;\s*$/, '');
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
}

export function* embeddedData(htmlSource) {
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(htmlSource)) !== null) {
    const attrs = m[1] || '';
    let content = unescapeHtml((m[2] || '').trim());
    if (attrs.includes('RENDER_DATA')) {
      try {
        content = decodeURIComponent(content);
      } catch {
        // ignore malformed percent sequences
      }
    }
    if (content.includes('_ROUTER_DATA')) {
      content = content.split('_ROUTER_DATA', 2)[1].replace(/^[\s=]+/, '');
    }
    const parsed = extractLeadingJson(content);
    if (parsed !== null) {
      yield parsed;
    }
  }
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function cleanUrlList(list) {
  return [...new Set(
    (list || [])
      .filter((u) => typeof u === 'string' && /^(https?:)?\/\//.test(u))
      .map((u) => (u.startsWith('//') ? `https:${u}` : u))
  )];
}

export function normalizeImages(aweme) {
  const rawImages = aweme?.images;
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const items = [];
  for (let i = 0; i < rawImages.length; i++) {
    const img = rawImages[i];
    if (!img || typeof img !== 'object') continue;
    // Prefer download_url_list (often lossless/watermark-free) then url_list
    const urls = cleanUrlList([
      ...(img.download_url_list || img.downloadUrlList || []),
      ...(img.url_list || img.urlList || []),
    ]);
    if (!urls.length) continue;
    const width = toNumber(img.width);
    const height = toNumber(img.height);
    const liveUrls = cleanUrlList(img.video?.play_addr?.url_list || img.video?.playAddr?.urlList || []);
    items.push({
      index: i,
      width,
      height,
      urls,
      live_video_url: liveUrls[0] || null,
    });
  }
  return items;
}

export function normalizeTracks(aweme) {
  const video = aweme?.video || {};
  const tracks = [];
  const seen = new Map();

  function urlIdentity(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const fileIds = u.searchParams.getAll('file_id').join(',');
      const videoIds = u.searchParams.getAll('video_id').join(',');
      return `${u.host}|${u.pathname}|${fileIds}|${videoIds}`;
    } catch {
      return rawUrl;
    }
  }

  function add(addr, meta, source, fallback = false) {
    if (!addr || typeof addr !== 'object') return;
    const urls = cleanUrlList(addr.url_list || addr.urlList);
    if (!urls.length) return;

    const width = toNumber(addr.width || meta.width);
    const height = toNumber(addr.height || meta.height);
    const bitrate = toNumber(meta.bit_rate || meta.bitRate);
    const h265 = meta.is_h265 ?? meta.isH265;
    let codec = h265 || source.includes('265') ? 'H.265' : (h265 !== undefined ? 'H.264' : '未知');
    if (source.includes('h264')) codec = 'H.264';

    const sig = `${urls.map(urlIdentity).sort().join('||')}#${width}x${height}`;
    if (seen.has(sig)) {
      const existing = seen.get(sig);
      if (!existing.bitrate) existing.bitrate = bitrate;
      if (existing.codec === '未知') existing.codec = codec;
      return;
    }

    const track = {
      label: String(meta.gear_name || meta.gearName || (fallback ? '默认播放' : '视频版本')),
      width,
      height,
      quality: width && height ? `${Math.min(width, height)}p` : '未知',
      bitrate,
      size_bytes: toNumber(addr.data_size || addr.dataSize),
      codec,
      source,
      urls,
      probe: null,
    };
    seen.set(sig, track);
    tracks.push(track);
  }

  for (const key of ['bit_rate', 'bitRate']) {
    for (const entry of video[key] || []) {
      if (entry && typeof entry === 'object') {
        add(entry.play_addr || entry.playAddr, entry, `video.${key}`);
      }
    }
  }
  for (const key of ['play_addr', 'play_addr_h264', 'play_addr_265', 'play_addr_256', 'playAddr']) {
    add(video[key], {}, `video.${key}`, true);
  }

  tracks.sort((a, b) => (b.width * b.height - a.width * a.height) || (b.bitrate - a.bitrate));
  return tracks;
}

export function selectHighest(tracks) {
  if (!tracks || !tracks.length) {
    throw new Error('没有可用的视频版本');
  }
  return tracks.reduce((best, cur) => {
    const bestPx = best.width * best.height;
    const curPx = cur.width * cur.height;
    if (curPx !== bestPx) return curPx > bestPx ? cur : best;
    return cur.bitrate > best.bitrate ? cur : best;
  });
}

/**
 * Decide which track to recommend for download: 'original' or 'highest'.
 * Prefers higher pixel count first; if equal (or original resolution unknown), prefers larger file size.
 */
export function recommendTrack(highest, original) {
  if (!original?.available || !original?.track) return 'highest';
  const o = original.track;
  const hPx = (highest.width || 0) * (highest.height || 0);
  const oPx = (o.width || 0) * (o.height || 0);
  if (oPx > 0 && hPx > 0) {
    if (oPx > hPx) return 'original';
    if (oPx < hPx) return 'highest';
  }
  if ((o.size_bytes || 0) > (highest.size_bytes || 0) * 1.05) {
    return 'original';
  }
  return 'highest';
}

export function originalParams(uri, improve = false, restricted = false) {
  const params = new URLSearchParams({
    video_id: String(uri),
    ratio: 'default',
    line: '0',
    is_play_url: '1',
    watermark: '0',
    source: 'PackSourceEnum_PUBLISH',
  });
  if (improve) params.set('improve_bitrate', '1');
  if (restricted) params.set('ss_is_p_v_ss', '1');
  return params;
}

export function cookieHeaderForUrl(cookies, targetUrl) {
  const u = new URL(targetUrl);
  const now = Date.now() / 1000;
  const matched = [];
  for (const c of cookies || []) {
    if (!c.name) continue;
    if (c.expires && c.expires !== -1 && c.expires < now) continue;
    if (c.secure && u.protocol !== 'https:') continue;
    const domain = String(c.domain || '').toLowerCase();
    const host = u.hostname.toLowerCase();
    const domainMatch = domain.startsWith('.')
      ? host === domain.slice(1) || host.endsWith(domain)
      : host === domain;
    if (!domainMatch) continue;
    const path = c.path || '/';
    if (!u.pathname.startsWith(path)) continue;
    matched.push(`${c.name}=${c.value}`);
  }
  return matched.join('; ');
}

export async function probeUrl(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.douyin.com/',
        Range: 'bytes=0-0',
      },
      signal: AbortSignal.timeout(8000),
    });
    const ctype = res.headers.get('content-type') || '';
    await res.body?.cancel();
    return {
      ok: (res.status === 200 || res.status === 206) && ctype.startsWith('video/'),
      status: res.status,
      content_type: ctype,
    };
  } catch (err) {
    return { ok: false, error: err?.name || 'Error' };
  }
}

export async function probeBrowserRequest(url, cookies, userAgent) {
  let current = url;
  try {
    for (let hop = 0; hop < 8; hop++) {
      const headers = {
        'User-Agent': userAgent || UA,
        Referer: 'https://www.douyin.com/',
        Range: 'bytes=0-0',
      };
      const cookieHeader = cookieHeaderForUrl(cookies, current);
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }
      const res = await fetch(current, {
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(12000),
      });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        current = new URL(loc, current).href;
        continue;
      }
      const contentRange = res.headers.get('content-range') || '';
      const rawSize = contentRange.includes('/')
        ? contentRange.split('/').pop()
        : res.headers.get('content-length');
      const contentType = res.headers.get('content-type') || '';
      await res.body?.cancel();
      return {
        status: res.status,
        url: current,
        content_type: contentType,
        size_bytes: toNumber(rawSize),
        transport: '浏览器实际请求 URL + HTTP Range',
      };
    }
    return { error: '重定向次数过多' };
  } catch (err) {
    return { error: err?.message || err?.name || 'Error' };
  }
}

async function checkAccount(page) {
  try {
    const data = await page.evaluate(`(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      try {
        const r = await fetch('/aweme/v1/web/user/profile/self/?aid=6383&device_platform=webapp', {
          credentials: 'include',
          signal: ctrl.signal,
        });
        return r.ok ? await r.json() : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })()`);
    const user = data && typeof data === 'object' ? data.user : null;
    if (user && ((user.uid && String(user.uid) !== '0') || user.sec_uid)) {
      return { authenticated: true, nickname: user.nickname || '' };
    }
  } catch {
    // ignore
  }
  return { authenticated: false, nickname: '' };
}

async function probeOriginal(page, aweme, highest, emit) {
  const video = aweme?.video || {};
  const uri = video?.play_addr?.uri || video?.vid;
  if (!uri) {
    return { available: false, message: '平台没有返回视频资源 ID，无法探测原片。', attempts: [] };
  }
  if (aweme?.is_paid_series || aweme?.series_info?.is_charge) {
    return { available: false, message: '付费内容跳过原片探测。', attempts: [] };
  }

  emit('已选择最高画质；正在复用本机 Chrome 探测原片候选…');
  const attempts = [];
  const ua = (await page.evaluate('navigator.userAgent').catch(() => UA)) || UA;
  const cookieRes = await page.send('Network.getCookies', {
    urls: ['https://www.douyin.com/', 'https://douyin.com/'],
  });
  const cookies = cookieRes?.cookies || [];

  for (const improve of [false, true]) {
    const query = originalParams(String(uri), improve, Boolean(video.is_need_set_cookie)).toString();
    const path = `/aweme/v1/play/?${query}`;
    const observed = [];

    const offReq = page.on('Network.requestWillBeSent', (params) => {
      const reqUrl = params?.request?.url;
      if (!reqUrl) return;
      try {
        const u = new URL(reqUrl);
        if (
          u.hostname === 'www.douyin.com' &&
          u.pathname === '/aweme/v1/play/' &&
          u.searchParams.get('video_id') === String(uri)
        ) {
          observed.push(reqUrl);
        }
      } catch {
        // ignore
      }
    });

    let result;
    try {
      result = await page.evaluate(`(async (path) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
          const r = await fetch(path, {
            credentials: 'include',
            headers: { Range: 'bytes=0-0' },
            signal: ctrl.signal,
          });
          const range = r.headers.get('content-range') || '';
          const total = range.includes('/') ? Number(range.split('/').pop()) : Number(r.headers.get('content-length') || 0);
          const out = { status: r.status, url: r.url, content_type: r.headers.get('content-type') || '', size_bytes: total };
          if (r.body) await r.body.cancel();
          return out;
        } catch (e) {
          return { error: e.name + ': ' + e.message };
        } finally {
          clearTimeout(timer);
        }
      })(${JSON.stringify(path)})`);
    } catch (err) {
      result = { error: err?.message || 'EvaluateError' };
    } finally {
      offReq();
    }

    if (!result?.size_bytes && observed.length > 0) {
      const pageErr = result?.error || '页面未提供可读取的视频响应';
      result = await probeBrowserRequest(observed[observed.length - 1], cookies, ua);
      result.page_fetch_error = pageErr;
    }

    result.mode = 'ratio=default' + (improve ? ' + improve_bitrate=1' : '');
    result.ok =
      (result.status === 200 || result.status === 206) &&
      String(result.content_type || '').startsWith('video/') &&
      toNumber(result.size_bytes) > 0;
    attempts.push(result);
  }

  const valid = attempts.filter((a) => a.ok);
  if (!valid.length) {
    return {
      available: false,
      message: '原片探测未通过。保留最高画质；可查看探测详情。',
      attempts,
    };
  }

  const best = valid.reduce((a, b) => (b.size_bytes > a.size_bytes ? b : a));
  emit('正在读取原片候选的 MP4 元数据，核对真实分辨率…');
  const metadata = await mp4Metadata(best.url);

  const originalTrack = {
    label: '原片候选（未确认）',
    quality: '待测',
    width: 0,
    height: 0,
    bitrate: 0,
    codec: '待测',
    size_bytes: best.size_bytes,
    urls: [best.url],
    source: best.mode,
    probe: best,
    ...metadata,
  };

  if (metadata.duration_seconds) {
    originalTrack.bitrate = Math.round((best.size_bytes * 8) / metadata.duration_seconds);
    originalTrack.bitrate_estimated = true;
  }

  const lowerResolution = Boolean(
    metadata.width &&
    metadata.height &&
    metadata.width * metadata.height < highest.width * highest.height
  );
  if (lowerResolution) {
    originalTrack.label = '原片探测结果（分辨率更低）';
  }

  const message = lowerResolution
    ? 'ratio=default 返回的实际分辨率低于最高档，本次推荐下载平台最高画质。'
    : '已取得 ratio=default 视频资源（可结合分辨率与体积选择下载）。';

  return {
    available: true,
    message,
    attempts,
    track: originalTrack,
    lower_resolution: lowerResolution,
    size_ratio: highest.size_bytes ? Number((best.size_bytes / highest.size_bytes).toFixed(2)) : null,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function hasUsableMedia(aweme) {
  return normalizeTracks(aweme).length > 0 || normalizeImages(aweme).length > 0;
}

export async function parseDouyin(
  input,
  { cdpUrl = DEFAULT_CDP_URL, foreground = false, emit = () => {} } = {}
) {
  emit('正在展开分享链接…');
  const { videoId, canonical } = await resolveInput(input);
  emit(`作品 ID：${videoId}；连接 Chrome 并加载作品页…`);

  const trace = [];
  return await withChromeTab(
    async (page) => {
      const pendingResponses = [];
      const finishedRequests = new Set();

      page.on('Network.responseReceived', (params) => {
        const url = params?.response?.url || '';
        if (!url.includes('/aweme/')) return;
        try {
          if (!SHARE_HOSTS.has(new URL(url).hostname)) return;
        } catch {
          return;
        }
        pendingResponses.push({
          requestId: params.requestId,
          url,
          status: params.response.status,
        });
      });

      page.on('Network.loadingFinished', (params) => {
        if (params?.requestId) finishedRequests.add(params.requestId);
      });

      await page.send('Page.navigate', { url: canonical });

      let aweme = null;
      let source = null;
      let triedPageFetch = false;
      const start = Date.now();
      const deadline = start + (foreground ? 90000 : 35000);

      while (Date.now() < deadline && !aweme) {
        for (let i = pendingResponses.length - 1; i >= 0; i--) {
          const item = pendingResponses[i];
          if (!finishedRequests.has(item.requestId)) continue;
          pendingResponses.splice(i, 1);
          const path = new URL(item.url).pathname;
          if (item.status === 200) {
            try {
              const { body, base64Encoded } = await page.send('Network.getResponseBody', {
                requestId: item.requestId,
              });
              const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
              const candidate = findAweme(JSON.parse(text), videoId);
              if (candidate && hasUsableMedia(candidate)) {
                aweme = candidate;
                source = `浏览器接口：${path}`;
                break;
              }
            } catch {
              // ignore non-json or evicted body
            }
          } else if (path.includes('detail')) {
            trace.push(`${path}：HTTP ${item.status}`);
          }
        }
        if (aweme) break;

        try {
          const html = await page.evaluate('document.documentElement ? document.documentElement.outerHTML : ""');
          for (const data of embeddedData(html || '')) {
            const candidate = findAweme(data, videoId);
            if (candidate && hasUsableMedia(candidate)) {
              aweme = candidate;
              source = '浏览器页面内嵌数据';
              break;
            }
          }
        } catch {
          // page still loading
        }
        if (aweme) break;

        if (!triedPageFetch && Date.now() - start > 10000) {
          triedPageFetch = true;
          try {
            const fetched = await page.evaluate(`(async (id) => {
              const ctrl = new AbortController();
              const timer = setTimeout(() => ctrl.abort(), 10000);
              try {
                const r = await fetch('/aweme/v1/web/aweme/detail/?aid=6383&device_platform=webapp&aweme_id=' + id, {
                  credentials: 'include',
                  signal: ctrl.signal,
                });
                return { status: r.status, body: await r.text() };
              } finally {
                clearTimeout(timer);
              }
            })(${JSON.stringify(videoId)})`);
            trace.push(`页面内详情请求：HTTP ${fetched.status}`);
            const candidate = findAweme(JSON.parse(fetched.body), videoId);
            if (candidate && hasUsableMedia(candidate)) {
              aweme = candidate;
              source = '浏览器页面内 fetch';
              break;
            }
          } catch {
            trace.push('页面内详情请求：未获得可用 JSON');
          }
        }

        await sleep(500);
      }

      if (!aweme) {
        const title = await page.evaluate('document.title').catch(() => '');
        trace.push(`页面标题：${title}`);
        throw new Error(
          `未获取到作品数据（可能触发了滑块验证，可勾选「前台打开标签页」手动过验证）。${trace.slice(-3).join('；')}`
        );
      }

      const account = await checkAccount(page);
      const author = aweme.author || {};
      const images = normalizeImages(aweme);
      const musicUrls = cleanUrlList(aweme.music?.play_url?.url_list || aweme.music?.playUrl?.urlList || []);

      // Image / Note post
      if (images.length > 0 && (aweme.aweme_type === 68 || normalizeTracks(aweme).length === 0)) {
        trace.push(`识别为图文作品，共 ${images.length} 张无水印原图。`);
        return {
          kind: 'images',
          video_id: videoId,
          title: aweme.desc || aweme.caption || '',
          author: author.nickname || '',
          page_url: canonical,
          source,
          images,
          music_url: musicUrls[0] || null,
          trace,
          login_verified: account.authenticated,
          login_nickname: account.nickname,
          resolved_at: new Date().toLocaleString('zh-CN', { hour12: false }),
          note: '图文作品已提取无水印原图直链，链接具有时效性。',
        };
      }

      // Video post
      const tracks = normalizeTracks(aweme);
      const highest = { ...selectHighest(tracks), label: '最高画质（平台返回）' };
      highest.probe = await probeUrl(highest.urls[0]);
      const original = await probeOriginal(page, aweme, highest, emit);
      const recommended = recommendTrack(highest, original);
      trace.push(`共发现 ${tracks.length} 个版本，推荐下载：${recommended === 'original' ? '原片候选' : '平台最高画质'}。`);

      return {
        kind: 'video',
        video_id: videoId,
        title: aweme.desc || aweme.caption || '',
        author: author.nickname || '',
        page_url: canonical,
        source,
        tracks: [highest],
        highest,
        original,
        recommended,
        trace,
        login_verified: account.authenticated,
        login_nickname: account.nickname,
        resolved_at: new Date().toLocaleString('zh-CN', { hour12: false }),
        note: '最高画质按分辨率与码率选择；原片候选单独探测，链接会过期。',
      };
    },
    { cdpUrl, foreground, emit }
  );
}

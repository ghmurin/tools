/**
 * Inspect MP4 metadata (width, height, duration, codec) with bounded HTTP Range reads.
 * Tries 256 KB head/tail first; if moov is larger (e.g. long videos), adaptively retries 1 MB.
 * Never downloads the full video file.
 */

const RANGE_TIERS = [262144, 1048576]; // 256 KB, then 1 MB
const CODEC_MAP = {
  avc1: 'H.264',
  avc3: 'H.264',
  hvc1: 'H.265',
  hev1: 'H.265',
  av01: 'AV1',
};

function* iterateBoxes(buf) {
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const kind = buf.subarray(offset + 4, offset + 8).toString('latin1');
    let header = 8;
    if (size === 1) {
      if (offset + 16 > buf.length) return;
      size = Number(buf.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = buf.length - offset;
    }
    if (size < header || offset + size > buf.length) return;
    yield { kind, body: buf.subarray(offset + header, offset + size) };
    offset += size;
  }
}

function* walkTrack(buf) {
  for (const box of iterateBoxes(buf)) {
    yield box;
    if (box.kind === 'mdia' || box.kind === 'minf' || box.kind === 'stbl') {
      yield* walkTrack(box.body);
    }
  }
}

export function inspectMoov(moovBuf) {
  for (const { kind, body: trackBody } of iterateBoxes(moovBuf)) {
    if (kind !== 'trak') continue;
    const metadata = {};
    for (const { kind: atom, body } of walkTrack(trackBody)) {
      if (atom === 'tkhd' && body.length >= 8) {
        metadata.width = body.readUInt32BE(body.length - 8) >>> 16;
        metadata.height = body.readUInt32BE(body.length - 4) >>> 16;
      } else if (atom === 'mdhd' && body.length >= 24) {
        const v1 = body[0] === 1;
        const pos = v1 ? 20 : 12;
        const scale = body.readUInt32BE(pos);
        const duration = v1
          ? Number(body.readBigUInt64BE(pos + 4))
          : body.readUInt32BE(pos + 4);
        if (scale > 0) {
          metadata.duration_seconds = duration / scale;
        }
      } else if (atom === 'stsd' && body.length >= 16) {
        const raw = body.subarray(12, 16).toString('ascii');
        metadata.codec = CODEC_MAP[raw] || raw;
      }
    }
    if (metadata.width && metadata.height) {
      metadata.quality = `${Math.min(metadata.width, metadata.height)}p`;
      return metadata;
    }
  }
  return {};
}

export function parseMp4Buffer(buf) {
  const marker = Buffer.from('moov', 'ascii');
  let start = 0;
  while (start < buf.length) {
    const idx = buf.indexOf(marker, start);
    if (idx < 4) break;
    const size = buf.readUInt32BE(idx - 4);
    if (size >= 8 && size <= buf.length - (idx - 4)) {
      const metadata = inspectMoov(buf.subarray(idx + 4, idx - 4 + size));
      if (metadata.width && metadata.height) {
        return metadata;
      }
    }
    start = idx + 4;
  }
  return {};
}

export async function mp4Metadata(url) {
  for (const maxBytes of RANGE_TIERS) {
    for (const range of [`bytes=0-${maxBytes - 1}`, `bytes=-${maxBytes}`]) {
      try {
        const res = await fetch(url, {
          headers: {
            Range: range,
            Referer: 'https://www.douyin.com/',
            'User-Agent': 'Mozilla/5.0',
          },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok && res.status !== 206) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        const metadata = parseMp4Buffer(buf.subarray(0, maxBytes));
        if (metadata.width && metadata.height) {
          return metadata;
        }
      } catch {
        continue;
      }
    }
  }
  return {};
}

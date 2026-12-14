import { Readable } from 'node:stream';
import { parseM3u8 } from '../public/shared/hls-parser.js';
import { sanitizeFilename } from '../public/shared/media-utils.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchPlaylistText(url, referer) {
  const headers = { 'User-Agent': USER_AGENT };
  if (referer && /^https?:\/\//i.test(referer)) headers.Referer = referer;
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Playlist returned HTTP ${res.status}`);
  }
  return { text: await res.text(), finalUrl: res.url || url };
}

export async function inspectHlsPlaylist(url, referer) {
  const { text, finalUrl } = await fetchPlaylistText(url, referer);
  let parsed = parseM3u8(text, finalUrl);
  if (!parsed.valid) return null;

  let resolvedPlaylistUrl = finalUrl;
  let bestVariant = null;
  if (parsed.type === 'master' && parsed.variants.length > 0) {
    bestVariant = parsed.variants[0];
    resolvedPlaylistUrl = bestVariant.url;
    const child = await fetchPlaylistText(bestVariant.url, referer);
    parsed = parseM3u8(child.text, child.finalUrl);
  }

  return {
    resolvedPlaylistUrl,
    variants: bestVariant ? [bestVariant] : [],
    width: bestVariant?.width || 0,
    height: bestVariant?.height || 0,
    durationSeconds: parsed.durationSeconds || 0,
    encrypted: Boolean(parsed.encrypted),
    encryptionMethod: parsed.encryptionMethod || '',
    isFmp4: Boolean(parsed.initSegmentUrl),
    segmentCount: parsed.segments?.length || 0,
    segments: parsed.segments || [],
    initSegmentUrl: parsed.initSegmentUrl || '',
  };
}

export async function streamHlsToResponse(res, { url, referer, filename }) {
  const info = await inspectHlsPlaylist(url, referer);
  if (!info || info.segmentCount === 0) {
    throw new Error('Could not parse playable segments from HLS playlist');
  }
  if (info.encrypted) {
    throw new Error(`Encrypted HLS streams (${info.encryptionMethod}) are not supported`);
  }

  const ext = info.isFmp4 ? '.mp4' : '.ts';
  const baseName = sanitizeFilename(filename || 'stream', ext).replace(/\.m3u8$/i, ext);
  const finalName = baseName.toLowerCase().endsWith(ext) ? baseName : `${baseName}${ext}`;
  const mime = info.isFmp4 ? 'video/mp4' : 'video/mp2t';
  const asciiFallback = finalName.replace(/[^\x20-\x7e]/g, '_');

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(finalName)}`,
    'Cache-Control': 'no-store',
  });

  const headers = { 'User-Agent': USER_AGENT };
  if (referer && /^https?:\/\//i.test(referer)) headers.Referer = referer;

  const allUrls = info.initSegmentUrl ? [info.initSegmentUrl, ...info.segments] : info.segments;
  let aborted = false;
  res.on('close', () => {
    aborted = true;
  });

  for (const segUrl of allUrls) {
    if (aborted) break;
    const segRes = await fetch(segUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
    if (!segRes.ok || !segRes.body) {
      await segRes.body?.cancel().catch(() => {});
      throw new Error(`Segment returned HTTP ${segRes.status}`);
    }
    const stream = Readable.fromWeb(segRes.body);
    for await (const chunk of stream) {
      if (aborted) {
        stream.destroy();
        break;
      }
      if (!res.write(chunk)) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
  }

  if (!res.writableEnded) res.end();
}

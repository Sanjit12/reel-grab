import { inspectHlsPlaylist } from './hls-downloader.js';
import {
  deriveFilenameFromUrl,
  inferExtFromMime,
  inferMimeFromUrl,
  isStreamFormat,
  isVideoLikeUrl,
  sanitizeFilename,
  STREAM_EXTENSIONS,
  STREAM_MIMES,
  VIDEO_EXTENSIONS,
} from '../public/shared/media-utils.js';

export {
  deriveFilenameFromUrl,
  inferExtFromMime,
  inferMimeFromUrl,
  isStreamFormat,
  isVideoLikeUrl,
  sanitizeFilename,
  STREAM_EXTENSIONS,
  STREAM_MIMES,
  VIDEO_EXTENSIONS,
};

function parseContentDispositionFilename(headerVal) {
  if (!headerVal) return '';
  const utfMatch = headerVal.match(/filename\*=UTF-8''([^;]+)/i);
  if (utfMatch) {
    try {
      return decodeURIComponent(utfMatch[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      // fall through
    }
  }
  const plainMatch = headerVal.match(/filename=["']?([^"';]+)["']?/i);
  return plainMatch ? plainMatch[1].trim() : '';
}

export async function probeVideoCandidate(candidate, referer, timeoutMs = 6000) {
  const result = { ...candidate };
  let urlObj;
  try {
    urlObj = new URL(candidate.url);
  } catch {
    return result;
  }
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return result;
  }

  const baseHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  if (referer) {
    baseHeaders.Referer = referer;
  }

  const applyResponseHeaders = (res) => {
    const ct = res.headers.get('content-type');
    if (ct && (!result.mimeType || ct.toLowerCase().includes('video/') || ct.toLowerCase().includes('mpegurl'))) {
      result.mimeType = ct.split(';')[0].trim().toLowerCase();
    }
    const cl = res.headers.get('content-length');
    const cr = res.headers.get('content-range');
    if (cr) {
      const m = cr.match(/\/(\d+)$/);
      if (m) result.sizeBytes = Number(m[1]);
    } else if (cl && !Number.isNaN(Number(cl)) && Number(cl) > 0) {
      result.sizeBytes = Number(cl);
    }
    const acceptRanges = res.headers.get('accept-ranges');
    if (acceptRanges && acceptRanges.toLowerCase() === 'bytes') {
      result.supportsRanges = true;
    }
    const dispName = parseContentDispositionFilename(res.headers.get('content-disposition'));
    if (dispName) {
      result.filename = sanitizeFilename(dispName, inferExtFromMime(result.mimeType) || '.mp4');
    }
  };

  try {
    const res = await fetch(candidate.url, {
      method: 'HEAD',
      headers: baseHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      if (res.url && res.url !== candidate.url) {
        result.resolvedUrl = res.url;
      }
      applyResponseHeaders(res);
    } else if (res.status === 405 || res.status === 403 || res.status === 501) {
      const rangeRes = await fetch(candidate.url, {
        method: 'GET',
        headers: { ...baseHeaders, Range: 'bytes=0-0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (rangeRes.ok || rangeRes.status === 206) {
        applyResponseHeaders(rangeRes);
        if (rangeRes.status === 206) result.supportsRanges = true;
      }
      await rangeRes.body?.cancel().catch(() => {});
    }
  } catch {
    // Non-fatal probe failure; keep discovered metadata
  }

  if (!result.mimeType) {
    result.mimeType = inferMimeFromUrl(result.resolvedUrl || result.url) || '';
  }
  if (!result.filename) {
    result.filename = deriveFilenameFromUrl(
      result.resolvedUrl || result.url,
      result.title,
      result.mimeType,
    );
  } else {
    result.filename = sanitizeFilename(
      result.filename,
      inferExtFromMime(result.mimeType) || '.mp4',
    );
  }
  result.isStream = isStreamFormat(result.mimeType, result.url);
  result.isEncrypted = false;
  result.isHlsDownloadable = false;

  const isHls =
    result.mimeType.includes('mpegurl') || /\.m3u8(\?|$)/i.test(result.resolvedUrl || result.url);
  if (isHls && !result.isBlobOnly && !result.isDrm) {
    try {
      const hls = await inspectHlsPlaylist(result.resolvedUrl || result.url, referer);
      if (hls) {
        if (hls.width && !result.width) result.width = hls.width;
        if (hls.height && !result.height) result.height = hls.height;
        if (hls.durationSeconds && !result.durationSeconds) result.durationSeconds = hls.durationSeconds;
        result.isEncrypted = hls.encrypted;
        result.isHlsDownloadable = !hls.encrypted && hls.segmentCount > 0;
        if (hls.encrypted) {
          result.isDrm = true;
        } else if (result.isHlsDownloadable) {
          const targetExt = hls.isFmp4 ? '.mp4' : '.ts';
          result.filename = result.filename.replace(/\.m3u8$/i, targetExt);
          if (!result.filename.toLowerCase().endsWith(targetExt)) {
            result.filename = `${result.filename}${targetExt}`;
          }
        }
      }
    } catch {
      // keep raw playlist metadata if inspection fails
    }
  }

  result.downloadable = !result.isDrm && !result.isBlobOnly;
  return result;
}

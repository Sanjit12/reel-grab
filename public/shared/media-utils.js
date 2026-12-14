export const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.webm',
  '.mov',
  '.ogv',
  '.ogg',
  '.avi',
  '.mkv',
  '.ts',
]);

export const STREAM_EXTENSIONS = new Set(['.m3u8', '.mpd']);

export const STREAM_MIMES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/dash+xml',
]);

function getUrlExt(pathname) {
  const lastSlash = pathname.lastIndexOf('/');
  const base = lastSlash >= 0 ? pathname.slice(lastSlash + 1) : pathname;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function getUrlBase(pathname) {
  const lastSlash = pathname.lastIndexOf('/');
  return lastSlash >= 0 ? pathname.slice(lastSlash + 1) : pathname;
}

export function sanitizeFilename(name, fallbackExt = '.mp4') {
  const cleaned = String(name || 'video')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const base = cleaned || 'video';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  if (ext && (VIDEO_EXTENSIONS.has(ext) || STREAM_EXTENSIONS.has(ext))) {
    return base;
  }
  return `${base}${fallbackExt}`;
}

export function inferExtFromMime(mimeType) {
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'video/mp4': '.mp4',
    'video/x-m4v': '.m4v',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/ogg': '.ogv',
    'video/x-msvideo': '.avi',
    'video/x-matroska': '.mkv',
    'video/mp2t': '.ts',
    'application/vnd.apple.mpegurl': '.m3u8',
    'application/x-mpegurl': '.m3u8',
    'application/dash+xml': '.mpd',
  };
  return map[mime] || '';
}

export function inferMimeFromUrl(urlStr) {
  try {
    const ext = getUrlExt(new URL(urlStr).pathname);
    const map = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.ogv': 'video/ogg',
      '.ogg': 'video/ogg',
      '.avi': 'video/x-msvideo',
      '.mkv': 'video/x-matroska',
      '.ts': 'video/mp2t',
      '.m3u8': 'application/vnd.apple.mpegurl',
      '.mpd': 'application/dash+xml',
    };
    return map[ext] || '';
  } catch {
    return '';
  }
}

export function isVideoLikeUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const ext = getUrlExt(u.pathname);
    return VIDEO_EXTENSIONS.has(ext) || STREAM_EXTENSIONS.has(ext);
  } catch {
    return false;
  }
}

export function isStreamFormat(mimeType, urlStr) {
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (STREAM_MIMES.has(mime)) return true;
  try {
    const ext = getUrlExt(new URL(urlStr).pathname);
    return STREAM_EXTENSIONS.has(ext);
  } catch {
    return false;
  }
}

export function deriveFilenameFromUrl(urlStr, fallbackTitle, mimeType, index = 1) {
  const mimeExt = inferExtFromMime(mimeType);
  try {
    const u = new URL(urlStr);
    const base = getUrlBase(u.pathname);
    const decoded = decodeURIComponent(base || '');
    const dot = decoded.lastIndexOf('.');
    const ext = dot > 0 ? decoded.slice(dot).toLowerCase() : '';
    if (decoded && (VIDEO_EXTENSIONS.has(ext) || STREAM_EXTENSIONS.has(ext))) {
      return sanitizeFilename(decoded, ext);
    }
    if (fallbackTitle) {
      return sanitizeFilename(fallbackTitle, mimeExt || '.mp4');
    }
    if (decoded && decoded !== '/') {
      return sanitizeFilename(decoded, mimeExt || '.mp4');
    }
  } catch {
    // ignore URL parse error
  }
  return sanitizeFilename(fallbackTitle || `video-${index}`, mimeExt || '.mp4');
}

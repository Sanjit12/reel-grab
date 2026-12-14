// Pure-JS HLS (.m3u8) playlist parser shared by Node backend and browser frontend.

function parseAttrList(line) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = regex.exec(line)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

function resolvePlaylistUrl(raw, baseUrl) {
  try {
    return new URL(raw.trim(), baseUrl).href;
  } catch {
    return '';
  }
}

export function parseM3u8(text, baseUrl) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (!lines.some((l) => l.startsWith('#EXTM3U'))) {
    return { valid: false, type: 'unknown', variants: [], segments: [], initSegmentUrl: '', encrypted: false, durationSeconds: 0 };
  }

  const variants = [];
  const segments = [];
  let initSegmentUrl = '';
  let encrypted = false;
  let encryptionMethod = '';
  let totalDuration = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttrList(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || '').toUpperCase();
      if (method && method !== 'NONE') {
        encrypted = true;
        encryptionMethod = method;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttrList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initSegmentUrl = resolvePlaylistUrl(attrs.URI, baseUrl);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttrList(line.slice('#EXT-X-STREAM-INF:'.length));
      let nextLine = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          nextLine = lines[j];
          i = j;
          break;
        }
      }
      const variantUrl = resolvePlaylistUrl(nextLine, baseUrl);
      if (variantUrl) {
        const resMatch = (attrs.RESOLUTION || '').match(/^(\d+)x(\d+)$/);
        variants.push({
          url: variantUrl,
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          width: resMatch ? Number(resMatch[1]) : 0,
          height: resMatch ? Number(resMatch[2]) : 0,
          resolution: attrs.RESOLUTION || '',
        });
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = Number.parseFloat(durStr);
      if (Number.isFinite(dur) && dur > 0) totalDuration += dur;
      continue;
    }

    if (!line.startsWith('#')) {
      const segUrl = resolvePlaylistUrl(line, baseUrl);
      if (segUrl) segments.push(segUrl);
    }
  }

  if (variants.length > 0) {
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return {
      valid: true,
      type: 'master',
      variants,
      segments: [],
      initSegmentUrl: '',
      encrypted,
      encryptionMethod,
      durationSeconds: 0,
    };
  }

  return {
    valid: true,
    type: 'media',
    variants: [],
    segments,
    initSegmentUrl,
    encrypted,
    encryptionMethod,
    durationSeconds: Math.round(totalDuration),
  };
}

import {
  inferMimeFromUrl,
  isVideoLikeUrl,
} from './media-utils.js';

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function parseAttributes(tagStr) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRegex.exec(tagStr)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function resolveUrl(rawUrl, baseUrl) {
  if (!rawUrl) return '';
  const trimmed = String(rawUrl).trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) {
    return '';
  }
  if (trimmed.startsWith('blob:')) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed, baseUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
    return '';
  } catch {
    return '';
  }
}

export function extractVideosFromHtml(html, baseUrl, options = {}) {
  const { includeLinks = true } = options;
  const candidates = [];
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';

  // Extract JSON-LD VideoObject before stripping <script> tags
  const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let lm;
  while ((lm = ldRegex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(lm[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
        if (types.some((t) => String(t).toLowerCase() === 'videoobject')) {
          const contentUrl = resolveUrl(node.contentUrl, baseUrl);
          if (contentUrl && !contentUrl.startsWith('blob:')) {
            candidates.push({
              url: contentUrl,
              title: node.name || pageTitle,
              poster: resolveUrl(
                Array.isArray(node.thumbnailUrl) ? node.thumbnailUrl[0] : node.thumbnailUrl,
                baseUrl,
              ),
              mimeType: inferMimeFromUrl(contentUrl),
              source: 'JSON-LD',
              isBlobOnly: false,
              isDrm: false,
            });
          }
        }
        for (const val of Object.values(node)) {
          if (val && typeof val === 'object') walk(val);
        }
      };
      walk(items);
    } catch {
      // Ignore invalid JSON-LD blocks
    }
  }

  // Strip <script> and <style> blocks so JS template strings aren't misread as DOM tags
  const markup = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const videoBlockRegex = /<video\b([^>]*)>([\s\S]*?)<\/video>/gi;
  let vm;
  while ((vm = videoBlockRegex.exec(markup)) !== null) {
    const vAttrs = parseAttributes(vm[1]);
    const inner = vm[2];
    const poster = resolveUrl(vAttrs.poster || vAttrs['data-poster'], baseUrl);
    const label = vAttrs.title || vAttrs['aria-label'] || '';

    const rawVideoSrc = vAttrs.src || vAttrs['data-src'] || vAttrs['data-video-src'] || vAttrs['data-mp4'] || vAttrs['data-hls'];
    if (rawVideoSrc) {
      const resolved = resolveUrl(rawVideoSrc, baseUrl);
      if (resolved) {
        const isBlob = resolved.startsWith('blob:');
        candidates.push({
          url: resolved,
          title: label || pageTitle,
          poster,
          mimeType: inferMimeFromUrl(resolved),
          source: 'DOM <video>',
          isBlobOnly: isBlob,
          isDrm: false,
        });
      }
    }

    const sourceRegex = /<source\b([^>]*)>/gi;
    let sm;
    while ((sm = sourceRegex.exec(inner)) !== null) {
      const sAttrs = parseAttributes(sm[1]);
      const rawSrc = sAttrs.src || sAttrs['data-src'];
      const resolved = resolveUrl(rawSrc, baseUrl);
      if (resolved) {
        const isBlob = resolved.startsWith('blob:');
        candidates.push({
          url: resolved,
          title: label || sAttrs.label || pageTitle,
          poster,
          mimeType: (sAttrs.type || '').split(';')[0].trim().toLowerCase() || inferMimeFromUrl(resolved),
          source: 'DOM <source>',
          isBlobOnly: isBlob,
          isDrm: false,
        });
      }
    }
  }

  const metaRegex = /<meta\b([^>]*)>/gi;
  let mm;
  while ((mm = metaRegex.exec(markup)) !== null) {
    const mAttrs = parseAttributes(mm[1]);
    const prop = (mAttrs.property || mAttrs.name || '').toLowerCase();
    if (
      prop === 'og:video' ||
      prop === 'og:video:url' ||
      prop === 'og:video:secure_url' ||
      prop === 'twitter:player:stream'
    ) {
      const resolved = resolveUrl(mAttrs.content, baseUrl);
      if (resolved && !resolved.startsWith('blob:')) {
        candidates.push({
          url: resolved,
          title: pageTitle,
          poster: '',
          mimeType: inferMimeFromUrl(resolved),
          source: 'Meta Tag',
          isBlobOnly: false,
          isDrm: false,
        });
      }
    }
  }

  if (includeLinks) {
    const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let am;
    while ((am = anchorRegex.exec(markup)) !== null) {
      const aAttrs = parseAttributes(am[1]);
      const resolved = resolveUrl(aAttrs.href, baseUrl);
      if (resolved && isVideoLikeUrl(resolved)) {
        const text = decodeHtmlEntities(am[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
        candidates.push({
          url: resolved,
          title: text || aAttrs.title || aAttrs.download || pageTitle,
          poster: '',
          mimeType: inferMimeFromUrl(resolved),
          source: 'Direct Link',
          isBlobOnly: false,
          isDrm: false,
        });
      }
    }
  }

  return { pageTitle, candidates };
}

import { extractVideosFromHtml } from '../public/shared/html-extractor.js';
import { deriveFilenameFromUrl, isStreamFormat } from '../public/shared/media-utils.js';

export { extractVideosFromHtml };

export async function scanWithHtml(targetUrl, options = {}) {
  const res = await fetch(targetUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Page returned HTTP ${res.status} ${res.statusText}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const finalUrl = res.url || targetUrl;

  if (contentType.startsWith('video/') || contentType.includes('mpegurl')) {
    await res.body?.cancel().catch(() => {});
    return {
      pageTitle: deriveFilenameFromUrl(finalUrl, '', contentType),
      finalUrl,
      engine: 'fast-html',
      warnings: [],
      candidates: [
        {
          url: finalUrl,
          title: deriveFilenameFromUrl(finalUrl, '', contentType),
          poster: '',
          mimeType: contentType.split(';')[0].trim(),
          source: 'Direct Media URL',
          isBlobOnly: false,
          isDrm: false,
          isStream: isStreamFormat(contentType, finalUrl),
        },
      ],
    };
  }

  const html = await res.text();
  const { pageTitle, candidates } = extractVideosFromHtml(html, finalUrl, options);
  return {
    pageTitle,
    finalUrl,
    engine: 'fast-html',
    warnings: [],
    candidates,
  };
}

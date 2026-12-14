import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBrowserExecutable, scanWithCdp } from './lib/cdp-scanner.js';
import {
  DEMO_POSTERS,
  DEMO_VIDEOS,
  getDemoVideoBuffer,
  renderDemoPageHtml,
  renderDemoPosterSvg,
} from './lib/demo-media.js';
import { streamHlsToResponse } from './lib/hls-downloader.js';
import { scanWithHtml } from './lib/html-scanner.js';
import {
  deriveFilenameFromUrl,
  inferExtFromMime,
  probeVideoCandidate,
  sanitizeFilename,
} from './lib/probe.js';
import { streamZipArchive } from './lib/zip-stream.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, Content-Length, Content-Range, Accept-Ranges',
  );
  res.setHeader('Vary', 'Origin');
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function validateHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function mergeCandidates(rawList) {
  const byUrl = new Map();
  let index = 1;

  for (const item of rawList) {
    if (!item || !item.url) continue;
    const key = item.url;
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, {
        id: `vid-${index++}`,
        url: item.url,
        resolvedUrl: item.resolvedUrl || item.url,
        title: (item.title || '').trim(),
        filename: '',
        poster: item.poster || '',
        mimeType: item.mimeType || '',
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        durationSeconds: Number(item.durationSeconds) || 0,
        sizeBytes: Number(item.sizeBytes) || 0,
        source: item.source || 'Discovered',
        sources: item.source ? [item.source] : [],
        isBlobOnly: Boolean(item.isBlobOnly),
        isDrm: Boolean(item.isDrm),
        isStream: Boolean(item.isStream),
        supportsRanges: Boolean(item.supportsRanges),
      });
    } else {
      if (!existing.title && item.title) existing.title = item.title.trim();
      if (!existing.poster && item.poster) existing.poster = item.poster;
      if (!existing.mimeType && item.mimeType) existing.mimeType = item.mimeType;
      if (!existing.width && item.width) existing.width = Number(item.width);
      if (!existing.height && item.height) existing.height = Number(item.height);
      if (!existing.durationSeconds && item.durationSeconds) {
        existing.durationSeconds = Number(item.durationSeconds);
      }
      if (item.sizeBytes && item.sizeBytes > existing.sizeBytes) {
        existing.sizeBytes = Number(item.sizeBytes);
      }
      if (item.source && !existing.sources.includes(item.source)) {
        existing.sources.push(item.source);
      }
      if (item.isDrm) existing.isDrm = true;
      if (item.isStream) existing.isStream = true;
      existing.isBlobOnly = existing.isBlobOnly && Boolean(item.isBlobOnly);
    }
  }

  return Array.from(byUrl.values());
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function serveDemoMedia(req, res, name) {
  const buf = getDemoVideoBuffer(name);
  if (!buf) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const total = buf.length;
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (start >= 0 && end >= start && end < total) {
        const chunk = buf.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
        });
        if (req.method === 'HEAD') return res.end();
        res.end(chunk);
        return;
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
  });
  if (req.method === 'HEAD') return res.end();
  res.end(buf);
}

async function handleProxyMedia(req, res, urlObj, isDownload) {
  const rawTarget = urlObj.searchParams.get('url');
  const target = validateHttpUrl(rawTarget);
  if (!target) {
    sendJson(res, 400, { error: 'Invalid or missing media URL' });
    return;
  }

  const referer = urlObj.searchParams.get('referer') || '';
  const headers = { 'User-Agent': USER_AGENT };
  if (referer && /^https?:\/\//i.test(referer)) {
    headers.Referer = referer;
  }
  if (!isDownload && req.headers.range) {
    headers.Range = req.headers.range;
  }

  try {
    const upstream = await fetch(target, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(isDownload ? 120000 : 30000),
    });

    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      sendJson(res, upstream.status, {
        error: `Upstream returned ${upstream.status} ${upstream.statusText}`,
      });
      return;
    }

    const mime = upstream.headers.get('content-type') || 'application/octet-stream';
    const outHeaders = {
      'Content-Type': mime,
      'Cache-Control': 'no-store',
    };

    const cl = upstream.headers.get('content-length');
    if (cl) outHeaders['Content-Length'] = cl;

    const cr = upstream.headers.get('content-range');
    if (cr) outHeaders['Content-Range'] = cr;

    const ar = upstream.headers.get('accept-ranges');
    if (ar) outHeaders['Accept-Ranges'] = ar;

    if (isDownload) {
      const requestedName = urlObj.searchParams.get('filename');
      const finalName = sanitizeFilename(
        requestedName || deriveFilenameFromUrl(target, 'video', mime),
        inferExtFromMime(mime) || '.mp4',
      );
      const asciiFallback = finalName.replace(/[^\x20-\x7e]/g, '_');
      outHeaders['Content-Disposition'] =
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(finalName)}`;
    }

    res.writeHead(upstream.status, outHeaders);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    res.on('close', () => {
      nodeStream.destroy();
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 502, { error: err.message || 'Failed to fetch upstream media' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

async function handlePosterProxy(req, res, urlObj) {
  const target = validateHttpUrl(urlObj.searchParams.get('url'));
  if (!target) {
    res.writeHead(400);
    res.end();
    return;
  }
  const referer = urlObj.searchParams.get('referer') || '';
  const headers = { 'User-Agent': USER_AGENT };
  if (referer && /^https?:\/\//i.test(referer)) {
    headers.Referer = referer;
  }

  try {
    const upstream = await fetch(target, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    });
    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!upstream.ok || !ct.startsWith('image/')) {
      await upstream.body?.cancel().catch(() => {});
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': ct,
      'Cache-Control': 'public, max-age=300',
    });
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch {
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
}

export function createServer() {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;
    applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        const browserPath = findBrowserExecutable();
        sendJson(res, 200, {
          ok: true,
          cdpAvailable: Boolean(browserPath),
          browserName: browserPath ? path.basename(browserPath) : null,
        });
        return;
      }

      if (pathname === '/api/scan' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const targetUrl = validateHttpUrl(body.url);
        if (!targetUrl) {
          sendJson(res, 400, { error: 'Please enter a valid http:// or https:// web page URL.' });
          return;
        }

        const requestedMode = body.mode || 'auto';
        const includeLinks = body.includeLinks !== false;
        const waitMs = Number(body.waitMs) || 1800;

        let scanResult;
        const warnings = [];

        if (requestedMode === 'fast') {
          scanResult = await scanWithHtml(targetUrl, { includeLinks });
        } else if (requestedMode === 'cdp') {
          scanResult = await scanWithCdp(targetUrl, { includeLinks, waitMs });
        } else {
          // auto: prefer Chrome DevTools Protocol, fallback to fast HTML scan
          try {
            scanResult = await scanWithCdp(targetUrl, { includeLinks, waitMs });
          } catch (cdpErr) {
            warnings.push(`Chrome DevTools scan unavailable (${cdpErr.message}); used Fast HTML scan.`);
            scanResult = await scanWithHtml(targetUrl, { includeLinks });
          }
        }

        const merged = mergeCandidates(scanResult.candidates || []);
        const probed = await mapWithConcurrency(merged, 5, (item) =>
          probeVideoCandidate(item, scanResult.finalUrl || targetUrl),
        );

        // Assign clean unique filenames across the whole result set
        const seenNames = new Set();
        probed.forEach((video, idx) => {
          let candidateName = sanitizeFilename(
            video.filename || deriveFilenameFromUrl(video.url, video.title, video.mimeType, idx + 1),
            inferExtFromMime(video.mimeType) || '.mp4',
          );
          if (seenNames.has(candidateName)) {
            const ext = path.extname(candidateName);
            const base = candidateName.slice(0, candidateName.length - ext.length);
            let n = 2;
            while (seenNames.has(`${base}-${n}${ext}`)) n++;
            candidateName = `${base}-${n}${ext}`;
          }
          seenNames.add(candidateName);
          video.filename = candidateName;
        });

        sendJson(res, 200, {
          ok: true,
          pageTitle: scanResult.pageTitle || '',
          finalUrl: scanResult.finalUrl || targetUrl,
          engine: scanResult.engine,
          browserName: scanResult.browserName || null,
          warnings: [...warnings, ...(scanResult.warnings || [])],
          videos: probed,
        });
        return;
      }

      if (pathname === '/api/preview' && (req.method === 'GET' || req.method === 'HEAD')) {
        await handleProxyMedia(req, res, reqUrl, false);
        return;
      }

      if (pathname === '/api/download' && (req.method === 'GET' || req.method === 'HEAD')) {
        await handleProxyMedia(req, res, reqUrl, true);
        return;
      }

      if (pathname === '/api/download-hls' && req.method === 'GET') {
        const target = validateHttpUrl(reqUrl.searchParams.get('url'));
        if (!target) {
          sendJson(res, 400, { error: 'Invalid or missing HLS playlist URL' });
          return;
        }
        const referer = reqUrl.searchParams.get('referer') || '';
        const filename = reqUrl.searchParams.get('filename') || 'stream.ts';
        try {
          await streamHlsToResponse(res, { url: target, referer, filename });
        } catch (hlsErr) {
          if (!res.headersSent) {
            sendJson(res, 422, { error: hlsErr.message || 'Could not download HLS stream' });
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      if (pathname === '/api/poster' && req.method === 'GET') {
        await handlePosterProxy(req, res, reqUrl);
        return;
      }

      if (pathname === '/api/download-zip' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const validItems = items
          .map((item, idx) => ({
            url: validateHttpUrl(item?.url),
            filename: sanitizeFilename(item?.filename || `video-${idx + 1}.mp4`),
            referer: typeof item?.referer === 'string' ? item.referer : '',
          }))
          .filter((item) => Boolean(item.url));

        if (validItems.length === 0) {
          sendJson(res, 400, { error: 'No valid video URLs selected for archive download.' });
          return;
        }

        const archiveName = sanitizeFilename(body.archiveName || 'selected-videos.zip', '.zip').replace(
          /\.mp4$/i,
          '.zip',
        );
        const safeZipName = archiveName.toLowerCase().endsWith('.zip')
          ? archiveName
          : `${archiveName}.zip`;

        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${safeZipName}"`,
          'Cache-Control': 'no-store',
        });

        const entries = [];
        for (const item of validItems) {
          const headers = { 'User-Agent': USER_AGENT };
          if (item.referer && /^https?:\/\//i.test(item.referer)) {
            headers.Referer = item.referer;
          }
          const upstream = await fetch(item.url, {
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(120000),
          });
          if (!upstream.ok || !upstream.body) {
            await upstream.body?.cancel().catch(() => {});
            continue;
          }
          entries.push({
            filename: item.filename,
            stream: Readable.fromWeb(upstream.body),
          });
        }

        await streamZipArchive(res, entries);
        return;
      }

      // Built-in Demo Gallery for instant testing
      if (pathname === '/demo' && req.method === 'GET') {
        res.writeHead(302, { Location: '/demo/' });
        res.end();
        return;
      }

      if ((pathname === '/demo/' || pathname === '/demo/index.html') && req.method === 'GET') {
        const html = renderDemoPageHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/demo/poster/') && req.method === 'GET') {
        const posterKey = pathname.replace('/demo/poster/', '');
        const spec = DEMO_POSTERS[posterKey];
        if (!spec) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const svg = renderDemoPosterSvg(spec.label, spec.bg1, spec.bg2);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Content-Length': Buffer.byteLength(svg),
        });
        res.end(svg);
        return;
      }

      if (pathname.startsWith('/demo/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const name = pathname.replace('/demo/media/', '');
        if (!DEMO_VIDEOS[name]) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        serveDemoMedia(req, res, name);
        return;
      }

      // Static frontend files
      if (req.method === 'GET' || req.method === 'HEAD') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, relPath);
        if (!resolved.startsWith(PUBLIC_DIR)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          const mime = STATIC_MIME[ext] || 'application/octet-stream';
          const content = fs.readFileSync(resolved);
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': content.length,
            'Cache-Control': 'no-store',
          });
          if (req.method === 'HEAD') return res.end();
          res.end(content);
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = Number(process.env.PORT) || 3456;
  const HOST = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(PORT, HOST, () => {
    const browser = findBrowserExecutable();
    console.log(`ReelGrab running at http://${HOST}:${PORT}`);
    console.log(
      browser
        ? `Chrome DevTools engine ready (${path.basename(browser)})`
        : 'Chrome/Edge not detected; Fast HTML scan fallback active',
    );
  });
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  inferMimeFromUrl,
  isStreamFormat,
  isVideoLikeUrl,
  STREAM_MIMES,
} from './probe.js';

const BROWSER_CANDIDATE_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findBrowserExecutable() {
  for (const p of BROWSER_CANDIDATE_PATHS) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connection timeout')), 8000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'CDP WebSocket error'));
      });
    });

    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      } catch {
        return;
      }
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP command error'));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of handlers) {
            try {
              fn(msg.params || {});
            } catch {
              // ignore handler errors
            }
          }
        }
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(handler);
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const DOM_INSPECTION_SCRIPT = `(() => {
  const results = [];
  const warnings = [];
  const toAbs = (raw) => {
    if (!raw) return '';
    const trimmed = String(raw).trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return '';
    if (trimmed.startsWith('blob:')) return trimmed;
    try {
      return new URL(trimmed, location.href).href;
    } catch {
      return '';
    }
  };

  const inspectRoot = (root, docTitle) => {
    const videos = Array.from(root.querySelectorAll('video'));
    for (const v of videos) {
      const hasDrm = Boolean(v.mediaKeys);
      if (hasDrm) {
        warnings.push('One or more videos use Encrypted Media Extensions (DRM) and cannot be downloaded.');
      }
      const poster = toAbs(v.getAttribute('poster') || v.getAttribute('data-poster') || v.poster);
      const width = v.videoWidth || 0;
      const height = v.videoHeight || 0;
      const duration = Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0;
      const label = v.getAttribute('title') || v.getAttribute('aria-label') || docTitle || '';

      const urls = [];
      if (v.currentSrc) urls.push({ url: toAbs(v.currentSrc), type: '', via: 'DOM <video>' });
      for (const attr of ['src', 'data-src', 'data-video-src', 'data-mp4', 'data-hls']) {
        const val = v.getAttribute(attr);
        if (val) urls.push({ url: toAbs(val), type: '', via: 'DOM <video>' });
      }
      for (const s of Array.from(v.querySelectorAll('source'))) {
        const sUrl = toAbs(s.getAttribute('src') || s.getAttribute('data-src'));
        if (sUrl) {
          urls.push({
            url: sUrl,
            type: (s.getAttribute('type') || '').split(';')[0].trim().toLowerCase(),
            via: 'DOM <source>',
            label: s.getAttribute('label') || '',
          });
        }
      }

      for (const item of urls) {
        if (!item.url) continue;
        results.push({
          url: item.url,
          title: item.label || label,
          poster,
          mimeType: item.type,
          width,
          height,
          durationSeconds: duration,
          source: item.via,
          isBlobOnly: item.url.startsWith('blob:'),
          isDrm: hasDrm,
        });
      }
    }

    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.shadowRoot) {
        inspectRoot(el.shadowRoot, docTitle);
      }
    }
  };

  const inspectDocument = (doc, depth = 0) => {
    if (!doc || depth > 2) return;
    inspectRoot(doc, doc.title || '');

    for (const m of Array.from(doc.querySelectorAll('meta[property^="og:video"], meta[name="twitter:player:stream"]'))) {
      const u = toAbs(m.getAttribute('content'));
      if (u && !u.startsWith('blob:')) {
        results.push({
          url: u,
          title: doc.title || '',
          poster: '',
          mimeType: '',
          source: 'Meta Tag',
          isBlobOnly: false,
          isDrm: false,
        });
      }
    }

    for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
      try {
        const data = JSON.parse(s.textContent || '');
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) { node.forEach(walk); return; }
          const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
          if (types.some((t) => String(t).toLowerCase() === 'videoobject')) {
            const u = toAbs(node.contentUrl);
            if (u && !u.startsWith('blob:')) {
              const thumb = Array.isArray(node.thumbnailUrl) ? node.thumbnailUrl[0] : node.thumbnailUrl;
              results.push({
                url: u,
                title: node.name || doc.title || '',
                poster: toAbs(thumb),
                mimeType: '',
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
        walk(data);
      } catch {}
    }

    for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
      const u = toAbs(a.getAttribute('href'));
      if (u && /\\.(mp4|m4v|webm|mov|ogv|ogg|avi|mkv|m3u8)(\\?|#|$)/i.test(u)) {
        results.push({
          url: u,
          title: (a.textContent || '').trim() || a.getAttribute('title') || a.getAttribute('download') || doc.title || '',
          poster: '',
          mimeType: '',
          source: 'Direct Link',
          isBlobOnly: false,
          isDrm: false,
        });
      }
    }

    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      try {
        if (frame.contentDocument) inspectDocument(frame.contentDocument, depth + 1);
      } catch {}
    }
  };

  inspectDocument(document, 0);
  return {
    pageTitle: document.title || '',
    finalUrl: location.href,
    results,
    warnings: Array.from(new Set(warnings)),
  };
})()`;

export async function scanWithCdp(targetUrl, options = {}) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error('No local Chrome or Edge installation found for Chrome DevTools Protocol scanning.');
  }

  const waitMs = Math.min(Math.max(Number(options.waitMs) || 1800, 300), 10000);
  const includeLinks = options.includeLinks !== false;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelgrab-cdp-'));

  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-gpu',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ];

  const proc = spawn(browserPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let client;
  try {
    const devToolsBaseUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for Chrome DevTools debugging endpoint'));
      }, 10000);

      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/i);
        if (match) {
          clearTimeout(timer);
          const wsUrl = new URL(match[1]);
          resolve(`http://127.0.0.1:${wsUrl.port}`);
        }
      });

      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited early with code ${code}`));
      });
    });

    const listRes = await fetch(`${devToolsBaseUrl}/json/list`);
    const targets = await listRes.json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      throw new Error('Could not find a Chrome DevTools page target');
    }

    client = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await client.connect();

    await client.send('Page.enable');
    await client.send('Network.enable');
    await client.send('Runtime.enable');

    const networkVideos = new Map();
    let pageTitle = '';

    client.on('Network.responseReceived', (params) => {
      const res = params?.response;
      if (!res || !res.url) return;
      const mime = String(res.mimeType || '').split(';')[0].trim().toLowerCase();
      const isVideoMime = mime.startsWith('video/') || STREAM_MIMES.has(mime);
      if (!isVideoMime && !isVideoLikeUrl(res.url)) return;
      if (res.url.startsWith('blob:') || res.url.startsWith('data:')) return;
      // Ignore split MSE videoplayback range chunks (e.g. YouTube DASH/MSE fragments)
      if (/googlevideo\.com\/videoplayback/i.test(res.url) || /[?&]range=\d+-\d+/i.test(res.url)) {
        return;
      }

      const contentLengthHeader =
        res.headers?.['content-length'] || res.headers?.['Content-Length'] || '';
      const contentRangeHeader =
        res.headers?.['content-range'] || res.headers?.['Content-Range'] || '';
      let sizeBytes = 0;
      if (contentRangeHeader) {
        const m = String(contentRangeHeader).match(/\/(\d+)$/);
        if (m) sizeBytes = Number(m[1]);
      } else if (contentLengthHeader && !Number.isNaN(Number(contentLengthHeader))) {
        sizeBytes = Number(contentLengthHeader);
      }

      const existing = networkVideos.get(res.url);
      networkVideos.set(res.url, {
        url: res.url,
        title: '',
        poster: '',
        mimeType: mime || existing?.mimeType || inferMimeFromUrl(res.url),
        sizeBytes: Math.max(sizeBytes, existing?.sizeBytes || 0),
        source: 'CDP Network',
        isBlobOnly: false,
        isDrm: false,
        isStream: isStreamFormat(mime, res.url),
      });
    });

    let loadResolved = false;
    const loadPromise = new Promise((resolve) => {
      const fallbackTimer = setTimeout(() => {
        if (!loadResolved) {
          loadResolved = true;
          resolve();
        }
      }, 15000);

      client.on('Page.loadEventFired', () => {
        if (!loadResolved) {
          loadResolved = true;
          clearTimeout(fallbackTimer);
          resolve();
        }
      });
    });

    await client.send('Page.navigate', { url: targetUrl });
    await loadPromise;
    await new Promise((r) => setTimeout(r, waitMs));

    const evalRes = await client.send('Runtime.evaluate', {
      expression: DOM_INSPECTION_SCRIPT,
      returnByValue: true,
    });

    const domData = evalRes?.result?.value || {
      pageTitle: '',
      finalUrl: targetUrl,
      results: [],
      warnings: [],
    };
    pageTitle = domData.pageTitle || '';

    const merged = [];
    for (const item of domData.results || []) {
      if (!includeLinks && item.source === 'Direct Link') continue;
      merged.push({
        ...item,
        mimeType: item.mimeType || inferMimeFromUrl(item.url),
        isStream: isStreamFormat(item.mimeType || inferMimeFromUrl(item.url), item.url),
      });
    }

    for (const netItem of networkVideos.values()) {
      merged.push({
        ...netItem,
        title: netItem.title || pageTitle,
      });
    }

    const warnings = [...(domData.warnings || [])];
    const finalPageUrl = domData.finalUrl || targetUrl;
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(new URL(finalPageUrl).hostname)) {
      warnings.push(
        'YouTube delivers videos using protected/split MSE streams and prohibits stream downloading under its Terms of Service; direct download is not supported.',
      );
    } else if (merged.some((c) => c.isBlobOnly) && networkVideos.size === 0) {
      warnings.push(
        'Some videos use MSE blob: URLs without a direct media file response (often chunked or protected streams).',
      );
    }

    return {
      pageTitle,
      finalUrl: domData.finalUrl || targetUrl,
      engine: 'chrome-devtools',
      browserName: path.basename(browserPath),
      warnings,
      candidates: merged,
    };
  } finally {
    if (client) client.close();
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    setTimeout(() => {
      fs.rm(userDataDir, { recursive: true, force: true }, () => {});
    }, 500);
  }
}

import { buildZipBlob } from './shared/browser-zip.js';
import { parseM3u8 } from './shared/hls-parser.js';
import { extractVideosFromHtml } from './shared/html-extractor.js';
import {
  deriveFilenameFromUrl,
  inferExtFromMime,
  inferMimeFromUrl,
  isStreamFormat,
  sanitizeFilename,
} from './shared/media-utils.js';

const STORAGE_BACKEND_KEY = 'reelgrab_backend_url';

const state = {
  mode: 'auto',
  backendBase: (localStorage.getItem(STORAGE_BACKEND_KEY) || '').replace(/\/+$/, ''),
  backendAvailable: false,
  cdpAvailable: false,
  browserName: '',
  pageTitle: '',
  finalUrl: '',
  engine: '',
  videos: [],
  selectedIds: new Set(),
  filterType: 'all',
  searchQuery: '',
  progressById: new Map(),
  activePreviewId: null,
};

const els = {
  engineStatus: document.getElementById('engine-status'),
  engineStatusText: document.getElementById('engine-status-text'),
  backendPanel: document.getElementById('backend-panel'),
  backendForm: document.getElementById('backend-form'),
  backendUrlInput: document.getElementById('backend-url-input'),
  backendClearBtn: document.getElementById('backend-clear-btn'),
  scanForm: document.getElementById('scan-form'),
  urlInput: document.getElementById('url-input'),
  clearUrlBtn: document.getElementById('clear-url-btn'),
  modeButtons: Array.from(document.querySelectorAll('.seg-btn')),
  includeLinksCheck: document.getElementById('include-links-check'),
  scanBtn: document.getElementById('scan-btn'),
  tryDemoBtn: document.getElementById('try-demo-btn'),
  emptyDemoBtn: document.getElementById('empty-demo-btn'),
  togglePasteBtn: document.getElementById('toggle-paste-btn'),
  pasteDrawer: document.getElementById('paste-html-drawer'),
  pasteBaseUrl: document.getElementById('paste-base-url'),
  pasteHtmlInput: document.getElementById('paste-html-input'),
  extractHtmlBtn: document.getElementById('extract-html-btn'),
  scanFeedback: document.getElementById('scan-feedback'),
  previewDrawer: document.getElementById('preview-drawer'),
  previewTitle: document.getElementById('preview-title'),
  previewMeta: document.getElementById('preview-meta'),
  previewVideo: document.getElementById('preview-video'),
  previewDownloadBtn: document.getElementById('preview-download-btn'),
  closePreviewBtn: document.getElementById('close-preview-btn'),
  resultsSection: document.getElementById('results-section'),
  scannedPageTitle: document.getElementById('scanned-page-title'),
  scannedPageMeta: document.getElementById('scanned-page-meta'),
  selectionSummary: document.getElementById('selection-summary'),
  downloadSelectedBtn: document.getElementById('download-selected-btn'),
  downloadZipBtn: document.getElementById('download-zip-btn'),
  warningsBox: document.getElementById('warnings-box'),
  filterChips: Array.from(document.querySelectorAll('.chip')),
  filterInput: document.getElementById('filter-input'),
  selectAllBtn: document.getElementById('select-all-btn'),
  selectNoneBtn: document.getElementById('select-none-btn'),
  videoList: document.getElementById('video-list'),
  emptyState: document.getElementById('empty-state'),
};

function apiUrl(endpoint) {
  return `${state.backendBase}${endpoint}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return 'Size unknown';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '—';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function getFormatLabel(video) {
  const mime = (video.mimeType || '').toLowerCase();
  if (video.isStream || mime.includes('mpegurl') || /\.m3u8(\?|$)/i.test(video.url)) return 'HLS';
  if (mime.includes('dash') || /\.mpd(\?|$)/i.test(video.url)) return 'DASH';
  if (mime.includes('webm') || /\.webm(\?|$)/i.test(video.url)) return 'WebM';
  if (mime.includes('quicktime') || /\.mov(\?|$)/i.test(video.url)) return 'MOV';
  if (mime.includes('ogg') || /\.(ogv|ogg)(\?|$)/i.test(video.url)) return 'OGG';
  if (mime.includes('mp4') || /\.(mp4|m4v)(\?|$)/i.test(video.url)) return 'MP4';
  return 'Video';
}

function setFeedback(text, kind = 'info') {
  if (!text) {
    els.scanFeedback.hidden = true;
    els.scanFeedback.textContent = '';
    els.scanFeedback.className = 'feedback-bar';
    return;
  }
  els.scanFeedback.hidden = false;
  els.scanFeedback.textContent = text;
  els.scanFeedback.className = `feedback-bar ${kind}`;
}

async function checkEngineHealth() {
  els.backendUrlInput.value = state.backendBase;

  // Try configured backend or same-origin /api/health
  try {
    const res = await fetch(apiUrl('/api/health'), {
      signal: AbortSignal.timeout(2500),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !ct.includes('application/json')) {
      throw new Error('Not a ReelGrab API server');
    }
    const data = await res.json();
    if (!data.ok) throw new Error('Health check returned false');

    state.backendAvailable = true;
    state.cdpAvailable = Boolean(data.cdpAvailable);
    state.browserName = data.browserName || '';

    if (data.cdpAvailable) {
      els.engineStatus.className = 'engine-pill ready';
      els.engineStatusText.textContent = `Chrome DevTools · ${data.browserName}`;
    } else {
      els.engineStatus.className = 'engine-pill fallback';
      els.engineStatusText.textContent = 'Fast HTML Backend';
    }
    return;
  } catch {
    state.backendAvailable = false;
    state.cdpAvailable = false;
    state.browserName = '';
    els.engineStatus.className = 'engine-pill fallback';
    els.engineStatusText.textContent = state.backendBase
      ? 'Backend Unreachable · Static Mode'
      : 'Static Mode (GitHub Pages)';
  }
}

function normalizeStaticCandidates(candidates, pageTitle, baseUrl) {
  const byUrl = new Map();
  let idx = 1;

  for (const item of candidates) {
    if (!item?.url) continue;
    if (!byUrl.has(item.url)) {
      const mimeType = item.mimeType || inferMimeFromUrl(item.url);
      const isStream = isStreamFormat(mimeType, item.url);
      byUrl.set(item.url, {
        id: `vid-${idx++}`,
        url: item.url,
        resolvedUrl: item.url,
        title: item.title || pageTitle,
        filename: '',
        poster: item.poster || '',
        mimeType,
        width: 0,
        height: 0,
        durationSeconds: 0,
        sizeBytes: 0,
        source: item.source || 'HTML',
        sources: item.source ? [item.source] : ['HTML'],
        isBlobOnly: Boolean(item.isBlobOnly),
        isDrm: Boolean(item.isDrm),
        isStream,
        downloadable: !item.isDrm && !item.isBlobOnly,
      });
    }
  }

  const list = Array.from(byUrl.values());
  const seenNames = new Set();
  list.forEach((v, i) => {
    let name = sanitizeFilename(
      deriveFilenameFromUrl(v.url, v.title, v.mimeType, i + 1),
      inferExtFromMime(v.mimeType) || '.mp4',
    );
    if (seenNames.has(name)) {
      const extIdx = name.lastIndexOf('.');
      const base = extIdx > 0 ? name.slice(0, extIdx) : name;
      const ext = extIdx > 0 ? name.slice(extIdx) : '';
      let n = 2;
      while (seenNames.has(`${base}-${n}${ext}`)) n++;
      name = `${base}-${n}${ext}`;
    }
    seenNames.add(name);
    v.filename = name;
  });

  return list;
}

async function probeStaticSizes(videos) {
  await Promise.all(
    videos.map(async (v) => {
      if (!v.downloadable) return;
      try {
        const res = await fetch(v.url, {
          method: 'HEAD',
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return;
        const ct = res.headers.get('content-type');
        if (ct) v.mimeType = ct.split(';')[0].trim().toLowerCase();
        const cl = Number(res.headers.get('content-length'));
        if (cl > 0) v.sizeBytes = cl;
      } catch {
        // Ignore CORS/network HEAD failures in static mode
      }
    }),
  );
}

async function scanInStaticMode(targetUrl) {
  let normalizedUrl = targetUrl.trim();
  if (!/^https?:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `https://${normalizedUrl}`;
  }
  const parsed = new URL(normalizedUrl);

  const res = await fetch(parsed.href, {
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`Page returned HTTP ${res.status} ${res.statusText}`);
  }

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const finalUrl = res.url || parsed.href;

  if (ct.startsWith('video/') || ct.includes('mpegurl')) {
    const sizeBytes = Number(res.headers.get('content-length')) || 0;
    const filename = deriveFilenameFromUrl(finalUrl, '', ct, 1);
    return {
      pageTitle: filename,
      finalUrl,
      engine: 'static-browser',
      warnings: [],
      videos: [
        {
          id: 'vid-1',
          url: finalUrl,
          resolvedUrl: finalUrl,
          title: filename,
          filename,
          poster: '',
          mimeType: ct.split(';')[0].trim(),
          width: 0,
          height: 0,
          durationSeconds: 0,
          sizeBytes,
          source: 'Direct Media URL',
          sources: ['Direct Media URL'],
          isBlobOnly: false,
          isDrm: false,
          isStream: isStreamFormat(ct, finalUrl),
          downloadable: true,
        },
      ],
    };
  }

  const html = await res.text();
  const { pageTitle, candidates } = extractVideosFromHtml(html, finalUrl, {
    includeLinks: els.includeLinksCheck.checked,
  });
  const videos = normalizeStaticCandidates(candidates, pageTitle, finalUrl);
  await probeStaticSizes(videos);

  const warnings = [];
  if (!state.backendAvailable) {
    warnings.push(
      'Running in Static Browser Mode: only static HTML video tags/links are inspected (JS-injected players require connecting a ReelGrab Node backend).',
    );
  }

  return {
    pageTitle: pageTitle || finalUrl,
    finalUrl,
    engine: 'static-browser',
    warnings,
    videos,
  };
}

function getFilteredVideos() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.videos.filter((v) => {
    const fmt = getFormatLabel(v).toLowerCase();
    if (state.filterType === 'mp4' && fmt !== 'mp4') return false;
    if (state.filterType === 'webm' && fmt !== 'webm') return false;
    if (state.filterType === 'stream' && !v.isStream && fmt !== 'hls' && fmt !== 'dash') return false;
    if (q) {
      const hay = `${v.filename} ${v.title} ${v.url}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateCountsAndSummary() {
  const counts = { all: state.videos.length, mp4: 0, webm: 0, stream: 0 };
  for (const v of state.videos) {
    const fmt = getFormatLabel(v).toLowerCase();
    if (fmt === 'mp4') counts.mp4++;
    else if (fmt === 'webm') counts.webm++;
    if (v.isStream || fmt === 'hls' || fmt === 'dash') counts.stream++;
  }
  for (const el of document.querySelectorAll('[data-count]')) {
    const key = el.dataset.count;
    el.textContent = counts[key] ?? 0;
  }

  const selectedVideos = state.videos.filter((v) => state.selectedIds.has(v.id) && v.downloadable);
  const totalBytes = selectedVideos.reduce((acc, v) => acc + (v.sizeBytes || 0), 0);
  const count = selectedVideos.length;
  els.selectionSummary.textContent =
    count === 0
      ? '0 selected'
      : totalBytes > 0
        ? `${count} selected · ${formatBytes(totalBytes)}`
        : `${count} selected`;

  els.downloadSelectedBtn.disabled = count === 0;
  els.downloadSelectedBtn.textContent =
    count > 0 ? `Download Selected (${count})` : 'Download Selected';

  const zipEligible = selectedVideos.filter((v) => !v.isStream);
  els.downloadZipBtn.disabled = zipEligible.length === 0;
}

function renderVideoList() {
  const filtered = getFilteredVideos();
  els.videoList.innerHTML = '';

  if (filtered.length === 0) {
    const emptyRow = document.createElement('div');
    emptyRow.style.padding = '28px 16px';
    emptyRow.style.textAlign = 'center';
    emptyRow.style.color = 'var(--text-muted)';
    emptyRow.textContent = 'No videos match the current filter.';
    els.videoList.appendChild(emptyRow);
    updateCountsAndSummary();
    return;
  }

  for (const video of filtered) {
    const isSelected = state.selectedIds.has(video.id);
    const fmt = getFormatLabel(video);
    const prog = state.progressById.get(video.id);

    const row = document.createElement('div');
    row.className = `video-row${isSelected ? ' selected' : ''}`;
    row.setAttribute('role', 'listitem');
    row.dataset.id = video.id;

    const checkWrap = document.createElement('div');
    checkWrap.className = 'row-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = isSelected;
    cb.disabled = !video.downloadable;
    cb.setAttribute('aria-label', `Select ${video.filename}`);
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedIds.add(video.id);
      else state.selectedIds.delete(video.id);
      row.classList.toggle('selected', cb.checked);
      updateCountsAndSummary();
    });
    checkWrap.appendChild(cb);

    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'thumb-btn';
    thumbBtn.title = video.isDrm ? 'DRM-protected video cannot be previewed' : 'Preview video inline';
    thumbBtn.disabled = video.isDrm || video.isBlobOnly;
    if (video.poster) {
      const img = document.createElement('img');
      img.src = state.backendAvailable
        ? apiUrl(`/api/poster?url=${encodeURIComponent(video.poster)}&referer=${encodeURIComponent(state.finalUrl)}`)
        : video.poster;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => img.remove();
      thumbBtn.appendChild(img);
    }
    const playOverlay = document.createElement('span');
    playOverlay.className = 'thumb-play';
    playOverlay.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="8 5 19 12 8 19 8 5"/></svg>`;
    thumbBtn.appendChild(playOverlay);
    thumbBtn.addEventListener('click', () => openPreview(video));

    const info = document.createElement('div');
    info.className = 'row-info';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'filename-input';
    nameInput.value = video.filename;
    nameInput.title = 'Click to rename download file';
    nameInput.setAttribute('aria-label', 'Download filename');
    nameInput.addEventListener('change', () => {
      video.filename = nameInput.value.trim() || video.filename;
      nameInput.value = video.filename;
    });

    const urlLine = document.createElement('div');
    urlLine.className = 'url-line';
    const urlText = document.createElement('span');
    urlText.className = 'url-text';
    urlText.textContent = video.url;
    urlText.title = video.url;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'icon-btn';
    copyBtn.title = 'Copy video URL';
    copyBtn.setAttribute('aria-label', 'Copy video URL');
    copyBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(video.url);
        copyBtn.title = 'Copied!';
      } catch {
        // ignore clipboard error
      }
    });
    urlLine.append(urlText, copyBtn);

    const badges = document.createElement('div');
    badges.className = 'row-badges';

    const fmtBadge = document.createElement('span');
    fmtBadge.className = 'badge format';
    fmtBadge.textContent = fmt;
    badges.appendChild(fmtBadge);

    for (const srcLabel of video.sources && video.sources.length ? video.sources : [video.source]) {
      const srcBadge = document.createElement('span');
      srcBadge.className = 'badge';
      srcBadge.textContent = srcLabel;
      badges.appendChild(srcBadge);
    }

    if (video.isDrm) {
      const drmBadge = document.createElement('span');
      drmBadge.className = 'badge drm';
      drmBadge.textContent = 'DRM Protected';
      badges.appendChild(drmBadge);
    } else if (video.isBlobOnly) {
      const blobBadge = document.createElement('span');
      blobBadge.className = 'badge stream';
      blobBadge.textContent = 'MSE Blob (No direct file)';
      badges.appendChild(blobBadge);
    } else if (video.isStream) {
      const stBadge = document.createElement('span');
      stBadge.className = 'badge stream';
      stBadge.textContent = 'Playlist Manifest';
      badges.appendChild(stBadge);
    }

    info.append(nameInput, urlLine, badges);

    const metrics = document.createElement('div');
    metrics.className = 'row-metrics';
    const resText = video.width && video.height ? `${video.width}×${video.height}` : '—';
    const durText = formatDuration(video.durationSeconds);
    const sizeText = formatBytes(video.sizeBytes);
    metrics.innerHTML = `
      <span title="Resolution">${resText}</span>
      <span title="Duration">${durText}</span>
      <span title="File size">${sizeText}</span>
    `;

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'secondary-btn small';
    if (!video.downloadable) {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Unavailable';
    } else if (prog?.status === 'downloading') {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Downloading…';
    } else if (video.isHlsDownloadable) {
      dlBtn.textContent = prog?.status === 'done' ? 'Download Again' : 'Download Stream';
      dlBtn.addEventListener('click', () => downloadSingleVideo(video));
    } else if (video.isStream) {
      dlBtn.textContent = 'Save Playlist';
      dlBtn.addEventListener('click', () => downloadSingleVideo(video));
    } else {
      dlBtn.textContent = prog?.status === 'done' ? 'Download Again' : 'Download';
      dlBtn.addEventListener('click', () => downloadSingleVideo(video));
    }
    actions.appendChild(dlBtn);

    if (prog) {
      const progWrap = document.createElement('div');
      progWrap.className = 'row-progress';
      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = `progress-fill${prog.status === 'done' ? ' done' : prog.status === 'error' ? ' error' : ''}`;
      fill.style.width = `${Math.max(4, Math.min(100, prog.percent || 0))}%`;
      track.appendChild(fill);

      const label = document.createElement('span');
      label.className = 'progress-label';
      label.textContent = prog.text;

      progWrap.append(track, label);
      actions.appendChild(progWrap);
    }

    row.append(checkWrap, thumbBtn, info, metrics, actions);
    els.videoList.appendChild(row);
  }

  updateCountsAndSummary();
}

function openPreview(video) {
  state.activePreviewId = video.id;
  els.previewDrawer.hidden = false;
  els.previewTitle.textContent = video.filename || video.title || 'Preview';
  els.previewMeta.textContent = `${getFormatLabel(video)} · ${formatBytes(video.sizeBytes)}`;
  els.previewVideo.src = state.backendAvailable
    ? apiUrl(`/api/preview?url=${encodeURIComponent(video.url)}&referer=${encodeURIComponent(state.finalUrl)}`)
    : video.url;
  els.previewVideo.load();
  els.previewVideo.play().catch(() => {});
  els.previewDrawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closePreview() {
  els.previewVideo.pause();
  els.previewVideo.removeAttribute('src');
  els.previewVideo.load();
  els.previewDrawer.hidden = true;
  state.activePreviewId = null;
}

function triggerBlobDownload(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename || 'video.mp4';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
}

function triggerDirectLinkFallback(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'video.mp4';
  a.target = '_blank';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function fetchStreamToBytes(url, video, onProgress) {
  const res = await fetch(url);
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j.error) errMsg = j.error;
    } catch {}
    throw new Error(errMsg);
  }

  const total = Number(res.headers.get('content-length')) || video.sizeBytes || 0;
  const mime = res.headers.get('content-type') || video.mimeType || 'video/mp4';
  const reader = res.body?.getReader();

  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return { bytes: buf, mime };
  }

  const chunks = [];
  let received = 0;
  let lastPaint = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    const now = performance.now();
    if (onProgress && now - lastPaint > 100) {
      lastPaint = now;
      onProgress(received, total);
    }
  }

  const out = new Uint8Array(received);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return { bytes: out, mime };
}

async function downloadSingleVideo(video) {
  if (!video.downloadable) return;

  state.progressById.set(video.id, {
    status: 'downloading',
    percent: 5,
    text: 'Starting…',
  });
  renderVideoList();

  const endpoint = state.backendAvailable
    ? video.isHlsDownloadable
      ? apiUrl(
          `/api/download-hls?url=${encodeURIComponent(video.url)}&filename=${encodeURIComponent(
            video.filename,
          )}&referer=${encodeURIComponent(state.finalUrl)}`,
        )
      : apiUrl(
          `/api/download?url=${encodeURIComponent(video.url)}&filename=${encodeURIComponent(
            video.filename,
          )}&referer=${encodeURIComponent(state.finalUrl)}`,
        )
    : video.url;

  try {
    // In Static Mode, if this is an unencrypted CORS-enabled HLS .m3u8 playlist, assemble segments in-browser
    if (!state.backendAvailable && video.isStream && /\.m3u8(\?|$)/i.test(video.url)) {
      const mRes = await fetch(video.url);
      if (!mRes.ok) throw new Error(`HTTP ${mRes.status}`);
      let mUrl = mRes.url || video.url;
      let parsed = parseM3u8(await mRes.text(), mUrl);
      if (parsed.type === 'master' && parsed.variants.length > 0) {
        const cRes = await fetch(parsed.variants[0].url);
        if (!cRes.ok) throw new Error(`HTTP ${cRes.status}`);
        mUrl = cRes.url || parsed.variants[0].url;
        parsed = parseM3u8(await cRes.text(), mUrl);
      }
      if (parsed.encrypted) {
        throw new Error(`Encrypted HLS (${parsed.encryptionMethod}) is not supported`);
      }
      if (parsed.segments.length > 0) {
        const segUrls = parsed.initSegmentUrl ? [parsed.initSegmentUrl, ...parsed.segments] : parsed.segments;
        const parts = [];
        for (let i = 0; i < segUrls.length; i++) {
          const sRes = await fetch(segUrls[i]);
          if (!sRes.ok) throw new Error(`Segment HTTP ${sRes.status}`);
          parts.push(new Uint8Array(await sRes.arrayBuffer()));
          const pct = Math.min(99, Math.round(((i + 1) / segUrls.length) * 100));
          state.progressById.set(video.id, { status: 'downloading', percent: pct, text: `${pct}% (${i + 1}/${segUrls.length})` });
          renderVideoList();
        }
        const ext = parsed.initSegmentUrl ? '.mp4' : '.ts';
        const outName = video.filename.replace(/\.m3u8$/i, ext);
        const blob = new Blob(parts, { type: parsed.initSegmentUrl ? 'video/mp4' : 'video/mp2t' });
        triggerBlobDownload(blob, outName.toLowerCase().endsWith(ext) ? outName : `${outName}${ext}`);
        state.progressById.set(video.id, {
          status: 'done',
          percent: 100,
          text: `Saved · ${formatBytes(blob.size)}`,
        });
        renderVideoList();
        return;
      }
    }

    const { bytes, mime } = await fetchStreamToBytes(endpoint, video, (received, total) => {
      const pct = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 50;
      const text = total > 0 ? `${pct}% · ${formatBytes(received)}` : formatBytes(received);
      state.progressById.set(video.id, { status: 'downloading', percent: pct, text });
      renderVideoList();
    });

    const blob = new Blob([bytes], { type: mime });
    triggerBlobDownload(blob, video.filename);

    state.progressById.set(video.id, {
      status: 'done',
      percent: 100,
      text: `Saved · ${formatBytes(blob.size)}`,
    });
  } catch (err) {
    if (!state.backendAvailable) {
      triggerDirectLinkFallback(video.url, video.filename);
      state.progressById.set(video.id, {
        status: 'done',
        percent: 100,
        text: 'Opened direct URL (CORS)',
      });
    } else {
      state.progressById.set(video.id, {
        status: 'error',
        percent: 100,
        text: err.message || 'Download failed',
      });
    }
  }

  renderVideoList();
}

async function downloadSelectedSequentially() {
  const chosen = state.videos.filter((v) => state.selectedIds.has(v.id) && v.downloadable);
  if (chosen.length === 0) return;

  els.downloadSelectedBtn.disabled = true;
  els.downloadZipBtn.disabled = true;
  setFeedback(`Downloading ${chosen.length} selected video(s)…`, 'loading');

  let completed = 0;
  let failed = 0;
  for (const video of chosen) {
    await downloadSingleVideo(video);
    const st = state.progressById.get(video.id);
    if (st?.status === 'done') completed++;
    else failed++;
  }

  setFeedback(
    failed === 0
      ? `Finished downloading ${completed} video(s).`
      : `Completed ${completed} video(s), ${failed} failed.`,
    failed > 0 ? 'error' : 'info',
  );
  updateCountsAndSummary();
}

async function downloadSelectedAsZip() {
  const chosen = state.videos.filter(
    (v) => state.selectedIds.has(v.id) && v.downloadable && !v.isStream,
  );
  if (chosen.length === 0) return;

  els.downloadSelectedBtn.disabled = true;
  els.downloadZipBtn.disabled = true;
  setFeedback(`Packaging ${chosen.length} video(s) into a .zip archive…`, 'loading');

  const safeTitle = (state.pageTitle || 'videos')
    .replace(/[^a-z0-9-_]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const archiveName = `${safeTitle || 'reelgrab-videos'}.zip`;

  try {
    if (state.backendAvailable) {
      const res = await fetch(apiUrl('/api/download-zip'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          archiveName,
          items: chosen.map((v) => ({
            url: v.url,
            filename: v.filename,
            referer: state.finalUrl,
          })),
        }),
      });
      if (!res.ok) {
        throw new Error(`Archive request failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      triggerBlobDownload(blob, archiveName);
      setFeedback(`Saved ${archiveName} (${formatBytes(blob.size)}).`, 'info');
    } else {
      const zipEntries = [];
      for (const video of chosen) {
        const { bytes } = await fetchStreamToBytes(video.url, video);
        zipEntries.push({ filename: video.filename, data: bytes });
      }
      const zipBlob = buildZipBlob(zipEntries);
      triggerBlobDownload(zipBlob, archiveName);
      setFeedback(`Saved ${archiveName} (${formatBytes(zipBlob.size)}).`, 'info');
    }
  } catch (err) {
    setFeedback(
      state.backendAvailable
        ? err.message || 'Failed to build .zip archive'
        : `Could not bundle cross-origin videos into .zip in Static Mode (${err.message}). Connect a ReelGrab backend or download individually.`,
      'error',
    );
  } finally {
    updateCountsAndSummary();
  }
}

function presentScanResults(data) {
  state.pageTitle = data.pageTitle || data.finalUrl;
  state.finalUrl = data.finalUrl;
  state.engine = data.engine;
  state.videos = data.videos || [];
  state.selectedIds.clear();
  state.progressById.clear();

  for (const v of state.videos) {
    if (v.downloadable && !v.isStream) {
      state.selectedIds.add(v.id);
    }
  }

  if (data.warnings && data.warnings.length > 0) {
    els.warningsBox.hidden = false;
    els.warningsBox.textContent = data.warnings.join(' ');
  } else {
    els.warningsBox.hidden = true;
    els.warningsBox.textContent = '';
  }

  const engineLabel =
    data.engine === 'chrome-devtools'
      ? `Chrome DevTools (${data.browserName || 'Headless'})`
      : data.engine === 'fast-html'
        ? 'Fast HTML Backend'
        : data.engine === 'pasted-html'
          ? 'Pasted HTML'
          : 'Static Browser Mode';

  els.scannedPageTitle.textContent = state.pageTitle || 'Discovered Videos';
  els.scannedPageMeta.textContent = `${state.videos.length} found via ${engineLabel} · ${state.finalUrl}`;

  if (state.videos.length === 0) {
    els.resultsSection.hidden = true;
    els.emptyState.hidden = false;
    setFeedback('No downloadable video elements or media streams were detected on that page.', 'info');
  } else {
    els.emptyState.hidden = true;
    els.resultsSection.hidden = false;
    setFeedback(`Found ${state.videos.length} video(s). Select the ones you want and download.`, 'info');
    renderVideoList();
  }
}

async function runScan(targetUrl) {
  const trimmed = (targetUrl || '').trim();
  if (!trimmed) {
    setFeedback('Please enter a web page URL to scan.', 'error');
    els.urlInput.focus();
    return;
  }

  closePreview();
  els.scanBtn.disabled = true;
  els.tryDemoBtn.disabled = true;
  setFeedback(
    !state.backendAvailable
      ? 'Fetching page directly in Static Browser Mode…'
      : state.mode === 'fast'
        ? 'Scanning page HTML for videos…'
        : 'Inspecting page with Chrome DevTools Protocol…',
    'loading',
  );

  try {
    const normalizedCheck = trimmed.startsWith('http') ? trimmed : `https://${trimmed}`;
    let parsedTargetHost = '';
    try {
      parsedTargetHost = new URL(normalizedCheck).hostname.toLowerCase();
    } catch {}
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(parsedTargetHost)) {
      throw new Error(
        'YouTube videos cannot be downloaded with ReelGrab: YouTube uses split/protected MSE blob streams, anti-bot tokens, and prohibits downloading under its Terms of Service. Try a page with direct HTML5 videos (<video>, .mp4, .webm) or unencrypted HLS (.m3u8) streams.',
      );
    }

    let data;
    if (state.backendAvailable) {
      const res = await fetch(apiUrl('/api/scan'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: trimmed,
          mode: state.mode,
          includeLinks: els.includeLinksCheck.checked,
        }),
      });
      data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Scan failed (HTTP ${res.status})`);
      }
    } else {
      data = await scanInStaticMode(trimmed);
    }
    presentScanResults(data);
  } catch (err) {
    if (!state.backendAvailable && err instanceof TypeError) {
      setFeedback(
        'Direct browser fetch was blocked by the target site’s CORS policy in Static Mode. Use "Paste HTML" or connect a ReelGrab backend from the top-right status pill.',
        'error',
      );
    } else {
      setFeedback(err.message || 'Could not scan that page.', 'error');
    }
  } finally {
    els.scanBtn.disabled = false;
    els.tryDemoBtn.disabled = false;
  }
}

async function runPasteExtract() {
  const html = els.pasteHtmlInput.value;
  if (!html.trim()) {
    setFeedback('Paste the web page HTML source first.', 'error');
    els.pasteHtmlInput.focus();
    return;
  }

  const baseRaw = els.pasteBaseUrl.value.trim() || window.location.href;
  let baseUrl = window.location.href;
  try {
    baseUrl = new URL(/^https?:\/\//i.test(baseRaw) ? baseRaw : `https://${baseRaw}`).href;
  } catch {
    baseUrl = window.location.href;
  }

  closePreview();
  const { pageTitle, candidates } = extractVideosFromHtml(html, baseUrl, {
    includeLinks: els.includeLinksCheck.checked,
  });
  const videos = normalizeStaticCandidates(candidates, pageTitle, baseUrl);
  await probeStaticSizes(videos);

  presentScanResults({
    pageTitle: pageTitle || 'Pasted HTML Document',
    finalUrl: baseUrl,
    engine: 'pasted-html',
    warnings: [],
    videos,
  });
}

// Event wiring
els.engineStatus.addEventListener('click', () => {
  els.backendPanel.hidden = !els.backendPanel.hidden;
  if (!els.backendPanel.hidden) els.backendUrlInput.focus();
});

els.backendForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = els.backendUrlInput.value.trim().replace(/\/+$/, '');
  if (val && !/^https?:\/\//i.test(val)) {
    setFeedback('Backend URL must start with http:// or https://', 'error');
    return;
  }
  state.backendBase = val;
  if (val) localStorage.setItem(STORAGE_BACKEND_KEY, val);
  else localStorage.removeItem(STORAGE_BACKEND_KEY);

  await checkEngineHealth();
  if (val && !state.backendAvailable) {
    setFeedback(`Could not reach ReelGrab backend at ${val}. Running in Static Mode.`, 'error');
  } else if (state.backendAvailable) {
    setFeedback(`Connected to ReelGrab backend${val ? ` at ${val}` : ''}.`, 'info');
    els.backendPanel.hidden = true;
  } else {
    setFeedback('Switched to Static Mode (GitHub Pages compatible).', 'info');
    els.backendPanel.hidden = true;
  }
});

els.backendClearBtn.addEventListener('click', async () => {
  state.backendBase = '';
  els.backendUrlInput.value = '';
  localStorage.removeItem(STORAGE_BACKEND_KEY);
  await checkEngineHealth();
  els.backendPanel.hidden = true;
  setFeedback(
    state.backendAvailable
      ? 'Using same-origin ReelGrab backend.'
      : 'Using Static Browser Mode.',
    'info',
  );
});

els.togglePasteBtn.addEventListener('click', () => {
  els.pasteDrawer.hidden = !els.pasteDrawer.hidden;
  if (!els.pasteDrawer.hidden) els.pasteHtmlInput.focus();
});

els.extractHtmlBtn.addEventListener('click', runPasteExtract);

els.urlInput.addEventListener('input', () => {
  els.clearUrlBtn.hidden = !els.urlInput.value;
});

els.clearUrlBtn.addEventListener('click', () => {
  els.urlInput.value = '';
  els.clearUrlBtn.hidden = true;
  els.urlInput.focus();
});

for (const btn of els.modeButtons) {
  btn.addEventListener('click', () => {
    state.mode = btn.dataset.mode;
    for (const b of els.modeButtons) {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }
  });
}

els.scanForm.addEventListener('submit', (e) => {
  e.preventDefault();
  runScan(els.urlInput.value);
});

const scanDemoPage = () => {
  const demoUrl = new URL('./demo/', window.location.href).href;
  els.urlInput.value = demoUrl;
  els.clearUrlBtn.hidden = false;
  runScan(demoUrl);
};

els.tryDemoBtn.addEventListener('click', scanDemoPage);
els.emptyDemoBtn.addEventListener('click', scanDemoPage);

els.closePreviewBtn.addEventListener('click', closePreview);
els.previewDownloadBtn.addEventListener('click', () => {
  const video = state.videos.find((v) => v.id === state.activePreviewId);
  if (video) downloadSingleVideo(video);
});

for (const chip of els.filterChips) {
  chip.addEventListener('click', () => {
    state.filterType = chip.dataset.filter;
    for (const c of els.filterChips) c.classList.toggle('active', c === chip);
    renderVideoList();
  });
}

els.filterInput.addEventListener('input', () => {
  state.searchQuery = els.filterInput.value;
  renderVideoList();
});

els.selectAllBtn.addEventListener('click', () => {
  for (const v of getFilteredVideos()) {
    if (v.downloadable) state.selectedIds.add(v.id);
  }
  renderVideoList();
});

els.selectNoneBtn.addEventListener('click', () => {
  for (const v of getFilteredVideos()) {
    state.selectedIds.delete(v.id);
  }
  renderVideoList();
});

els.downloadSelectedBtn.addEventListener('click', downloadSelectedSequentially);
els.downloadZipBtn.addEventListener('click', downloadSelectedAsZip);

checkEngineHealth();

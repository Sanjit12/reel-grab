import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../server.js';
import { getDemoVideoBuffer } from '../lib/demo-media.js';
import { buildZipBlob } from '../public/shared/browser-zip.js';

let server;
let baseUrl;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('GET /api/health reports server and browser engine status', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(typeof data.cdpAvailable, 'boolean');
});

test('POST /api/scan rejects missing URL with 400', async () => {
  const res = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: '' }),
  });
  assert.equal(res.status, 400);
});

test('POST /api/scan (fast mode) extracts static videos from /demo', async () => {
  const res = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${baseUrl}/demo`, mode: 'fast' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.engine, 'fast-html');
  const urls = data.videos.map((v) => v.url);
  assert.ok(urls.some((u) => u.endsWith('/demo/media/ocean-aerial.mp4')));
  assert.ok(urls.some((u) => u.endsWith('/demo/media/studio-reel.mp4')));
  assert.ok(data.videos.every((v) => v.sizeBytes > 0 && v.downloadable));
});

test('POST /api/scan (cdp mode) captures static and JS-injected videos from /demo', async (t) => {
  const healthRes = await fetch(`${baseUrl}/api/health`);
  const health = await healthRes.json();
  if (!health.cdpAvailable) {
    t.skip('No local Chrome/Edge binary available in this environment');
    return;
  }

  const res = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${baseUrl}/demo`, mode: 'cdp', waitMs: 1200 }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.engine, 'chrome-devtools');

  const urls = data.videos.map((v) => v.url);
  assert.ok(urls.some((u) => u.endsWith('/demo/media/ocean-aerial.mp4')));
  assert.ok(urls.some((u) => u.endsWith('/demo/media/studio-reel.mp4')));
  assert.ok(
    urls.some((u) => u.endsWith('/demo/media/time-lapse-grid.mp4')),
    'CDP scan should capture the dynamically JS-injected video',
  );

  const ocean = data.videos.find((v) => v.url.endsWith('/demo/media/ocean-aerial.mp4'));
  assert.equal(ocean.width, 128);
  assert.equal(ocean.height, 80);
  assert.ok(ocean.durationSeconds >= 2);
  assert.ok(ocean.sizeBytes > 1000);
});

test('GET /api/preview supports HTTP Range requests for inline video seeking', async () => {
  const mediaUrl = `${baseUrl}/demo/media/ocean-aerial.mp4`;
  const res = await fetch(`${baseUrl}/api/preview?url=${encodeURIComponent(mediaUrl)}`, {
    headers: { Range: 'bytes=0-63' },
  });
  assert.equal(res.status, 206);
  assert.match(res.headers.get('content-range') || '', /^bytes 0-63\/\d+$/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.length, 64);
  assert.equal(buf.subarray(4, 8).toString('ascii'), 'ftyp');
});

test('GET /api/download streams exact video bytes with Content-Disposition attachment', async () => {
  const mediaUrl = `${baseUrl}/demo/media/studio-reel.mp4`;
  const res = await fetch(
    `${baseUrl}/api/download?url=${encodeURIComponent(mediaUrl)}&filename=${encodeURIComponent('custom-reel.mp4')}`,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.match(res.headers.get('content-disposition') || '', /attachment; filename="custom-reel\.mp4"/);

  const downloaded = Buffer.from(await res.arrayBuffer());
  const expected = getDemoVideoBuffer('studio-reel.mp4');
  assert.equal(downloaded.length, expected.length);
  assert.ok(downloaded.equals(expected));
});

test('POST /api/download-zip streams a valid ZIP archive of selected videos', async () => {
  const res = await fetch(`${baseUrl}/api/download-zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      archiveName: 'demo-selection.zip',
      items: [
        { url: `${baseUrl}/demo/media/ocean-aerial.mp4`, filename: 'ocean-aerial.mp4' },
        { url: `${baseUrl}/demo/media/studio-reel.mp4`, filename: 'studio-reel.mp4' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.match(res.headers.get('content-disposition') || '', /demo-selection\.zip/);

  const zipBuf = Buffer.from(await res.arrayBuffer());
  // Local file header signature PK\x03\x04
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
  // End of central directory signature PK\x05\x06 at tail
  assert.equal(zipBuf.readUInt32LE(zipBuf.length - 22), 0x06054b50);
  // Total entries in central directory = 2
  assert.equal(zipBuf.readUInt16LE(zipBuf.length - 12), 2);
  assert.ok(zipBuf.includes(Buffer.from('ocean-aerial.mp4', 'utf8')));
  assert.ok(zipBuf.includes(Buffer.from('studio-reel.mp4', 'utf8')));
});

test('API supports CORS preflight and headers for GitHub Pages frontend connections', async () => {
  const preflight = await fetch(`${baseUrl}/api/scan`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://example.github.io',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://example.github.io');

  const health = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://example.github.io' },
  });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), 'https://example.github.io');
});

test('browser-zip builds a valid ZIP Blob for Static GitHub Pages mode', async () => {
  const ocean = getDemoVideoBuffer('ocean-aerial.mp4');
  const blob = buildZipBlob([{ filename: 'ocean-aerial.mp4', data: ocean }]);
  const buf = Buffer.from(await blob.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  assert.equal(buf.readUInt16LE(buf.length - 12), 1);
  assert.ok(buf.includes(Buffer.from('ocean-aerial.mp4', 'utf8')));
});

test('public assets use relative paths for subpath hosting on github.io', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  assert.match(html, /href="\.\/styles\.css/);
  assert.match(html, /src="\.\/app\.js/);
  assert.match(html, /href="\.\/demo\/"/);
});

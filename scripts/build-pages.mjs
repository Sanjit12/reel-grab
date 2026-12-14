import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEMO_POSTERS,
  DEMO_VIDEOS,
  getDemoVideoBuffer,
  renderDemoPageHtml,
  renderDemoPosterSvg,
} from '../lib/demo-media.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });
fs.cpSync(PUBLIC_DIR, DIST_DIR, { recursive: true });

// Disable Jekyll processing on GitHub Pages
fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '');

// Generate static demo gallery for GitHub Pages
const demoDir = path.join(DIST_DIR, 'demo');
const mediaDir = path.join(demoDir, 'media');
const posterDir = path.join(demoDir, 'poster');
fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(posterDir, { recursive: true });

fs.writeFileSync(path.join(demoDir, 'index.html'), renderDemoPageHtml(), 'utf8');

for (const name of Object.keys(DEMO_VIDEOS)) {
  const buf = getDemoVideoBuffer(name);
  if (buf) {
    fs.writeFileSync(path.join(mediaDir, name), buf);
  }
}

for (const [name, spec] of Object.entries(DEMO_POSTERS)) {
  fs.writeFileSync(
    path.join(posterDir, name),
    renderDemoPosterSvg(spec.label, spec.bg1, spec.bg2),
    'utf8',
  );
}

console.log(`Built static GitHub Pages bundle in ${DIST_DIR}`);

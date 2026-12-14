# ReelGrab

Web application for inspecting web pages, selecting discovered videos, previewing clips inline, and downloading them individually or as a `.zip` archive.

## Features

- **Chrome DevTools Protocol Scanning** (with Node backend): Launches headless Chrome/Edge via CDP to capture rendered `<video>` / `<source>` tags, JavaScript-injected players, network media responses, OpenGraph/Twitter meta tags, and JSON-LD `VideoObject` entries.
- **Static GitHub Pages Mode**: Works directly as a static site on `*.github.io` with:
  - Built-in static demo gallery (`./demo/`)
  - Direct scanning for CORS-enabled pages
  - **Paste HTML** extractor (paste raw HTML from any page to extract, preview, and download videos without a backend)
  - In-browser `.zip` packaging for selected videos
- **Optional Remote / Local Backend Connection**: From the hosted `github.io` site, click the top-right status pill (**Static Mode (GitHub Pages)**) to connect a local (`http://127.0.0.1:3456`) or cloud-hosted ReelGrab Node server for full Chrome DevTools scanning and cross-origin streaming downloads.

## Local Development

Requires Node.js 22+ (zero external npm dependencies).

```bash
npm start
```

Open `http://127.0.0.1:3456/` in your browser.

Run tests:

```bash
npm test
```

Build the static GitHub Pages bundle into `dist/`:

```bash
npm run build
```

## Deploy to GitHub & GitHub Pages (`*.github.io`)

1. Create a new repository on GitHub (for example, `reelgrab`).
2. Push this project to the `main` branch:

```bash
git init -b main
git add .
git commit -m "Initial ReelGrab release"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

3. In your GitHub repository, go to **Settings → Pages → Build and deployment → Source** and select **GitHub Actions**.
4. The workflow in `.github/workflows/deploy-pages.yml` automatically runs `npm test`, builds `dist/` via `npm run build`, and deploys to `https://<your-username>.github.io/<your-repo>/`.

# Splicer Lab

**A fast, fully local desktop photo editor** for macOS, Windows, and Linux. Library, non-destructive RAW & photo development, local AI retouching, precision crop, and size-targeted export — in one lightweight app.

[![Latest Release](https://img.shields.io/github/v/release/helgiforest/splicer-lab?color=f3c34f&label=release)](https://github.com/helgiforest/splicer-lab/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-1c1f26)
![Offline](https://img.shields.io/badge/100%25-local%20%26%20offline-2b303b)

**[Download Latest Release →](https://github.com/helgiforest/splicer-lab/releases/latest)**

---

## Philosophy

- **100% local, zero cloud.** No accounts, no subscriptions, no telemetry. Your photos never leave your machine — including AI retouching, which runs entirely locally.
- **Your folders, untouched.** No proprietary catalog lock-in. Splicer Lab mirrors your real folders on disk, keeps every edit non-destructive, and never modifies originals.
- **Fast and focused.** Built for the core workflow — culling, color, tone, retouching, cropping, and exporting — without bloated workspaces or sluggish UI.

---

## Features

### Library
- Mirrors your real folders on disk and stays in sync automatically.
- Collapsible folder tree with cover thumbnails and hover contact-sheet previews.
- Star ratings (`0`–`5`), Edited filter, dark/light themes, EXIF info panel, and multi-select batch export or reset.
- Removing a folder from the sidebar never deletes files from disk.

### Develop
- **Color & Light:** White Balance (with `W` eyedropper), Vibrance, Saturation, Exposure, Contrast, Highlights, Shadows, Whites, Blacks, Texture, Clarity, Dehaze.
- **Advanced Tone & Color:** Tone Curve (RGB + per-channel point curves), HSL Color Mixer, 3-way Color Grading (Shadows / Midtones / Highlights), Vignette, Grain, Sharpening, Noise Reduction.
- **Live Feedback:** HiDPI Retina histogram with clipping indicators (plus a floating overlay when scrolled down) and instant Before/After compare (`\`).

### Retouch
- **Remove:** paint over unwanted objects to rebuild the background locally. Three modes:
  - **Basic** — fast algorithmic content-aware fill.
  - **Fast** — local MI-GAN neural inpainting (bundled).
  - **Max** — local LaMa neural inpainting for larger objects (optional one-time 208 MB open-source model download, only with your consent).
- **Heal:** copies surrounding texture while matching local light and color.
- **Clone Stamp:** raw pixel-for-pixel copy with size, feather, and opacity controls.
- **Red-Eye Removal:** click or drag to detect and naturally darken red pupils.

### Crop & Straighten
- Aspect presets (`Free`, `Original`, `1:1`, `3:2`, `4:3`, `16:9`, `4:5`, flippable), rule-of-thirds grid, 90° rotation, ±45° fine leveling, and **Auto Straighten**.

### Export
- **Size-targeted export:** enter a target size (e.g. `9 MB`) and Splicer Lab finds the highest quality that fits under it, with a live size estimate.
- MozJPEG, WebP, and PNG output, plus reusable **Export Presets** for one-click batch export.

### Formats & Performance
- Proxy pyramid + on-demand 1:1 tiles keep 200 MP+ files smooth when panning and zooming.
- Supports JPEG, PNG, WebP, AVIF, GIF, BMP, TIFF, HEIC/HEIF, and camera RAW (`CR2`, `CR3`, `NEF`, `ARW`, `ORF`, `RW2`, `RAF`, `DNG`, `PEF`, and more).
- Built-in one-click updates directly from GitHub Releases (no re-installing).

---

## Download & Install

Download the installer for your platform from **[Releases → Latest](https://github.com/helgiforest/splicer-lab/releases/latest)**:

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon)** | `Splicer.Lab-X.X.X-arm64.dmg` | Drag to Applications *(ignore `-mac.zip`, used for auto-updates)* |
| **Windows 10/11** | `Splicer Lab Setup X.X.X.exe` | Standard installer |
| **Linux** | `Splicer Lab-X.X.X.AppImage` | Portable, no install needed |

### First-launch notes (unsigned builds)

Splicer Lab is not signed with a paid developer certificate, so your OS will show a one-time warning on first launch:

- **macOS:** drag `Splicer Lab.app` to `Applications`, then clear the download quarantine flag once in Terminal:
  ```bash
  xattr -cr "/Applications/Splicer Lab.app"
  ```
  Future updates install in one click directly inside the app without repeating this step.
- **Windows:** if SmartScreen appears, click **More info → Run anyway**.
- **Linux:**
  ```bash
  chmod +x "Splicer Lab"*.AppImage
  ./"Splicer Lab"*.AppImage
  ```
  *(If FUSE is missing: `sudo apt install libfuse2`.)*

---

## Shortcuts

All shortcuts work by physical key position regardless of keyboard layout.

| Key | Action |
|---|---|
| `Enter` / `Esc` | Apply edits / return to library |
| `←` `→` | Previous / next photo |
| `\` (hold) | Compare before / after |
| `Space` (hold) | Pan canvas |
| `W` | White-balance eyedropper |
| `S` | Clone Stamp |
| `[` `]` | Rotate 90° (or resize brush while retouching) |
| `1`–`5`, `0` | Set / clear star rating |
| `Ctrl/Cmd + Z` / `Shift + Z` | Undo / redo |
| Double-click slider | Reset slider to 0 |
| Double-click canvas | Fit photo to window |

---

## Build from Source

Requires [Node.js](https://nodejs.org) 18+.

```bash
git clone https://github.com/helgiforest/splicer-lab.git
cd splicer-lab
npm install
npm start          # build and run locally
npm run dist       # build installer into release/
```

Stack: Electron, React, Vite, WebGL, `sharp` / libvips (MozJPEG), `dcraw`, ONNX Runtime.

---

## Third-Party Models & Runtime

- **MI-GAN** (`electron/models/migan_pipeline_v2.onnx`) — Picsart AI Research, MIT License (`electron/models/LICENSE-MIGAN`).
- **LaMa** (downloaded on demand from `Carve/LaMa-ONNX`) — Samsung AI Center (`advimman/lama`), Apache License 2.0 (`electron/models/LICENSE-LAMA`).
- **ONNX Runtime** — Microsoft Corporation, MIT License.

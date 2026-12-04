# Stage Metronome

A zero-dependency, offline-ready metronome and setlist manager built for live gigs and rehearsals on iPhone, iPad, Android, and desktop browsers.

**Live App:** https://mckyrosenthal.github.io/metronome/

## Install on iPhone / iPad (Safari)
1. Open the live link above in **Safari**.
2. Tap **Share** (`↑`) → **Add to Home Screen** → **Add**.
3. Open it once while online to cache the files—after that, it runs full-screen and 100% offline.

## Install on Android (Chrome)
1. Open the live link above in **Chrome**.
2. Tap the **three-dot menu (`⋮`)** in the top-right → **Add to Home screen** → **Install** *(or tap the automatic "Install" banner if prompted)*.
3. Open it once while online to cache the files—after that, it runs full-screen and 100% offline.

## Key Features
- **Sample-accurate timing:** Web Audio API lookahead scheduler with instant `pointerdown` response and studio limiter output.
- **Stage controls:** `4/4`, `3/4`, and `6/8` meters; per-beat **Accent / Normal / Mute**; **8ths, Triplets, 16ths, Shuffle** subdivisions; 4 synthesized click sounds; **Tap Tempo**; direct BPM typing.
- **Silent count-ins & Stage Mode:** One-tap **Mute** + Master Volume slider, **Big Flash** peripheral screen strobe, and a stripped-down **Stage Mode** optimized for Landscape.
- **Bluetooth Sync:** Collapsible visual delay offset (`0–300 ms`), 6-tap median ear calibrator, and optional `-90 dB` keep-alive stream.
- **Setlist Manager & Sync:** Multiple setlists with BPM, meter, accents, and stage notes; auto-saved locally with one-tap **JSON/CSV** export/import and optional **2-Way Google Sheets Sync** via Apps Script.
- **Stage reliability:** Screen Wake Lock while playing, Lock-Screen Media Session support, headphone route-change recovery, and 3 dark themes (`Hardware`, `Stage Neon`, `Minimal Pro`).

## Files
- `index.html` — Page layout and controls
- `style.css` — Dark themes, responsive iPad/iPhone/Landscape layouts, Stage Mode, and visual beat indicators
- `app.js` — Web Audio scheduler, visual sync loop, Bluetooth calibrator, Wake Lock, setlist manager, and Google Sheets sync
- `google-apps-script.gs` — Optional Google Apps Script template for 2-way Google Sheets sync
- `manifest.json` & `icon.svg` — Home Screen PWA metadata and icon
- `sw.js` — Offline caching Service Worker

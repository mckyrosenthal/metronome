# Stage Metronome

A zero-dependency, offline-ready metronome and setlist manager built for live gigs and rehearsals on iPhone and iPad.

**Live App:** https://mckyrosenthal.github.io/metronome/

## Install on iPhone / iPad
1. Open the live link above in **Safari**.
2. Tap **Share** (`↑`) → **Add to Home Screen**.
3. Open it once while online to cache the files—after that, it runs 100% offline.

## Key Features
- **Sample-accurate timing:** Web Audio API lookahead scheduler (no drifting JS timers).
- **Stage controls:** `4/4`, `3/4`, and `6/8` meters; per-beat **Accent / Normal / Mute**; **8ths, Triplets, 16ths, Shuffle** subdivisions; **Tap Tempo**; direct BPM typing.
- **Bluetooth Sync:** Collapsible visual delay offset (`0–300 ms`), 6-tap median ear calibrator, and optional `-90 dB` keep-alive stream.
- **Setlist Manager:** Multiple setlists with BPM, meter, accents, and stage notes; auto-saved locally with one-tap **JSON** and **CSV** export/import.
- **Stage reliability:** Screen Wake Lock while playing and 3 dark themes (`Hardware`, `Stage Neon`, `Minimal Pro`).

## Files
- `index.html` — Page layout and controls
- `style.css` — Dark themes, responsive iPad/iPhone layout, and visual beat indicators
- `app.js` — Web Audio scheduler, visual sync loop, Bluetooth calibrator, Wake Lock, and setlist manager
- `manifest.json` & `icon.svg` — iOS Home Screen app metadata and icon
- `sw.js` — Offline caching Service Worker

# NatyaVault — standing notes for anyone working on this repo

## The app is installable, and that is a feature to keep
- `public/manifest.webmanifest` (name, standalone display, 192/512/maskable icons) plus the iOS
  `apple-touch-icon` / `apple-mobile-web-app-capable` tags in `index.html` are what make
  **Add to Home Screen** work. Do not remove or rename them.
- The in-app steps live in `src/components/AddToHomeScreenDialog.tsx` (iOS: Share → Add to Home
  Screen; Android/desktop: the ⋮ / ☰ menu → Add to home screen), and the first-run tour ends on
  that step (`src/lib/install.ts`).
- Check new features in standalone mode too: no browser chrome, iPhone safe-area edges, and the
  back gesture.
- `public/sw.js` registers only when notifications are switched on, and caches nothing on purpose
  so a redeploy never serves a stale app. The installed app therefore still needs a connection;
  offline playback would have to be added deliberately.

## Media and storage
- Video and audio bytes live in Google Drive; the vault holds references. Photos and documents are
  never vault media.
- Storage must never grow because of a conversion: a shrunk clip replaces the original, and the
  original is deleted only after the smaller file is saved.
- Files of 250 MB or more are inspected first and shrunk to 1080p only when they are above 1080p or
  heavier than 10 Mbps.

## Long jobs
- Shrinking and uploading run in the tab. They keep going across in-app navigation through the job
  store (`src/lib/media-jobs.ts`) and show in the corner card (`src/components/job-dock.tsx`).
- A closed tab loses the work: the page warns before closing, and the screen wake lock keeps a phone
  from suspending it mid-conversion.

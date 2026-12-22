# MS-70CDR web flasher

Updates a Zoom MultiStomp **MS-70CDR** (the original model, not the MS-70CDR+) from Chrome or
Edge using Web MIDI. It does the same job as Zoom's Windows/Mac updater, without installing
anything.

- No Zoom firmware is included. You drop **your own copy** of Zoom's official
  `ZOOM MS-70CDR v2.10 Updater.exe`, and the page reads the firmware out of it inside your browser.
- The firmware is checked against the SHA-256 hashes of the official 2.10 release. Modified
  updaters (such as MIDISTOMP builds) are accepted only if their layout matches the MS-70CDR and
  you tick a confirmation box.
- **The boot code is not rewritten by default.** That keeps update mode working even if an
  update is interrupted.
- Includes a simulator, so you can test the whole flow without a pedal.

## Use

1. Open the page (GitHub Pages, or `python -m http.server` in this folder and visit
   `http://localhost:8000`). Web MIDI needs `https://` or `localhost`.
2. Drop the updater .exe.
3. Remove the batteries and power adapter. Hold both cursor keys while plugging in USB, until the screen shows
   **FIRMWARE UPDATE**.
4. Click **Allow MIDI access** (allow SysEx), then **Test connection**, then **Start update**.

## Files

- `index.html`: the page
- `core.js`: protocol, PE resource reader, simulator (also loads in Node for tests)
- `PROTOCOL.md`: how the update protocol works
- `test/run.js`: Node tests (`node test/run.js "path/to/ZOOM MS-70CDR v2.10 Updater.exe"`)

Unofficial; not affiliated with Zoom Corporation. Use at your own risk.

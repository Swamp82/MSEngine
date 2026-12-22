# MS-70CDR web flasher

Updates a Zoom MultiStomp **MS-70CDR** (the original model, not the MS-70CDR+) from Chrome or
Edge using Web MIDI, with either **Zoom's stock 2.10 firmware** or **MIDISTOMP**. Nothing needs
installing.

**Live page:** https://swamp82.github.io/MSEngine/

- No Zoom firmware is included. You drop **your own copy** of Zoom's official download
  (`MS-70CDR_v2.10_Win_E.zip`, or the `Updater.exe` inside it), and the page reads the
  firmware out of it inside your browser.
- The updater is checked against the SHA-256 of Zoom's official 2.10 release.
- **The boot code is not rewritten by default.** That keeps update mode working even if an
  update is interrupted.
- Includes a simulator, so you can test the whole flow without a pedal.

## MIDISTOMP

[MIDISTOMP](https://github.com/matujuice/zoom-ms-midistomp) is custom firmware for the MS-70CDR
by **Luca ([@matujuice](https://github.com/matujuice))**, released under the MIT licence. All
credit for it goes to him.

This page does not contain MIDISTOMP either. When you pick it, the page downloads Luca's builder
from his GitHub at a fixed commit (`065e700`, MIDISTOMP V2.0.5) and runs it **unmodified** in the
browser with [Pyodide](https://pyodide.org) (Python in WebAssembly), on your own copy of Zoom's
updater. That is exactly what his MIDISTOMP-builder program does. The result is checked against
the output of his builder (ignoring the build date, which his builder stamps into each build).
His builder skips the boot code and the effects steps, so your installed effects stay.

For how to use MIDISTOMP, read his [user guide](https://github.com/matujuice/zoom-ms-midistomp#readme).
Report MIDISTOMP bugs [on his issues page](https://github.com/matujuice/zoom-ms-midistomp/issues),
and problems with this page here.

## Use

1. Open the page (GitHub Pages, or `python -m http.server` in this folder and visit
   `http://localhost:8000`). Web MIDI needs `https://` or `localhost`.
2. Drop Zoom's .zip and choose **Zoom stock 2.10** or **MIDISTOMP**.
3. Remove the batteries and power adapter. Hold both cursor keys while plugging in USB, until the screen shows
   **FIRMWARE UPDATE**.
4. Click **Allow MIDI access** (allow SysEx), then **Test connection**, then **Start update**.

## Files

- `index.html`: the page
- `core.js`: protocol, updater reader (PE resources, step table, zip), simulator; also loads in Node
- `midistomp.js`: runs Luca's MIDISTOMP builder in the browser
- `PROTOCOL.md`: how the update protocol works
- `test/run.js`: Node tests, `node test/run.js <Updater.exe> [<Zoom .zip>] [<MIDISTOMP Updater.exe>]`

Unofficial; not affiliated with Zoom Corporation or with the MIDISTOMP project. Use at your own risk.

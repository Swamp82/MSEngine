/*
 * Builds the MIDISTOMP updater in the browser.
 *
 * MIDISTOMP is custom firmware for the Zoom MS-70CDR by Luca (GitHub: matujuice),
 * MIT licence: https://github.com/matujuice/zoom-ms-midistomp
 *
 * Nothing of MIDISTOMP or Zoom is stored in this repository. This file downloads
 * Luca's builder (Python) from his GitHub at one fixed commit, runs it unmodified
 * with Pyodide (Python compiled to WebAssembly), and applies it to the user's own
 * copy of Zoom's updater, exactly like his MIDISTOMP-builder program does.
 */
(function (root) {
  'use strict';

  const COMMIT = '065e7003dff0ed25aa34feba315cadbc020ff794';
  const REPO = 'https://github.com/matujuice/zoom-ms-midistomp';
  const RAW = `https://raw.githubusercontent.com/matujuice/zoom-ms-midistomp/${COMMIT}/`;
  const PYODIDE = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

  const FILES = [
    'scripts/midistomp_builder.py',
    ...['__init__', 'ais', 'asm', 'cli', 'flash', 'macapp', 'midi', 'models', 'parts', 'patcher', 'updater', 'zdl']
      .map((m) => `zoomms/${m}.py`),
    ...['ms50g', 'ms60b', 'ms70cdr'].map((m) => `models/${m}.yaml`),
    ...['version-2.0', 'boot-logo', 'midi-cc', 'midi-clock', 'midi-settings', 'tempo-hold', 'scroll', 'looper',
        'mixer-m2', 'diag', 'dsp-limit', 'fx-category', 'pc-force-reload', 'pc-show-name', 'sysex-fx-slots',
        'identity-tag', 'cpu-408f'].map((p) => `patches/${p}.yaml`),
  ];

  // Luca's builder stamps each build with today's date (and fixes the PE checksum),
  // so the output changes every day. normalizedSha256() blanks those two fields;
  // these are the normalised SHA-256 of what his builder writes from Zoom's official
  // v2.10 updater at COMMIT for the MS-70CDR (checked against local runs on two dates).
  const OUTPUT_SHA256 = {
    stock: '937b36a821e68bbfdce6d12b87e52c92f97faf8687b05d10a585782cd59cf16a',
    '408f': '767099c5f3e4f501e08e7a35600bced43f2543e4bb7fc834655dde051a6fee56',
  };

  /** SHA-256 with the build date and the PE checksum blanked; null if no build stamp is found. */
  async function normalizedSha256(exe) {
    const d = exe.slice();
    const dv = new DataView(d.buffer);
    const pe = dv.getUint32(0x3c, true);
    d.fill(0, pe + 24 + 64, pe + 24 + 68);
    const rel = [0x52, 0x45, 0x4c, 0x45, 0x41, 0x53, 0x45, 0, 0, 0, 0, 0, 0, 0, 0, 0];   // "RELEASE" in 16 bytes
    const isRel = (o) => rel.every((b, i) => d[o + i] === b);
    const isDate = (o) => /^20\d\d-\d\d-\d\d$/.test(String.fromCharCode(...d.subarray(o, o + 10))) && d.subarray(o + 10, o + 16).every((b) => b === 0);
    const hits = [];
    for (let o = 0; o + 48 <= d.length; o++) if (d[o] === 0x52 && isRel(o) && isDate(o + 16) && isRel(o + 32)) hits.push(o + 16);
    if (hits.length !== 1) return null;
    d.set([...'YYYY-MM-DD'].map((c) => c.charCodeAt(0)), hits[0]);
    return root.ZoomCore.sha256hex(d);
  }

  async function identify(exe) {
    const n = await normalizedSha256(exe);
    return n === OUTPUT_SHA256.stock ? 'stock' : n === OUTPUT_SHA256['408f'] ? '408f' : null;
  }

  // The MIDISTOMP updater accepts these model bytes (flash.accept_models).
  const ALLOWED_IDS = [0x57, 0x58, 0x5f, 0x61];

  let py = null;

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }

  async function init(log) {
    if (py) return py;
    log('Loading Python (Pyodide, about 10 MB the first time)…');
    if (!root.loadPyodide) await loadScript(PYODIDE + 'pyodide.js');
    const p = await root.loadPyodide({ indexURL: PYODIDE });
    await p.loadPackage(['pyyaml', 'micropip']);
    await p.runPythonAsync("import micropip\nawait micropip.install('pefile==2024.8.26')");
    log(`Downloading the MIDISTOMP builder (commit ${COMMIT.slice(0, 7)})…`);
    const texts = await Promise.all(FILES.map(async (f) => {
      const r = await fetch(RAW + f, { cache: 'force-cache' });
      if (!r.ok) throw new Error(`Could not download ${f} from MIDISTOMP's GitHub (HTTP ${r.status}).`);
      return [f, await r.text()];
    }));
    for (const [f, t] of texts) {
      const path = '/ms/' + f;
      p.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      p.FS.writeFile(path, t);
    }
    p.FS.mkdirTree('/work');
    py = p;
    return p;
  }

  /**
   * stockExe: Uint8Array of Zoom's official updater. overclock: false or '408f'.
   * Returns { exe: Uint8Array, verified: boolean }.
   */
  async function build(stockExe, { overclock = false, log = () => {} } = {}) {
    const p = await init(log);
    p.setStdout({ batched: (s) => log('  ' + s) });
    p.setStderr({ batched: (s) => log('  ' + s, 'warn') });
    p.FS.writeFile('/work/stock.exe', stockExe);
    try { p.FS.unlink('/work/out.exe'); } catch (e) { /* not there yet */ }
    log(`Building MIDISTOMP${overclock ? ' (408 MHz overclock)' : ''} with Luca's builder…`);
    p.globals.set('CPU', overclock || null);
    const rc = await p.runPythonAsync(`
import sys, importlib.util
from pathlib import Path
if '/ms' not in sys.path: sys.path.insert(0, '/ms')
spec = importlib.util.spec_from_file_location('midistomp_builder', '/ms/scripts/midistomp_builder.py')
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
b.build(Path('/work/stock.exe'), Path('/work/out.exe'), mac=False, cpu=CPU, pedal='ms70cdr')
`);
    if (rc !== 0) throw new Error('The MIDISTOMP builder failed (see the log).');
    const exe = p.FS.readFile('/work/out.exe');
    const sha = await normalizedSha256(exe);
    return { exe, sha: sha || 'no build stamp', verified: sha === OUTPUT_SHA256[overclock || 'stock'] };
  }

  root.Midistomp = { COMMIT, REPO, FILES, OUTPUT_SHA256, ALLOWED_IDS, build, identify, normalizedSha256, name: 'MIDISTOMP V2.0.5' };
})(window);

/*
 * Zoom MS-70CDR Web MIDI flasher: protocol core.
 * Re-implements the protocol used by Zoom's "ZOOM MS-70CDR v2.10 Updater.exe".
 * See PROTOCOL.md. No Zoom firmware is contained in this file; the firmware is
 * read at run time from the user's own copy of the official updater.
 * Works in the browser (window.ZoomCore) and in Node (module.exports) for tests.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- constants
  const ALLOWED_DEVICE_IDS = [0x57, 0x61];       // from updater @0x43bc68
  const BLOCK = 0x800;                            // 2048 bytes per data message
  const FLASH_LIMIT = 0x400000;                   // chip 1 (MX25L3233F, 4 MB); bootloader cannot reach chip 2
  const BOOT_END = 0x40000;                       // boot code 0x0-0x3FFFF

  // Step table copied from the updater (@0x43bc70): type 1 = erase, 2 = write.
  const STEPS = [
    { n: 1, op: 'erase', addr: 0x0ef000, size: 0x001000,              what: 'version tag sector' },
    { n: 2, op: 'erase', addr: 0x000000, size: 0x040000, boot: true,  what: 'boot code' },
    { n: 3, op: 'write', addr: 0x000000, size: 0x040000, res: 136, boot: true, what: 'boot code' },
    { n: 4, op: 'erase', addr: 0x3fd000, size: 0x003000,              what: 'system data' },
    { n: 5, op: 'write', addr: 0x3fd000, size: 0x003000, res: 133,    what: 'system data' },
    { n: 6, op: 'erase', addr: 0x0f0000, size: 0x2c7000,              what: 'effects' },
    { n: 7, op: 'write', addr: 0x0f0000, size: 0x2c7000, res: 137,    what: 'effects' },
    { n: 8, op: 'erase', addr: 0x040000, size: 0x0b0000,              what: 'main firmware' },
    { n: 9, op: 'write', addr: 0x040000, size: 0x0b0000, res: 129,    what: 'main firmware' },
  ];

  // SHA-256 of the BIN resources in the official v2.10 Windows updater.
  const OFFICIAL_SHA256 = {
    129: '4fa93d1195d700c4bff5ce94fa63510ff49d0224fb40866085f965f7c864f37a',
    133: '49c508c9cec61b2857492567b07fbb3a0db47c007827fe9c10c5a46ff5d9fce4',
    136: '32ba932cd6c3ef96f53828dc89b2677a7b7d82251931b910df611ffac4c438e9',
    137: 'a607a6c133db0c5c4eb08d927933426ce9b7062c728612a41f2d370b6e1bacec',
  };

  // ------------------------------------------------------------ PE resources
  /** Returns { [id]: Uint8Array } for every resource of type "BIN". */
  function extractBinResources(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const fail = (m) => { throw new Error('Not a valid Zoom updater: ' + m); };
    if (u8.length < 0x40 || dv.getUint16(0, true) !== 0x5a4d) fail('no MZ header');
    const pe = dv.getUint32(0x3c, true);
    if (dv.getUint32(pe, true) !== 0x00004550) fail('no PE header');
    const nSec = dv.getUint16(pe + 6, true);
    const optSize = dv.getUint16(pe + 20, true);
    const opt = pe + 24;
    const magic = dv.getUint16(opt, true);
    const ddOff = opt + (magic === 0x20b ? 112 : 96);
    const rsrcRva = dv.getUint32(ddOff + 2 * 8, true);
    if (!rsrcRva) fail('no resources');
    const secs = [];
    for (let i = 0, s = opt + optSize; i < nSec; i++, s += 40) {
      secs.push({ vsize: dv.getUint32(s + 8, true), va: dv.getUint32(s + 12, true),
                  rsize: dv.getUint32(s + 16, true), raw: dv.getUint32(s + 20, true) });
    }
    const rva2off = (rva) => {
      for (const s of secs) {
        if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rsize)) return rva - s.va + s.raw;
      }
      fail('bad RVA ' + rva.toString(16));
    };
    const base = rva2off(rsrcRva);
    const entries = (dirOff) => {
      const nNamed = dv.getUint16(dirOff + 12, true), nId = dv.getUint16(dirOff + 14, true);
      const out = [];
      for (let i = 0; i < nNamed + nId; i++) {
        const e = dirOff + 16 + i * 8;
        const name = dv.getUint32(e, true), off = dv.getUint32(e + 4, true);
        let key;
        if (name & 0x80000000) {
          const p = base + (name & 0x7fffffff), len = dv.getUint16(p, true);
          key = '';
          for (let k = 0; k < len; k++) key += String.fromCharCode(dv.getUint16(p + 2 + k * 2, true));
        } else key = name;
        out.push({ key, sub: !!(off & 0x80000000), off: base + (off & 0x7fffffff) });
      }
      return out;
    };
    const res = {};
    const bin = entries(base).find((e) => e.key === 'BIN' && e.sub);
    if (!bin) fail('no BIN resources');
    for (const idE of entries(bin.off)) {
      if (!idE.sub) continue;
      const lang = entries(idE.off)[0];
      if (!lang || lang.sub) continue;
      const rva = dv.getUint32(lang.off, true), size = dv.getUint32(lang.off + 4, true);
      const o = rva2off(rva);
      if (o + size > u8.length) fail('truncated resource ' + idE.key);
      res[idE.key] = u8.slice(o, o + size);
    }
    return res;
  }

  /**
   * Reads the updater's own step table (16-byte entries: type, addr, size, resource).
   * type 1 = erase, 2 = write, 0 = skip (used by MIDISTOMP builds). Located like
   * MIDISTOMP's flash.find_script: around the "write main OS" entry.
   */
  function readStepTable(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const at = (o) => [0, 4, 8, 12].map((k) => dv.getUint32(o + k, true));
    const isStep = (o) => { const [t, a, n] = at(o); return t <= 2 && a < 0x400000 && n <= 0x400000; };
    let pos = -1;
    for (let o = 0; o + 16 <= u8.length; o += 4) {
      const [t, a, n, r] = at(o);
      if (t === 2 && a === 0x40000 && n === 0xb0000 && r === 129) { pos = o; break; }
    }
    if (pos < 0) throw new Error('Not a valid Zoom updater: flash step table not found');
    let start = pos;
    while (start >= 16 && isStep(start - 16)) start -= 16;
    const steps = [];
    for (let o = start; o + 16 <= u8.length && isStep(o); o += 16) {
      const [t, a, n, r] = at(o);
      const what = a < 0x40000 ? 'boot code' : a === 0xef000 ? 'version tag sector' : a === 0x3fd000 ? 'system data'
        : a === 0xf0000 ? 'effects' : a === 0x40000 ? 'main firmware' : 'area 0x' + a.toString(16);
      steps.push({ op: t === 1 ? 'erase' : t === 2 ? 'write' : 'skip', addr: a, size: n, res: t === 2 ? r : undefined,
                   boot: a < 0x40000, what });
    }
    return steps;
  }

  /** Checks that the resources fit the MS-70CDR flash layout. Returns list of problems. */
  function checkLayout(res) {
    const problems = [];
    for (const s of STEPS.filter((x) => x.op === 'write')) {
      const r = res[s.res];
      if (!r) { problems.push(`resource ${s.res} (${s.what}) missing`); continue; }
      if (r.length !== s.size) problems.push(`resource ${s.res} is ${r.length} bytes, expected ${s.size}`);
      if (r.length % BLOCK) problems.push(`resource ${s.res} is not a multiple of 2048 bytes`);
    }
    const magic = (r) => r && String.fromCharCode(...r.slice(0, 8));
    if (res[129] && magic(res[129]) !== 'TIPAcYSX') problems.push('main firmware header missing');
    if (res[136] && magic(res[136]) !== 'TIPAcYSX') problems.push('boot code header missing');
    return problems;
  }

  // ---------------------------------------------------------- SysEx helpers
  const u7x = (v, n) => { const o = []; for (let i = 0; i < n; i++) o.push((v >>> (7 * i)) & 0x7f); return o; };

  /** Zoom 7-in-8 packing (updater @0x401080): header byte holds the MSBs, 0x40 = first byte. */
  function pack7(data) {
    const out = [];
    for (let g = 0; g < data.length; g += 7) {
      const n = Math.min(7, data.length - g);
      let hdr = 0;
      const body = [];
      for (let j = 0; j < n; j++) {
        const b = data[g + j];
        if (b & 0x80) hdr |= 0x40 >> j;
        body.push(b & 0x7f);
      }
      out.push(hdr, ...body);
    }
    return out;
  }

  let CRC_TABLE = null;
  /** CRC-32 (poly 0xEDB88320), init 0xFFFFFFFF, NO final xor (updater @0x401030). */
  function crc32raw(data) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        CRC_TABLE[n] = c >>> 0;
      }
    }
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = (CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
    return c >>> 0;
  }

  const msg = {
    identityRequest: () => [0xf0, 0x7e, 0x00, 0x06, 0x01, 0xf7],
    // Reply the updater sends if the PEDAL asks for identity.
    identityReply: (dev) => [0xf0, 0x7e, 0x00, 0x06, 0x02, 0x52, dev, 0, 0, 0, 0x31, 0x30, 0x30, 0x30, 0xf7],
    status: (dev, code) => [0xf0, 0x52, 0x00, dev, 0x00, code & 0x7f, 0xf7],
    begin: (dev) => [0xf0, 0x52, 0x00, dev, 0x01, 0xf7],
    finish: (dev) => [0xf0, 0x52, 0x00, dev, 0x04, 0xf7],
    erase: (dev, addr, size) => [0xf0, 0x52, 0x00, dev, 0x0a, ...u7x(addr, 5), ...u7x(size, 5), 0xf7],
    data: (dev, addr, chunk) => [0xf0, 0x52, 0x00, dev, 0x02, ...u7x(addr, 5), ...u7x(chunk.length, 2),
                                 ...pack7(chunk), ...u7x(crc32raw(chunk), 5), 0xf7],
  };

  // ---------------------------------------------------------------- session
  /**
   * port: { send(bytes:number[]), onMessage(handler(Uint8Array)) }
   * log(text, level), progress({step, stepTotal, done, total, label})
   */
  class Session {
    constructor(port, { log = () => {}, progress = () => {}, timeScale = 1, allowedIds = ALLOWED_DEVICE_IDS } = {}) {
      this.port = port; this.log = log; this.progress = progress; this.ts = timeScale; this.allowedIds = allowedIds;
      this.dev = null; this.status = null; this.waiter = null; this.aborted = false;
      port.onMessage((m) => this._rx(m));
    }
    _sleep(ms) { return new Promise((r) => setTimeout(r, ms * this.ts)); }
    _send(bytes) { if (this.aborted) throw new Error('Aborted'); this.port.send(bytes); }
    _signal() { const w = this.waiter; this.waiter = null; if (w) w(true); }
    /** Arms the wait BEFORE sending, so a fast reply is never missed. */
    _arm() { this.waiter = null; let res; const p = new Promise((r) => (res = r)); this.waiter = res; return p; }
    async _wait(p, ms) {
      let t; const to = new Promise((r) => (t = setTimeout(() => r(false), ms * this.ts)));
      const ok = await Promise.race([p, to]); clearTimeout(t); return ok;
    }
    _rx(m) {
      if (m[0] !== 0xf0) return;
      if (m[1] === 0x7e && m[3] === 0x06) {
        if (m[4] === 0x01) { this.port.send(msg.identityReply(this.dev ?? 0)); return; }
        if (m[4] === 0x02) { this.idBytes = Array.from(m); this.status = 0; this.reportedDev = m[6]; this._signal(); }
        return;
      }
      if (m[1] !== 0x52 || this.dev === null || m[3] !== this.dev) return;
      switch (m[4]) {
        case 0x00: this.status = m[5]; this._signal(); break;          // status report
        case 0x02: this.status = 0; this._signal(); break;              // OK
        case 0x01: case 0x04: case 0x05: this.port.send(msg.status(this.dev, 0)); break; // ack
        case 0x03: break;
        default: this.port.send(msg.status(this.dev, 1));
      }
    }

    /** Step 0: identify. Safe: writes nothing. Returns device id. */
    async identify() {
      this.dev = null;
      const p = this._arm();
      this._send(msg.identityRequest());
      if (!(await this._wait(p, 30000))) throw new Error('No answer from the pedal (identity request timed out).');
      const id = this.reportedDev;
      this.log(`Identity reply: ${this.idBytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
      if (!this.allowedIds.includes(id)) throw new Error(`Device id 0x${id.toString(16)} is not accepted by this updater (expected ${this.allowedIds.map((x) => '0x' + x.toString(16)).join(', ')}).`);
      this.dev = id;
      return id;
    }

    async _erase(addr, size) {
      for (let tries = 0; ; tries++) {
        const p = this._arm();
        this._send(msg.erase(this.dev, addr, size));
        if (!(await this._wait(p, 30000))) throw new Error(`Erase 0x${addr.toString(16)} timed out.`);
        if (this.status === 0) return;
        if (this.status === 0xff) throw new Error('Pedal aborted the update (status 0xFF).');
        if (tries >= 5) throw new Error(`Erase 0x${addr.toString(16)} failed (status ${this.status}).`);
        this.log(`Erase status ${this.status}, retrying`, 'warn');
        await this._sleep(100);
      }
    }

    async _write(addr, data, onBlock) {
      for (let off = 0; off < data.length; off += BLOCK) {
        const chunk = data.subarray(off, off + BLOCK);
        const m = msg.data(this.dev, addr + off, chunk);
        for (let tries = 0; ; tries++) {
          const p = this._arm();
          this._send(m);
          const ok = await this._wait(p, 1000);
          if (ok && this.status === 0) break;
          if (ok && this.status === 0xff) throw new Error('Pedal aborted the update (status 0xFF).');
          if (tries >= 5) throw new Error(`Block 0x${(addr + off).toString(16)} failed (${ok ? 'status ' + this.status : 'no answer'}).`);
          this.log(`Block 0x${(addr + off).toString(16)}: ${ok ? 'status ' + this.status : 'no answer'}, resending`, 'warn');
          await this._sleep(100);
        }
        onBlock(off + chunk.length);
      }
    }

    /**
     * Full update. res = BIN resources; steps = the updater's step table (default: stock).
     * Skip entries are dropped; boot code steps run only with writeBoot.
     */
    async update(res, { writeBoot = false, steps: table = STEPS } = {}) {
      if (this.dev === null) await this.identify();
      const steps = table.filter((s) => s.op !== 'skip' && (writeBoot || !s.boot));
      for (const s of steps) {
        if (s.op === 'write' && (!res[s.res] || res[s.res].length < s.size)) throw new Error(`Firmware part ${s.res} is missing or too short.`);
        // The bootloader sends 3-byte addresses to chip 1 only, with no range check:
        // on a 4 MB chip anything at 0x400000+ wraps round onto the boot code.
        if (s.addr < 0 || s.size <= 0 || s.addr + s.size > FLASH_LIMIT) throw new Error(`Refusing step at 0x${s.addr.toString(16)} (+0x${s.size.toString(16)}): outside the 4 MB flash.`);
        if (!writeBoot && s.addr < BOOT_END) throw new Error(`Refusing step at 0x${s.addr.toString(16)}: it touches the boot code (0x0-0x3FFFF).`);
      }
      // Begin: pedal answers status 0 (ready), 0x0B (not in update mode) or 0xFF.
      const p = this._arm();
      this._send(msg.begin(this.dev));
      this.log('Waiting for the pedal to accept the update…');
      if (!(await this._wait(p, 120000))) throw new Error('Pedal did not answer the start command.');
      if (this.status === 0x0b) throw new Error('The pedal is not in firmware update mode (status 0x0B). Hold both cursor keys while plugging in USB.');
      if (this.status !== 0) throw new Error(`Pedal refused to start (status ${this.status}).`);
      await this._sleep(500);
      const total = steps.reduce((a, s) => a + (s.op === 'write' ? s.size : 0), 0);
      let doneBefore = 0;
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const label = `${i + 1}/${steps.length} ${s.op === 'erase' ? 'Erasing' : 'Writing'} ${s.what}`;
        this.log(`${label} @0x${s.addr.toString(16)} (${s.size} bytes)`);
        this.progress({ step: i + 1, stepTotal: steps.length, done: doneBefore, total, label });
        if (s.op === 'erase') await this._erase(s.addr, s.size);
        else {
          await this._write(s.addr, res[s.res].subarray(0, s.size), (d) =>
            this.progress({ step: i + 1, stepTotal: steps.length, done: doneBefore + d, total, label: `${label}  ${d} / ${s.size}` }));
          doneBefore += s.size;
        }
      }
      const pf = this._arm();
      this._send(msg.finish(this.dev));
      if (!(await this._wait(pf, 30000))) this.log('No answer to the finish command (this may be normal).', 'warn');
      this.progress({ step: steps.length, stepTotal: steps.length, done: total, total, label: 'Version update completed.' });
      this.log('Version update completed. Unplug the USB cable to power the pedal off.', 'ok');
    }
  }

  // --------------------------------------------------------------- simulator
  /** Fake pedal in update mode, for testing the page without hardware. */
  function simulatorPort({ dev = 0x61, failEvery = 0, log = () => {} } = {}) {
    let handler = () => {}, count = 0;
    const flash = new Uint8Array(0x400000).fill(0xff);
    const reply = (b) => setTimeout(() => handler(new Uint8Array(b)), 2);
    return {
      flash,
      onMessage(h) { handler = h; },
      send(b) {
        if (b[1] === 0x7e && b[4] === 0x01) return reply([0xf0, 0x7e, 0x00, 0x06, 0x02, 0x52, dev, 0x00, 0x00, 0x00, 0x32, 0x2e, 0x31, 0x30, 0xf7]);
        if (b[1] !== 0x52 || b[3] !== dev) return;
        const r7 = (o, n) => { let v = 0; for (let i = n - 1; i >= 0; i--) v = v * 128 + b[o + i]; return v; };
        if (b[4] === 0x01 || b[4] === 0x04) return reply([0xf0, 0x52, 0x00, dev, 0x00, 0x00, 0xf7]);
        if (b[4] === 0x0a) { const a = r7(5, 5), s = r7(10, 5); flash.fill(0xff, a, a + s); return reply([0xf0, 0x52, 0x00, dev, 0x00, 0x00, 0xf7]); }
        if (b[4] === 0x02) {
          if (failEvery && ++count % failEvery === 0) return; // drop one to test retries
          const a = r7(5, 5), n = r7(10, 2), enc = b.slice(12, b.length - 6);
          const out = [];
          for (let g = 0; g < enc.length; g += 8) {
            const h = enc[g];
            for (let j = 1; j < 8 && g + j < enc.length; j++) out.push(enc[g + j] | ((h & (0x40 >> (j - 1))) ? 0x80 : 0));
          }
          const crc = r7(b.length - 6, 5) >>> 0;
          const ok = out.length === n && crc32raw(out) === crc;
          if (ok) flash.set(out, a); else log('SIM: bad block @' + a.toString(16));
          return reply([0xf0, 0x52, 0x00, dev, 0x00, ok ? 0x00 : 0x03, 0xf7]);
        }
      },
    };
  }

  // -------------------------------------------------------------------- zip
  /** Returns the updater .exe from Zoom's download .zip, or null if the file is not a zip. */
  async function exeFromZip(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.length < 22 || dv.getUint32(0, true) !== 0x04034b50) return null;
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Damaged zip file.');
    let p = dv.getUint32(eocd + 16, true);
    const n = dv.getUint16(eocd + 10, true);
    for (let i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip file.');
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + xlen + clen;
      if (!/Updater\.exe$/i.test(name) || name.includes('__MACOSX')) continue;
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const data = u8.subarray(start, start + csize);
      if (method === 0) return data.slice();
      if (method !== 8) throw new Error('Unsupported zip compression.');
      if (typeof DecompressionStream !== 'undefined') {
        const s = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(s).arrayBuffer());
      }
      return new Uint8Array(require('zlib').inflateRawSync(data));
    }
    throw new Error('No "… Updater.exe" inside this zip. Use the Windows download (…_Win_E.zip).');
  }

  // ------------------------------------------------------------------ utils
  async function sha256hex(u8) {
    const c = (typeof crypto !== 'undefined' && crypto.subtle) ? crypto : require('crypto').webcrypto;
    const h = await c.subtle.digest('SHA-256', u8);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  const OFFICIAL_EXE_SHA256 = '7b39a612537f86a24a08fff6972f7b615a9a1dbb6b18905f71174d3556d01829';
  const api = { STEPS, BLOCK, OFFICIAL_SHA256, OFFICIAL_EXE_SHA256, ALLOWED_DEVICE_IDS, extractBinResources, readStepTable, checkLayout, exeFromZip,
                pack7, crc32raw, msg, Session, simulatorPort, sha256hex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ZoomCore = api;
})(typeof window !== 'undefined' ? window : globalThis);

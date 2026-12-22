/*
 * Zoom MS-50G / MS-60B / MS-70CDR effect file system: read, edit, rebuild.
 *
 * The effects live in a small block file system (BIN/137 in the updater,
 * flash 0x0F0000-0x3B6FFF on the MS-70CDR). Layout as documented by
 * Zoom-Firmware-Editor (MIT, Barsik-Barbosik) and MIDISTOMP's zoomms/updater.py
 * (MIT, Luca), checked here against the three official updaters:
 *
 *   image blocks 0-2   system blocks, copied as they are
 *   blocks 3,5,7,9     four copies of the file table, two blocks each
 *                      header 8 bytes (+1 = 0xA5, +4 = 0xFF on the live copy),
 *                      then 255 entries of 32 bytes:
 *                      u16 first block, 01 FF, u32 size, name[12] (00-padded), FF x12
 *   data block N       image block 10 + N; data block 0 is the end of table copy 4
 *                      6-byte header: u16 prev, u16 next, u16 length; 4090 bytes payload
 *   FLST_SEQ.ZDT       effect order: 13-byte records, ">>>" 00 type ... names ... "<<<" 00 type
 *
 * Rebuilding works like Zoom-Firmware-Editor: system blocks and table headers
 * are kept, every valid table copy gets the same new entry list, and the data
 * is laid out from data block 1 without gaps. FLST_SEQ.ZDT is regenerated so
 * that added effects appear in their category.
 *
 * No Zoom data is contained in this file.
 */
(function (root) {
  'use strict';

  const BLOCK = 4096, HDR = 6, PAYLOAD = BLOCK - HDR, FIRST_DATA = 10, END = 0xffff;
  const TABLES = [3, 5, 7, 9], ENTRY = 32, TABLE_HDR = 8, MAX_FILES = (2 * BLOCK - TABLE_HDR) / ENTRY;
  const FS_MAGIC = [0x55, 0xaa, 0x00, 0x01, 0x04, 0x00];
  const FLST = 'FLST_SEQ.ZDT', REC = 13;
  const MS70_FS_ADDR = 0x0f0000, MS70_FS_BLOCKS = 711;

  const TYPES = {
    1: 'Dynamics', 2: 'Filter', 3: 'Drive', 4: 'Amp', 5: 'Bass amp', 6: 'Modulation', 7: 'SFX',
    8: 'Delay', 9: 'Reverb', 11: 'Pedal', 12: 'Bass drive', 13: 'Bass preamp', 15: 'Library',
    20: 'Bass drive', 22: 'Bass preamp',
  };

  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const put16 = (b, o, v) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; };
  const put32 = (b, o, v) => { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff; };
  const latin = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };
  const blocksFor = (size) => Math.max(1, Math.ceil(size / PAYLOAD));

  function indexOf(hay, needle, from = 0) {
    outer: for (let i = from; i <= hay.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  // ------------------------------------------------------------------ parse
  const tableValid = (img, t) => img[t * BLOCK + 1] === 0xa5 && img[t * BLOCK + 5] === 0xff;

  /** Parses a file system image. Returns { blockCount, live, files: [{ name, data }] }. */
  function parseFs(img) {
    if (FS_MAGIC.some((v, i) => img[i] !== v)) throw new Error('No Zoom effect file system found (missing 55 AA 00 01 04 00).');
    const blockCount = u16(img, 8);
    if (blockCount * BLOCK > img.length || blockCount < 12) throw new Error('Effect file system is truncated.');
    const valid = TABLES.filter((t) => tableValid(img, t));
    const live = valid.find((t) => img[t * BLOCK + 4] === 0xff) ?? valid[valid.length - 1];
    if (live === undefined) throw new Error('No valid file table in the effect file system.');
    const files = [], problems = [];
    for (let p = live * BLOCK + TABLE_HDR; p < live * BLOCK + 2 * BLOCK; p += ENTRY) {
      const e = img.subarray(p, p + ENTRY);
      if (e.subarray(0, 8).every((x) => x === 0xff)) continue;
      const first = u16(e, 0), size = u32(e, 4);
      let n = 8; while (n < 20 && e[n] !== 0 && e[n] !== 0xff) n++;
      const name = latin(e.subarray(8, n));
      const data = new Uint8Array(size);
      let b = first, prev = END, got = 0, guard = 0;
      try {
        while (b !== END) {
          if (++guard > blockCount) throw new Error('loop in block chain');
          const q = (FIRST_DATA + b) * BLOCK;
          if (q + BLOCK > blockCount * BLOCK) throw new Error(`block ${b} outside the image`);
          if (u16(img, q) !== prev) throw new Error(`block ${b} has the wrong previous link`);
          const len = u16(img, q + 4);
          if (len > PAYLOAD || got + len > size) throw new Error(`block ${b} is too long`);
          data.set(img.subarray(q + HDR, q + HDR + len), got);
          got += len; prev = b; b = u16(img, q + 2);
        }
        if (got !== size) throw new Error(`size ${got}, table says ${size}`);
        files.push({ name, data });
      } catch (err) { problems.push(`${name}: ${err.message}`); }
    }
    return { blockCount, live, files, problems };
  }

  // -------------------------------------------------------------- ZDL info
  /** Reads category and display name from a .ZDL effect. Returns null for other files. */
  function zdlInfo(data) {
    if (data.length < 80 || u32(data, 0) !== 0 || latin(data.subarray(4, 8)) !== 'SIZE' || latin(data.subarray(20, 24)) !== 'INFO') return null;
    const type = data[28 + 32];
    let title = '';
    const on = indexOf(data, [0x4f, 0x6e, 0x4f, 0x66, 0x66]); // "OnOff", then the effect name before FF FF FF FF
    if (on >= 0) {
      const end = indexOf(data, [0xff, 0xff, 0xff, 0xff], on);
      if (end >= 12) title = latin(data.subarray(end - 12, end)).replace(/[\0\xff]/g, ' ').trim();
    }
    return { type, category: TYPES[type] || `Type ${type}`, title, library: type === 15, version: latin(data.subarray(68, 76)).replace(/\0.*$/s, '') };
  }

  /** Exported symbol names of a library ZDL (CMN_DRV, CMN_BASS), used to find which effects need it. */
  function libSymbols(data) {
    const s = latin(data);
    return [...new Set(s.match(/Fx_[A-Za-z0-9_]{3,}/g) || [])];
  }

  /** For each non-library file, the names of the libraries (from `libs`) it uses. */
  function dependencies(file, libs) {
    const s = file.text || latin(file.data);
    return libs.filter((l) => l.name !== file.name && l.symbols.some((sym) => s.includes(sym))).map((l) => l.name);
  }

  // ----------------------------------------------------------------- FLST
  function parseFlst(data) {
    const groups = [];
    let cur = null;
    for (let o = 0; o + REC <= data.length; o += REC) {
      const r = data.subarray(o, o + REC);
      const tag = latin(r.subarray(0, 3));
      if (tag === '>>>') { cur = { type: r[4], names: [] }; groups.push(cur); }
      else if (tag === '<<<') cur = null;
      else if (cur) { let n = 0; while (n < REC && r[n]) n++; cur.names.push(latin(r.subarray(0, n))); } // '' = blank slot, kept
    }
    return groups;
  }

  /** New FLST_SEQ: keeps the base order, drops removed files, appends added ones to their category. */
  function makeFlst(base, files) {
    const size = base ? base.length : 4108;
    const info = new Map(files.map((f) => [f.name, zdlInfo(f.data)]));
    const listed = new Set();
    const groups = (base ? parseFlst(base) : [{ type: 0, names: [] }]).map((g) => ({
      type: g.type, names: g.names.filter((n) => { if (n === '') return true; const ok = info.has(n) && !listed.has(n); if (ok) listed.add(n); return ok; }),
    }));
    for (const f of files) {
      const i = info.get(f.name);
      if (listed.has(f.name) || !i || i.library) continue;
      let g = groups.find((x) => x.type === i.type);
      if (!g) { g = { type: i.type, names: [] }; groups.push(g); groups.sort((a, b) => a.type - b.type); }
      g.names.push(f.name); listed.add(f.name);
    }
    const out = new Uint8Array(size);
    let o = 0;
    const rec = (bytes) => { if (o + REC > size) throw new Error('Too many effects for the effect list (FLST_SEQ.ZDT is full).'); out.set(bytes, o); o += REC; };
    const tagRec = (t, type) => { const r = new Uint8Array(REC); r.set([t, t, t, 0, type]); return r; };
    for (const g of groups) {
      if (!g.names.some((n) => n) && g.type !== 0) continue;
      rec(tagRec(0x3e, g.type));
      for (const n of g.names) { const r = new Uint8Array(REC); for (let i = 0; i < n.length && i < 12; i++) r[i] = n.charCodeAt(i); rec(r); }
      rec(tagRec(0x3c, g.type));
    }
    return out;
  }

  // ---------------------------------------------------------------- build
  /** Data blocks needed by a file list (FLST included if present). */
  function usedBlocks(files) { return files.reduce((a, f) => a + blocksFor(f.data.length), 0); }
  /** Data blocks available: all but data block 0, which belongs to the last table copy. */
  function capacity(blockCount) { return blockCount - FIRST_DATA - 1; }

  /**
   * Builds a new file system image from `baseImg` (system blocks and table headers kept)
   * and `files` ([{ name, data }], FLST_SEQ.ZDT regenerated automatically unless `keepFlst`).
   */
  function buildFs(baseImg, files, { flst = true } = {}) {
    const base = parseFs(baseImg);
    const names = new Set();
    for (const f of files) {
      if (!/^[\x21-\x7e]{1,12}$/.test(f.name)) throw new Error(`Bad file name "${f.name}" (1-12 plain characters).`);
      if (names.has(f.name)) throw new Error(`${f.name} is in the list twice.`);
      names.add(f.name);
    }
    let list = files.filter((f) => f.name !== FLST);
    if (flst) {
      const old = base.files.find((f) => f.name === FLST);
      list = [...list, { name: FLST, data: makeFlst(old && old.data, list) }];
    } else {
      const keep = files.find((f) => f.name === FLST);
      if (keep) list.push(keep);
    }
    if (list.length > MAX_FILES) throw new Error(`Too many files (${list.length}); the file table holds ${MAX_FILES}.`);
    const need = usedBlocks(list), cap = capacity(base.blockCount);
    if (need > cap) throw new Error(`Not enough space: needs ${need} blocks, the pedal has ${cap}. Remove ${need - cap} blocks of effects.`);

    const img = new Uint8Array(base.blockCount * BLOCK).fill(0xff);
    img.set(baseImg.subarray(0, (FIRST_DATA + 1) * BLOCK));
    const table = new Uint8Array(2 * BLOCK - TABLE_HDR).fill(0xff);
    let next = 1;
    list.forEach((f, i) => {
      const n = blocksFor(f.data.length), first = next;
      for (let k = 0; k < n; k++) {
        const b = first + k, q = (FIRST_DATA + b) * BLOCK;
        const chunk = f.data.subarray(k * PAYLOAD, (k + 1) * PAYLOAD);
        put16(img, q, k === 0 ? END : b - 1);
        put16(img, q + 2, k === n - 1 ? END : b + 1);
        put16(img, q + 4, chunk.length);
        img.set(chunk, q + HDR);
      }
      next += n;
      const e = i * ENTRY;
      put16(table, e, first); table[e + 2] = 0x01; table[e + 3] = 0xff; put32(table, e + 4, f.data.length);
      table.fill(0, e + 8, e + 20);
      for (let c = 0; c < f.name.length; c++) table[e + 8 + c] = f.name.charCodeAt(c);
    });
    for (const t of TABLES) if (tableValid(baseImg, t)) img.set(table, t * BLOCK + TABLE_HDR);
    return img;
  }

  // ---------------------------------------------------------------- sources
  /** File system inside an official updater .exe (BIN/137). */
  function fsFromExe(exe) {
    const o = indexOf(exe, FS_MAGIC);
    if (o < 0) throw new Error('This updater has no effect file system.');
    const n = u16(exe, o + 8);
    return exe.slice(o, o + n * BLOCK);
  }
  /** File system inside a 4 MB MS-70CDR flash dump (read with a programmer). */
  function fsFromDump(dump) {
    if (dump.length !== 0x400000) throw new Error('A flash dump must be exactly 4 MB.');
    const img = dump.slice(MS70_FS_ADDR, MS70_FS_ADDR + MS70_FS_BLOCKS * BLOCK);
    if (FS_MAGIC.some((v, i) => img[i] !== v)) throw new Error('No effect file system at 0x0F0000 in this dump.');
    return img;
  }

  const api = { BLOCK, PAYLOAD, FLST, TYPES, MS70_FS_ADDR, MS70_FS_BLOCKS, MAX_FILES,
    parseFs, zdlInfo, libSymbols, dependencies, parseFlst, makeFlst, buildFs, usedBlocks, capacity, blocksFor, fsFromExe, fsFromDump };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ZoomEffects = api;
})(typeof self !== 'undefined' ? self : this);

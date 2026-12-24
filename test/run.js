// node test/run.js "path/to/ZOOM MS-70CDR v2.10 Updater.exe"
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const C = require(path.join(__dirname, '..', 'core.js'));
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } console.log('ok  ', m); };
(async () => {
  // packing / CRC against an independent reference (zlib)
  const d = Uint8Array.from({ length: 2048 }, (_, i) => (i * 37 + 11) & 0xff);
  assert(C.crc32raw(d) === ((~zlib.crc32(d)) >>> 0), 'CRC-32 without final xor');
  assert(C.pack7(d).length === 2341, '2048 bytes pack to 2341');
  assert(C.msg.data(0x61, 0, d).length === 2359, 'write message is 2359 bytes');
  assert(Buffer.from(C.msg.erase(0x61, 0xf0000, 0x2c7000)).toString('hex') === 'f05200610a00003c00000060310100f7', 'erase message');
  const exe = process.argv[2];
  if (!exe) { console.log('(pass the updater .exe to run the firmware tests)'); return; }
  const res = C.extractBinResources(fs.readFileSync(exe));
  assert(C.checkLayout(res).length === 0, 'layout of resources');
  for (const k of Object.keys(C.OFFICIAL_SHA256)) assert((await C.sha256hex(res[k])) === C.OFFICIAL_SHA256[k], `resource ${k} hash`);
  const port = C.simulatorPort({ failEvery: 97 });
  await new C.Session(port, { timeScale: 0.01 }).update(res, { writeBoot: true });
  for (const s of C.STEPS.filter((x) => x.op === 'write'))
    assert(Buffer.compare(Buffer.from(port.flash.subarray(s.addr, s.addr + s.size)), Buffer.from(res[s.res])) === 0, `simulated flash step ${s.n}`);
  const p2 = C.simulatorPort(); p2.flash.fill(0xaa, 0, 0x40000);
  await new C.Session(p2, { timeScale: 0.01 }).update(res);
  assert(p2.flash.subarray(0, 0x40000).every((b) => b === 0xaa), 'boot code untouched by default');

  // guard: nothing past 4 MB (would wrap onto the boot code), no boot code without writeBoot
  const refused = async (steps, opts = {}) => {
    const pg = C.simulatorPort(); pg.flash.fill(0xaa);
    try { await new C.Session(pg, { timeScale: 0.01 }).update(res, { steps, ...opts }); return false; }
    catch (e) { return /Refusing/.test(e.message) && pg.flash.every((b) => b === 0xaa); }
  };
  assert(await refused([{ op: 'erase', addr: 0x3f0000, size: 0x20000, what: 't' }]), 'step past 4 MB refused before anything is sent');
  assert(await refused([{ op: 'erase', addr: 0x400000, size: 0x1000, what: 't' }]), 'step at 4 MB refused');
  assert(await refused([{ op: 'erase', addr: 0x0, size: 0x1000, what: 't' }]), 'unflagged boot-code step refused');

  // step table read from the stock updater equals the built-in table
  const table = C.readStepTable(fs.readFileSync(exe));
  assert(JSON.stringify(table.map((s) => [s.op, s.addr, s.size, s.res ?? null])) ===
         JSON.stringify(C.STEPS.map((s) => [s.op, s.addr, s.size, s.res ?? null])), 'stock step table read from the .exe');

  // optional: Zoom's .zip and a MIDISTOMP-built updater
  for (const extra of process.argv.slice(3)) {
    const buf = fs.readFileSync(extra);
    if (extra.endsWith('.zip')) {
      const inner = await C.exeFromZip(buf);
      assert((await C.sha256hex(inner)) === C.OFFICIAL_EXE_SHA256, 'updater extracted from Zoom .zip');
      continue;
    }
    const steps = C.readStepTable(buf);
    console.log('     MIDISTOMP steps:', steps.map((s) => `${s.op} 0x${s.addr.toString(16)}`).join(', '));
    const live = steps.filter((s) => s.op !== 'skip');
    assert(live.every((s) => !s.boot && s.addr !== 0xf0000), 'MIDISTOMP updater skips boot code and effects');
    const r2 = C.extractBinResources(buf);
    const p3 = C.simulatorPort(); p3.flash.fill(0xaa);
    await new C.Session(p3, { timeScale: 0.01 }).update(r2, { steps });
    assert(Buffer.compare(Buffer.from(p3.flash.subarray(0x40000, 0xf0000)), Buffer.from(r2[129])) === 0, 'MIDISTOMP OS written');
    assert(Buffer.compare(Buffer.from(p3.flash.subarray(0x3fd000, 0x400000)), Buffer.from(r2[133])) === 0, 'MIDISTOMP BIN/133 written');
    assert(p3.flash.subarray(0, 0x40000).every((b) => b === 0xaa) && p3.flash.subarray(0xf0000, 0x3b7000).every((b) => b === 0xaa),
           'boot code and effects left as they were');
  }
})();

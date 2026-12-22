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
})();

# Zoom MS-70CDR firmware update protocol

Reverse-engineered from `ZOOM MS-70CDR v2.10 Updater.exe` (Windows, 32-bit, SHA-256
`7b39a612537f86a24a08fff6972f7b615a9a1dbb6b18905f71174d3556d01829`). Addresses in brackets
are virtual addresses in that file. The updater only uses WinMM MIDI calls
(`midiOutLongMsg`, `midiInAddBuffer`), so the whole update runs over USB-MIDI SysEx.

## Firmware parts

The firmware is stored uncompressed as resources of type `BIN`:

| Resource | Size | Flash address | Content |
|---|---|---|---|
| 136 | 0x040000 | 0x000000 | boot code (ends with tag `1.10`) |
| 133 | 0x003000 | 0x3FD000 | system data (ends with tag `1.00`) |
| 137 | 0x2C7000 | 0x0F0000 | effects (2,912,256 bytes) |
| 129 | 0x0B0000 | 0x040000 | main firmware (tag `2.10` + `Zoom Corporation` at 0xEFFE0) |

The flash is an MX25L3233F (4 MB). 0x3B7000–0x3FCFFF holds the user's settings and patches,
and the updater never touches it.

## Messages

`dev` is the device id from the identity reply. The updater accepts only `0x57` or `0x61` [0x43bc68].
Multi-byte numbers are sent as 7-bit groups, least significant first.

| Direction | Bytes | Meaning |
|---|---|---|
| host → pedal | `F0 7E 00 06 01 F7` | Universal identity request |
| pedal → host | `F0 7E cc 06 02 52 dev …` | Identity reply; byte 6 = device id |
| pedal → host | `F0 7E cc 06 01 F7` | Pedal asks for identity; host answers `F0 7E 00 06 02 52 dev 00 00 00 31 30 30 30 F7` |
| host → pedal | `F0 52 00 dev 01 F7` | Begin update. Answer: status 0 = ready, 0x0B = not in update mode, 0xFF = abort |
| host → pedal | `F0 52 00 dev 0A a×5 s×5 F7` | Erase `s` bytes at `a` |
| host → pedal | `F0 52 00 dev 02 a×5 n×2 <packed data> crc×5 F7` | Write `n` (2048) bytes at `a` |
| host → pedal | `F0 52 00 dev 04 F7` | Finish |
| pedal → host | `F0 52 00 dev 00 st F7` | Status `st`: 0 = OK, 0xFF = abort, others (3, 8, …) = error, so resend |
| pedal → host | `F0 52 00 dev 02 …` | Treated as OK (status 0) |
| pedal → host | `F0 52 00 dev 01/04/05 …` | Host acknowledges with `F0 52 00 dev 00 00 F7` |

**Packing** [0x401080]: data is cut into groups of 7 bytes. Each group is sent as one header byte
holding the high bits (0x40 = first byte, 0x20 = second, …), followed by the 7 bytes with their
high bit cleared. 2048 data bytes become 2341 bytes, so one write message is 2359 bytes.

**Checksum** [0x401030]: CRC-32 of the unpacked data (reflected, poly 0xEDB88320, table at
[0x43b6b0]), init 0xFFFFFFFF, **no final XOR**.

## Sequence [0x404320]

1. Identity request; wait up to 30 s; check the device id.
2. Send *begin*; wait for status (no timeout in Zoom's updater).
3. Wait 500 ms, then run the step table [0x43bc70]:

| # | Op | Address | Size | Resource |
|---|---|---|---|---|
| 1 | erase | 0x0EF000 | 0x1000 | (sector holding the version tag) |
| 2 | erase | 0x000000 | 0x40000 | |
| 3 | write | 0x000000 | 0x40000 | 136 |
| 4 | erase | 0x3FD000 | 0x3000 | |
| 5 | write | 0x3FD000 | 0x3000 | 133 |
| 6 | erase | 0x0F0000 | 0x2C7000 | |
| 7 | write | 0x0F0000 | 0x2C7000 | 137 |
| 8 | erase | 0x040000 | 0xB0000 | |
| 9 | write | 0x040000 | 0xB0000 | 129 |

4. Send *finish*; wait up to 30 s.

Timing and retries: an erase waits up to 30 s for its status. Each write block waits 1 s.
On a timeout, or on a status other than 0 or 0xFF, the message is resent after 100 ms, up to 6
attempts in all. Status 0xFF aborts at once.

## Independent confirmation

Luca's MIDISTOMP project captured the same protocol on the USB bus (its
[`docs/dev/flash-protocol.md`](https://github.com/matujuice/zoom-ms-midistomp/blob/master/docs/dev/flash-protocol.md)):
the same messages, packing and CRC, and the same 2048-byte blocks. It also shows that a bad CRC
gets status `08` and a resend then succeeds. MIDISTOMP updaters set skipped steps to type 0,
which this flasher reads from the updater's own step table.

## Notes

- Step 1 erases the sector holding the main firmware's `2.10` tag first. A half-finished update
  therefore leaves no valid version tag, and the pedal stays in update mode.
- Steps 2–3 rewrite the boot code. A unit whose first 4 KB (0x0000–0x0FFF) was blank, with the
  rest of the boot code intact, was repaired by writing back sector 0 from resource 136 with a
  flash programmer. That looks like an update interrupted during step 3. This is why the web
  flasher skips steps 2–3 unless asked.

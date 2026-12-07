import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {connect} from 'node:net';
import {mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';

import {parseNativeStream, assemble, decodeNative, packetToPcm16} from '../lib/stream.mjs';
import {parseSerial, interpretTake, crossCheckMidi} from '../lib/midi.mjs';
import {foldScans, scanTicks, explainJudgement} from '../lib/keybed.mjs';
import {frameAnchorsToClock, anchorsToClock, alignDual, planJig, nextFullTakeRoom,
  localOnly, nativeFrameToMs, msToNativeFrames, framesAlign, requireCurrentGeneration,
  pickNextDualTake, checkCalibration} from '../lib/clock.mjs';
import {overdubAlignment, applyCorrection, monitorVerdict, planPackets,
  feedbackFramesPerMs, decodeFeedback} from '../lib/output.mjs';
import {buildDualDemo, buildLocalMonitor, verifyDeliverable, compareReceipts}
  from '../lib/artifact.mjs';
import {readWav, encodeWav, sidecar} from '../lib/wav.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const read = p => readFile(join(ROOT, p));
const json = async p => JSON.parse(await read(p));
const sha = b => createHash('sha256').update(b).digest('hex');

// ---------- live device plumbing ----------
async function harness(t) {
  const d = await mkdtemp(join(tmpdir(), 'lesson-test-'));
  const kids = [];
  t.after(async () => {
    for (const p of kids) {
      if (p.exitCode === null && p.signalCode === null) {
        const x = once(p, 'exit'); p.kill(); await x;
      }
    }
    await rm(d, {recursive: true, force: true});
  });
  return {d, async start(file, ...args) {
    const p = spawn(process.execPath, [file, ...args], {cwd: ROOT,
      stdio: ['ignore', 'pipe', 'inherit']});
    kids.push(p);
    const [data] = await once(p.stdout, 'data');
    return {p, port: Number(data.toString())};
  }};
}
function call(port, x) {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.end(JSON.stringify(x) + '\n'));
    const b = [];
    s.on('data', c => b.push(c));
    s.on('end', () => { try { resolve(JSON.parse(Buffer.concat(b))); } catch (e) { reject(e); } });
    s.on('error', reject);
  });
}
async function readTake(port, {boot, epoch, writes, take, unit, origins}) {
  if (!writes) {
    const st = await call(port, {op: 'status'});
    writes = st.ring.filter(r => r.take === take || !r.take).map(r => r.write);
  }
  const packets = [];
  for (const write of writes) {
    const r = await call(port, {op: 'read', boot, epoch, write});
    if (r.error) continue;
    const native = Buffer.from(r.bytes, 'base64');
    const parsed = parseNativeStream(native, {unit}).packets;
    if (!parsed.length) continue;
    const p = parsed[0];
    packets.push({boot: p.boot, epoch: p.epoch, slot: p.slot, write: r.write, start: p.start,
      frames: p.frames, channels: p.channels, bits: p.bits, seed: p.seed, take, unit,
      native});
  }
  const ev = assemble(packets, {origins: origins ?? {}});
  for (const tr of ev.tracks) {
    const parts = packets.filter(p => p.start >= tr.first_frame && p.start < tr.last_frame)
      .sort((a, b) => a.start - b.start).map(packetToPcm16);
    tr.pcm16_base64 = Buffer.concat(parts).toString('base64');
    tr.take = take; tr.unit = unit;
  }
  return {packets, ...ev};
}

// ---------- native ring ----------
test('native packets: header+CRC proof, half reads and duplicate slots are not new audio', async () => {
  const raw = await read('fixtures/mic-native.bin');
  const {packets, issues} = parseNativeStream(raw);
  assert.equal(issues.length, 0);
  assert.equal(packets.length, 5);
  for (const p of packets) assert.equal(p.channels, 1);
  // Slice a packet in half: it must not become a short take.
  const half = raw.subarray(0, packets[1].offsetInSource ?? 502 + 251);
  const partial = parseNativeStream(half);
  assert.ok(partial.issues.some(i => i.kind === 'partial'));
  assert.ok(partial.packets.length <= 2);
  // Corrupt one CRC byte: rejected, not repaired from a later read.
  const corrupt = Buffer.from(raw);
  corrupt[502 + 6] ^= 0xff;
  const bad = parseNativeStream(corrupt);
  assert.ok(bad.issues.some(i => i.kind === 'crc' || i.kind === 'header'));
  assert.equal(bad.packets.length <= 4, true);
});

test('covering ring and re-read at other width never create tracks', async () => {
  const raw = await read('fixtures/line-native.bin');
  const {packets} = parseNativeStream(raw);
  // The fixture re-sends slot 4 identically: same audio, counted once.
  const ev = decodeNative(raw);
  assert.equal(ev.tracks.length, 1);
  assert.equal(ev.tracks[0].first_frame, 0);
  assert.equal(ev.tracks[0].last_frame, 960);
  assert.equal(ev.duplicates.length, 1);
  // A gap is a gap, not padding: the mic fixture has 960..1200 missing.
  const mic = decodeNative(await read('fixtures/mic-native.bin'));
  assert.deepEqual(mic.gaps.map(g => [g.from, g.to]), [[960, 1200]]);
  assert.equal(mic.tracks.length, 1);
  assert.equal(mic.tracks[0].last_frame, 960);
  assert.ok(mic.fragments.some(f => f.first_frame === 1200 && f.orphan));
  // Re-read at 8 bits: same frame content is a duplicate, not a second take.
  const alt = packets.map(p => {
    const pcm = packetToPcm16(p);
    const body = Buffer.alloc(p.frames * p.channels);
    for (let i = 0; i < p.frames * p.channels; i++) body[i] = pcm.readInt16LE(i * 2) >> 8;
    const buf = Buffer.alloc(18 + body.length + 4);
    p.native.copy(buf, 0, 0, 18);
    buf[15] = 8;
    body.copy(buf, 18);
    buf.writeUInt32LE(crc32(buf.subarray(0, buf.length - 4)), buf.length - 4);
    const parsed = parseNativeStream(buf).packets[0];
    return {...p, ...parsed, native: buf};
  });
  const ev2 = assemble(alt);
  assert.equal(ev2.tracks.length, 1);
  assert.ok(ev2.duplicates.length >= 1);
});

test('reopen reads no old ring and the capture history stays on disk', async t => {
  const {d, start} = await harness(t);
  const disk = join(d, 'mic');
  const a = await start('codec.mjs', 'mic-A', '0', disk, '47960');
  await call(a.port, {op: 'configure', boot: 1, epoch: 2, route: 'wordclock'});
  await call(a.port, {op: 'start', boot: 1, take: 'raw-1'});
  await call(a.port, {op: 'advance', boot: 1, frames: 720, seed: 9});
  const ok = await call(a.port, {op: 'read', boot: 1, epoch: 2, write: 2});
  assert.ok(!ok.error);
  a.p.kill(); await once(a.p, 'exit');
  const b = await start('codec.mjs', 'mic-A', '0', disk, '47960');
  const st = await call(b.port, {op: 'status'});
  assert.equal(st.boot, 2);
  assert.equal(st.ring.length, 0);
  assert.ok(st.captures.length >= 3);
  for (const w of [0, 1, 2, 3]) assert.ok((await call(b.port, {op: 'read', boot: 2, epoch: 2, write: w})).error);
});

// ---------- MIDI ----------
test('serial MIDI: running status, embedded clock byte, tick wrap, boot boundary', async () => {
  const events = (await read('fixtures/midi-events.ndjson')).toString().trim().split('\n').map(JSON.parse);
  const parsed = parseSerial(events);
  assert.equal(parsed.generations.length, 2);
  const g11 = parsed.generations[0], g12 = parsed.generations[1];
  // 90 3c 64 -> note on 60 then b0 40 7f sustain, with f8 inside the stream.
  assert.ok(g11.messages.some(m => m.kind === 'NOTE_ON' && m.note === 60));
  assert.ok(g11.messages.some(m => m.kind === 'CONTROL' && m.controller === 64));
  assert.ok(g11.clocks.length >= 2);
  assert.ok(parsed.warnings.some(w => w.kind === 'data-without-status' && w.boot === 12),
    'bytes after a reboot with no running status are not invented notes');
  const take = interpretTake({generations: parsed.generations,
    audio: {rate_hz: 48000, instrument: 'piano'}, midi: {tick_us: 1000}, rateHz: 48000});
  // New take starts mid-bar: the held 67 note has no release and is an open boundary.
  const boundary12 = take.boundaries.find(b => b.boot === 12);
  assert.equal(boundary12.entry, 'mid-run entry: earlier bars are not backfilled');
  // Boot 12 is a *new* take entered mid-run.  Only the genuinely sent note-on
  // (67, at tick 12) exists there: no earlier silent key is backfilled.
  const boot12 = take.notes.filter(n => n.boot === 12);
  assert.equal(boot12.length, 1);
  assert.equal(boot12[0].note, 67);
  assert.equal(take.boundaries[0].sustain_at_end, false);
  // The old take's two notes belong to boot 11 and are not copied forward.
  assert.equal(take.notes.filter(n => n.boot === 11).length, 2);
});

test('sustain holds a note past key-up; unknown note-ons stay silent', () => {
  const rec = [
    {boot: 1, seq: 0, tick: 100, hex: '903c64'},
    {boot: 1, seq: 1, tick: 110, hex: 'b0407f'},  // pedal holds BEFORE key-up
    {boot: 1, seq: 2, tick: 120, hex: '803c00'},  // key-up: not released yet
    {boot: 1, seq: 3, tick: 130, hex: 'b04000'},  // real lift: now released
  ];
  void 0;
  const parsed = parseSerial(rec);
  const take = interpretTake({generations: parsed.generations, rateHz: 48000});
  const n = take.notes.find(x => x.note === 60);
  assert.equal(n.release_condition, 'sustain-lift');
  assert.equal(n.released_local, 130);
  assert.equal(take.unknowns.length, 0, 'key-up at 110 is matched to the sounding note');
  const releaseOnly = parseSerial([{boot: 1, seq: 0, tick: 1, hex: '803c40'}]);
  const take2 = interpretTake({generations: releaseOnly.generations});
  assert.equal(take2.notes.length, 0);
  assert.ok(take2.unknowns.some(u => u.kind === 'unmatched-release'));
});

// ---------- clocks ----------
test('per-device measured rates from real latch edges; no inherited calibration', async () => {
  const plan = await json('fixtures/lesson-plan.json');
  const a = plan.conditional_measurement_returns['choose-A'].actual_anchors;
  const mic = frameAnchorsToClock(a.map(x => ({local: x.mic_frame, common_ms: x.common_ms})));
  const line = frameAnchorsToClock(a.map(x => ({local: x.line_frame, common_ms: x.common_ms})));
  assert.equal(mic.nearest_allowed_rate, 47960);
  assert.equal(line.nearest_allowed_rate, 48000);
  assert.ok(mic.ppm < 0);
  // The clocks disagree by a real amount at the same edge; alignment must
  // keep an interval, not force equality.
  const dual = alignDual({room: 'A', epoch: 1,
    jig: {rate: 48000, witness: 'cable-latched', ready_at: 460},
    edges: a.flatMap(x => ['mic', 'line', 'out'].map(dev => ({
      epoch: 1, device: dev, trigger: x.edge, ms: x.common_ms, rate: 48000,
      elapsed_us: (x.common_ms[0] - 460) * 1000, frame: x[`${dev}_frame`]}))),
    origins: {mic: {first: 0, last: 7194}, line: {first: 0, last: 7200}}});
  assert.equal(dual.dual_proven, true);
  assert.ok(dual.common_ms[1] > dual.common_ms[0]);
  // A stale epoch must be refused outright.
  assert.throws(() => requireCurrentGeneration({edges: [{epoch: 7, frame: 100, elapsed_us: 1000, rate: 48000}],
    epoch: 1, rate: 48000, expectedRate: 48000}), /another epoch/);
  // An elapsed time claiming more frames than were sampled is refused.
  assert.throws(() => requireCurrentGeneration({edges: [{epoch: 1, frame: 100, elapsed_us: 5000, rate: 48000}],
    epoch: 1, rate: 48000, expectedRate: 48000}), /did not sample/);
});

test('local-only monitor is never a dual track; loan plan validates one room', async () => {
  const plan = await json('fixtures/lesson-plan.json');
  const p = planJig({plan});
  assert.equal(p.full_dual_rooms.length <= 1, true);
  assert.equal(p.second_room_can_finish, false);
  assert.equal(p.local_monitor_runs_unaffected, true);
  assert.ok(p.local_only_rooms.includes(p.other_room.room));
  const m = localOnly({room: 'B', unit: 'line', frames: [0, 240]});
  assert.equal(m.dual_proven, false);
  // And the selection uses actual receipts, not a schedule.
  const facts = {
    room: 'A', now_ms: 650, deadline_ms: 680, clock_ready_at_ms: 460, epoch: 1,
    jig: {witness: 'cable-latched', ready_at: 460, at: 100},
    dual: {dual_proven: true, rates_are_current_generation: true, span_frames: {first: 0, last: 7194},
      common_ms: [460, 609], rates: {}, drift_at_last_edge: {}},
    local_clip: {frames: 6720}, receiver: {receipt: 'local'},
    actual_receipt_at: 650, local_monitor: {dual_proven: false}, replayed_now: true
  };
  const eligible = nextFullTakeRoom({rooms: [facts]});
  assert.equal(eligible.next_dual_take_room, 'A');
  const noJig = nextFullTakeRoom({rooms: [{...facts, room: 'B',
    jig: {witness: null}, dual: null, replayed_now: false}]});
  assert.equal(noJig.next_dual_take_room, null);
  assert.ok(noJig.rooms[0].blockers.length >= 3);
});

// ---------- keybed ----------
test('keybed ghosts are tentative, confirmed keys and sent note-ons survive, others join now', () => {
  // A rectangle 0:0 + 0:1 + 1:0 implies 1:1 may be a ghost.
  const reads = [
    {revision: 1, at: 0, row: 0, columns: [0, 1]},
    {revision: 1, at: 2, row: 1, columns: [0, 1]},   // 1:1 looks like the 4th corner
    {revision: 1, at: 4, row: 2, columns: [3]},      // an independent key confirms at once
  ];
  const f = foldScans(reads);
  assert.ok(f.confirmed.some(k => k.key === '2:3'));
  assert.ok(f.sent_note_ons.some(k => k.key === '2:3'));
  assert.ok(f.ambiguities.some(a => a.kind === 'rectangle'));
  // The independent key was not delayed by the possible ghost.
  assert.equal(f.events.find(e => e.kind === 'note-on' && e.key === '2:3').at, 4);
  // Wiring change: two reads on different revisions never become one chord.
  const w = foldScans([
    {revision: 1, at: 0, row: 0, columns: [0]},
    {revision: 2, at: 2, row: 1, columns: [0]},
  ]);
  assert.equal(w.wiringChanges.length, 1);
  assert.ok(w.sent_note_ons.some(k => k.key === '0:0'));
});

// ---------- output / overdub / usb ----------
test('DAC states: queued is not played; overdub aligns from actual loopback, not host time', async () => {
  const rec = await json('fixtures/recording.json');
  const al = overdubAlignment({stimulusFrame: rec.loopback.stimulus_frame,
    capturedBounds: rec.loopback.captured_pulse_bounds, readbackFrame: rec.loopback.output_readback_frame,
    correlationWindow: rec.overdub.loopback_correlation_window,
    allowance: rec.overdub.phase_error_allowable_frames});
  assert.equal(al.delay_frames[0], 26);
  assert.throws(() => overdubAlignment({stimulusFrame: 1200, capturedBounds: [1310, 1313],
    readbackFrame: 1200, correlationWindow: [8, 96]}), /outside/);
  // A correction adds range; it never rewrites a downloaded take.
  const fixed = applyCorrection({prior: {take: 'x', first_frame: 0, last_frame: 960, history: []},
    correction: {at: 1050, last_frame: 1200}, downloaded: {last_frame: 960}});
  assert.equal(fixed.effective.last_frame, 1200);
  assert.equal(fixed.history.at(-1).rewrote_downloaded, false);
  assert.equal(fixed.downloaded_unchanged.last_frame, 960);
  // One disconnected input: short local monitor only, never a full archive.
  assert.equal(monitorVerdict({inputConnected: false, channel: 'mic', frames: 240,
    archiveRequired: true}).deliverable, true);
  assert.equal(monitorVerdict({inputConnected: false, channel: 'mic', frames: 960,
    archiveRequired: true}).deliverable, false);
});

test('USB: feedback fractional frames/ms, no starvation from nominal packing, real boundary adoption', async () => {
  assert.ok(Math.abs(decodeFeedback('00b400') - 46080 / 16384) < 1e-9);
  for (const [setting, ppm] of [[1, 35], [2, -80], [2, 70]]) {
    const p = planPackets({setting, ppm, microframes: 800});
    const consumed = p.packets.reduce((a, x) => a + x.frames_wanted, 0);
    assert.ok(Math.abs(consumed - p.frames_per_ms * 100) < 2, 'packing follows feedback, not nominal');
    assert.ok(p.packets.slice(1).every(x => x.fifo_after <= 192));
  }
  // At 44100 the fixed 44.1 frames/ms feedback forces the packet size to
  // change; a nominal 48k table would overrun the FIFO.
  const p44 = planPackets({setting: 1, ppm: 0, microframes: 800, minStable: 40, maxStable: 144});
  assert.ok(p44.packets.some(x => x.frames_wanted === 44 || x.frames_wanted === 45));
});

// ---------- artifacts ----------
test('dual demo keeps originals, real gap and receipt ranges cross-check', async () => {
  const micRaw = await read('fixtures/mic-native.bin');
  const lineRaw = await read('fixtures/line-native.bin');
  const mic = decodeNative(micRaw); const line = decodeNative(lineRaw);
  const rec = await json('fixtures/recording.json');
  const dual = {dual_proven: true, route: 'wordclock', span_frames: {first: 0, last: 960},
    common_ms: [1000, 1019.98], rates: {}};
  const demo = buildDualDemo({room: 'A-B', mic: {...mic.tracks[0], take: 'punch-18'},
    line: {...line.tracks[0], take: 'punch-18'}, dual, outAnchor: null,
    playedRangeMs: [1000, 1020], receipts: [{room: 'A', first_frame: 0, last_frame: 960}]});
  assert.equal(demo.card.derived, true);
  assert.equal(demo.card.originals.length, 2);
  const chk = verifyDeliverable({wav: demo.wav, card: demo.card, notes: [], played: [],
    receipts: [{room: 'A', first_frame: 0, last_frame: 960}]});
  assert.equal(chk.ok, true);
  // A receipt beyond the file is a real problem, not silently clipped.
  const bad = verifyDeliverable({wav: demo.wav, card: demo.card, notes: [],
    receipts: [{room: 'A', first_frame: 0, last_frame: 1200}]});
  assert.equal(bad.ok, false);
  // Legacy reader accepts only the exact format.
  assert.throws(() => readWav(encodeWav(Buffer.alloc(8), {rate: 44100, channels: 2}), null));
  const legacy = readWav(await read('fixtures/old-take.wav'), await json('fixtures/old-take.json'));
  assert.equal(legacy.frames, 480);
});

test('both teaching ends can compare their own receipt ranges for one take', () => {
  const r = compareReceipts([{take: 't1', room: 'A', first_frame: 0, last_frame: 960},
    {take: 't1', room: 'B', first_frame: 480, last_frame: 1200}]);
  assert.deepEqual(r[0].common_overlap, [480, 960]);
  assert.equal(r[0].both_ends_can_review, true);
});

// ---------- live integration ----------
test('live codecs: two rates, real ring reads, reopen produces new data', async t => {
  const h = await harness(t);
  const mic = await h.start('codec.mjs', 'mic-A', '0', join(h.d, 'mic'), '47960');
  const line = await h.start('codec.mjs', 'line-A', '0', join(h.d, 'line'), '48040');
  for (const [dev, unit] of [[mic, 'mic'], [line, 'line']]) {
    await call(dev.port, {op: 'start', boot: 1, take: 'live-1'});
    for (let i = 0; i < 3; i++) await call(dev.port, {op: 'advance', boot: 1, frames: 240, seed: i + 3});
    const ev = await readTake(dev.port, {boot: 1, epoch: 1, writes: [0, 1, 2], take: 'live-1', unit});
    assert.equal(ev.tracks.length, 1);
    assert.equal(ev.tracks[0].frames, 720);
    assert.ok(Buffer.from(ev.tracks[0].pcm16_base64, 'base64').some(v => v !== 0));
    assert.equal(ev.tracks[0].channels, unit === 'line' ? 2 : 1);
  }
  // Reopen the same disk: new boot, no old ring, fresh audio differs.
  mic.p.kill(); await once(mic.p, 'exit');
  const again = await h.start('codec.mjs', 'mic-A', '0', join(h.d, 'mic'), '47960');
  await call(again.port, {op: 'start', boot: 2, take: 'live-2'});
  for (let i = 0; i < 2; i++) await call(again.port, {op: 'advance', boot: 2, frames: 240, seed: 77});
  // After a reopen the ring's absolute write counter continues; read the
  // blocks the device actually still holds, not the old indexes.
  const ev2 = await readTake(again.port, {boot: 2, epoch: 1, take: 'live-2', unit: 'mic',
    origins: {'2:1': 720}});
  assert.equal(ev2.tracks[0].frames, 480);
  assert.notEqual(ev2.tracks[0].pcm_sha256, '0');
});

test('live jig + codecs: mount, lock-stable, latch edges give a dual proof', async t => {
  const h = await harness(t);
  const jig = await h.start('clock-jig.mjs', '0', join(h.d, 'jig'));
  const mic = await h.start('codec.mjs', 'mic-A', '0', join(h.d, 'mic'), '48000');
  const line = await h.start('codec.mjs', 'line-A', '0', join(h.d, 'line'), '48000');
  const m = await call(jig.port, {op: 'mount', boot: 1, room: 'A', at_ms: 100, witness: 'cable-latched'});
  assert.ok(m.holder);
  assert.ok((await call(jig.port, {op: 'ready', boot: 1, room: 'A', at_ms: 400, witness: 'lock-stable'})).error);
  await call(jig.port, {op: 'ready', boot: 1, room: 'A', at_ms: 460, witness: 'lock-stable'});
  for (const dev of [mic, line]) {
    await call(dev.port, {op: 'configure', boot: 1, epoch: 2, route: 'wordclock'});
    await call(dev.port, {op: 'start', boot: 1, take: 'duet-live'});
    for (let i = 0; i < 20; i++) await call(dev.port, {op: 'advance', boot: 1, frames: 240, seed: 5});
  }
  const edges = [];
  // Common time is monotonic: latch edges from all devices at one time,
  // then move to the next time.  A device's own frame is read back from its
  // hardware at the same elapsed microsecond.
  for (const [at, elapsed] of [[500, 40000], [560, 100000]]) {
    for (const [dev, unit] of [[mic, 'mic'], [line, 'line']]) {
      const e = await call(jig.port, {op: 'edge', boot: 1, room: 'A', at_ms: at, device: unit,
        tick: at, trigger: 1, elapsed_us: elapsed});
      assert.ok(!e.error, JSON.stringify(e));
      const latch = await call(dev.port, {op: 'latch-edge', boot: 1, epoch: 2, trigger: 1,
        elapsed_us: elapsed});
      assert.ok(!latch.error, JSON.stringify(latch));
      edges.push({epoch: 2, device: unit, trigger: 1, rate: 48000,
        ms: [at, at + 0.04], elapsed_us: elapsed, frame: latch.frame});
    }
  }
  const dual = alignDual({room: 'A', epoch: 2,
    jig: {rate: 48000, witness: 'cable-latched', ready_at: 460},
    edges, origins: {mic: {first: 0, last: 4800}, line: {first: 0, last: 4800}}});
  assert.equal(dual.dual_proven, true);
  assert.ok(dual.common_ms[1] > dual.common_ms[0]);
  await call(jig.port, {op: 'release', boot: 1, room: 'A', at_ms: 620, witness: 'cable-free'});
  const second = await call(jig.port, {op: 'mount', boot: 1, room: 'B', at_ms: 630, witness: 'cable-latched'});
  // The jig itself permits the mount; the loan math says it cannot finish.
  assert.ok(second.holder, 'jig accepts a B mount after release');
  const plan = await json('fixtures/lesson-plan.json');
  const p = planJig({plan, actual: {room: 'A', ready_at_ms: 460, release_at_ms: 610}});
  assert.equal(p.second_room_can_finish, false);
});

test('live keybed: row drive needs settle, ghost column is read but not confirmed', async t => {
  const h = await harness(t);
  const kb = await h.start('key-matrix.mjs', 'A', '0', join(h.d, 'kb'));
  await call(kb.port, {op: 'contacts', boot: 1, at: 1, closed: [0, 1, 4]});
  await call(kb.port, {op: 'drive', boot: 1, at: 2, row: 0});
  assert.ok((await call(kb.port, {op: 'read', boot: 1, at: 3})).error);
  const r = await call(kb.port, {op: 'read', boot: 1, at: 4});
  assert.deepEqual(r.columns, [0, 1]);
  const f = foldScans([{revision: 1, at: 4, row: 0, columns: r.columns},
    {revision: 1, at: 7, row: 1, columns: [0, 1]}]);
  assert.ok(f.tentative.some(k => k.key === '1:1'), '0:0+0:1+1:0 expose 1:1 as a possible ghost');
});

test('live USB: alternate adopted at a frame boundary, FIFO 192, reconnect drops unplayed', async t => {
  const h = await harness(t);
  const usb = await h.start('usb-audio.mjs', 'A', '0', join(h.d, 'usb'));
  const root = await call(usb.port, {op: 'attach', boot: 1, serial: 'k7', ppm: 70});
  const cid = root.connection;
  const c = x => call(usb.port, {boot: 1, connection: cid, ...x});
  await c({op: 'alternate', setting: 2, take: 'usb-lesson'});
  assert.ok((await c({op: 'packet', setting: 2, frames: 50, bytes: Buffer.alloc(200, 1).toString('base64')})).error);
  await c({op: 'sync', to: 16});
  const fb = await c({op: 'feedback'});
  const rate = decodeFeedback(fb.packet);
  assert.ok(Math.abs(rate - feedbackFramesPerMs(2, 70)) < 1e-4);
  await c({op: 'packet', setting: 2, frames: 50, bytes: Buffer.alloc(200, 2).toString('base64')});
  await c({op: 'sync', to: 24});
  // Reconnect: unplayed FIFO is dropped; consumed bytes remain.
  await c({op: 'packet', setting: 2, frames: 50, bytes: Buffer.alloc(200, 3).toString('base64')});
  await c({op: 'detach'});
  const n = await call(usb.port, {op: 'attach', boot: 1, serial: 'k7', ppm: -80});
  assert.ok(n.connection > cid);
  assert.equal(n.fifo, 0);
  const lastConsumed = n.consumed.at(-1);
  assert.ok(Buffer.from(lastConsumed.bytes, 'base64').subarray(0, 200).every(v => v === 2 || v === 1));
});

test('live lesson desks record receipts per end and refuse cross-room writes', async t => {
  const h = await harness(t);
  const a = await h.start('lesson-desk.mjs', 'A', '0', join(h.d, 'a'));
  const b = await h.start('lesson-desk.mjs', 'B', '0', join(h.d, 'b'));
  const post = (p, x) => fetch(`http://127.0.0.1:${p}/takes`, {method: 'POST', body: JSON.stringify(x)});
  const base = {take: 'duet-A11', lesson: 'lesson-1', kind: 'archive', tracks: ['voice', 'line'],
    first_frame: 0, last_frame: 480};
  const ra = await post(a.port, {...base, room: 'A', receipt: 'a-1'});
  assert.equal(ra.status, 200);
  const rb = await post(b.port, {...base, room: 'B', receipt: 'b-1', first_frame: 240, last_frame: 600});
  assert.equal(rb.status, 200);
  assert.equal((await post(a.port, {...base, room: 'B', receipt: 'a-wrong'})).status, 409);
  const rowsA = await fetch(`http://127.0.0.1:${a.port}/takes`).then(x => x.json());
  const rowsB = await fetch(`http://127.0.0.1:${b.port}/takes`).then(x => x.json());
  const cmp = compareReceipts([...rowsA, ...rowsB]);
  assert.deepEqual(cmp[0].common_overlap, [240, 480]);
});

test('clock change: a calibration from an older epoch/route/rate is refused', async t => {
  const h = await harness(t);
  const dev = await h.start('codec.mjs', 'mic-A', '0', join(h.d, 'mic'), '47960');
  const before = await call(dev.port, {op: 'status'});
  const calOld = {boot: before.boot, epoch: before.epoch, route: before.route, rate: 47960};
  const same = checkCalibration({calibration: calOld, status: before});
  assert.equal(same.calibration_used, true);
  // Actually adopt a new route/rate/epoch through the hardware.
  await call(dev.port, {op: 'configure', boot: 1, epoch: 2, route: 'wordclock'});
  const after = await call(dev.port, {op: 'status'});
  const changed = checkCalibration({calibration: calOld, status: after});
  assert.equal(changed.calibration_used, false);
  assert.ok(changed.mismatch.some(m => m.includes('epoch')));
  assert.ok(changed.mismatch.some(m => m.includes('route')));
  assert.equal(changed.conditions.rate, 47960, 'status reports the actually adopted rate');
});

test('next dual take is decided from real facts per room', () => {
  const ready = {room: 'A', epoch: 2, jig: {witness: 'cable-latched', ready_at: 460, at: 100},
    dual: {dual_proven: true, rates_are_current_generation: true,
      drift_at_last_edge: {within_tolerance: true}, common_ms: [500, 625]},
    local_clip: {frames: 6000, from_device: true},
    receipt: {at_ms: 650, kind: 'archive'}, replayed_now: true, require_replay: true};
  const noReplay = {...ready, room: 'B', replayed_now: false};
  const d = pickNextDualTake({rooms: [ready, noReplay], nowMs: 700});
  assert.equal(d.next_dual_take_room, 'A');
  assert.ok(d.rooms.find(r => r.room === 'B').blockers
    .includes('take not replayed from real samples this run'));
  // A feasible-looking room with no actual latch is not eligible.
  const sched = {...ready, room: 'C', jig: {witness: null}};
  assert.equal(pickNextDualTake({rooms: [sched], nowMs: 700}).next_dual_take_room, null);
});

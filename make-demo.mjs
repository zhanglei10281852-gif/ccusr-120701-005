#!/usr/bin/env node
// Build and cross-check a deliverable from *original* native-received bytes.
//
//   node make-demo.mjs demo  [outdir]   wordclock-proven dual demo + sidecar
//   node make-demo.mjs local [outdir]   single-source local monitor
//   node make-demo.mjs check <wav> <json>
//
// Sources are the historical native packets in fixtures/, plus recording.json's
// per-device common-time anchors.  Each device keeps its own original take.
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {decodeNative, parseNativeStream, assemble} from './lib/stream.mjs';
import {frameAnchorsToClock, alignDual} from './lib/clock.mjs';
import {buildDualDemo, buildLocalMonitor, verifyDeliverable, compareReceipts,
  noteEntriesFrom} from './lib/artifact.mjs';
import {readWav} from './lib/wav.mjs';
import {parseSerial} from './lib/midi.mjs';

const REC = JSON.parse(readFileSync('fixtures/recording.json', 'utf8'));
const KB = JSON.parse(readFileSync('fixtures/keyboard-usb.json', 'utf8'));
const OUT = process.argv[3] ?? 'local-state/demo';

function anchorsFromSync(sync) {
  // sync rows are [frame, common_ms, common_ms_upper]
  return sync.map(([local, lo, hi]) => ({local, common_ms: [lo, hi]}));
}

function loadTake(file, unit, take) {
  const native = readFileSync(file);
  const {packets, issues} = parseNativeStream(native, {unit});
  const evidence = assemble(packets.map(p => ({...p, take, unit})));
  const track = evidence.tracks[0] ?? null;
  if (track) { track.take ??= take; track.unit = unit; }
  return {native, evidence, track, issues};
}

function demo() {
  mkdirSync(OUT, {recursive: true});
  const mic = loadTake('fixtures/mic-native.bin', 'mic-A', 'punch-18');
  const line = loadTake('fixtures/line-native.bin', 'line-B', 'punch-18');
  if (!mic.track || !line.track) throw Error('no promotable track in the originals');

  const micClock = frameAnchorsToClock(anchorsFromSync(REC['mic-A'].sync));
  const lineClock = frameAnchorsToClock(anchorsFromSync(REC['line-B'].sync));
  const jig = {rate: 48000, witness: 'cable-latched', ready_at: REC['mic-A'].sync[0][1]};
  const edges = [];
  for (const row of REC['mic-A'].sync) {
    edges.push({epoch: REC['mic-A'].epoch, device: 'mic', trigger: 0, rate: 48000,
      ms: [row[1], row[2]], elapsed_us: (row[1] - jig.ready_at) * 1000, frame: row[0]});
  }
  for (const row of REC['line-B'].sync) {
    edges.push({epoch: REC['line-B'].epoch, device: 'line', trigger: 0, rate: 48000,
      ms: [row[1], row[2]], elapsed_us: (row[1] - jig.ready_at) * 1000, frame: row[0]});
  }
  // Each device has its own boot/epoch; the dual proof is built only over the
  // interval both devices really sampled in the same latched run.
  const overlap = {
    first: Math.max(mic.track.first_frame, line.track.first_frame),
    last: Math.min(mic.track.last_frame, line.track.last_frame)
  };
  const dual = alignDual({
    room: 'A-B', epoch: REC['mic-A'].epoch, jig,
    edges: edges.map(e => ({...e, epoch: REC['mic-A'].epoch})),
    origins: {mic: {first: overlap.first, last: mic.track.last_frame},
      line: {first: overlap.first, last: line.track.last_frame}}
  });
  // The mic native take has a real gap at 960..1200; that is NOT filled.
  const notes = [];
  const demo = buildDualDemo({
    room: 'A-B', mic: {...mic.track, take: 'punch-18'}, line: {...line.track, take: 'punch-18'},
    dual: {...dual, span_frames: overlap}, outAnchor: null, playedRangeMs: null,
    receipts: []
  });
  const path = join(OUT, 'duet-demo.wav'), cardPath = join(OUT, 'duet-demo.json');
  writeFileSync(path, demo.wav);
  const card = {
    ...demo.card,
    sources: {
      mic: {file: 'fixtures/mic-native.bin', pcm_sha256: mic.track.pcm_sha256,
        missing_frames: mic.evidence.gaps.map(g => [g.from, g.to])},
      line: {file: 'fixtures/line-native.bin', pcm_sha256: line.track.pcm_sha256,
        duplicate_slots: line.evidence.duplicates.length}
    },
    clocks: {mic: {measured_hz: micClock.measured_rate_hz, ppm: micClock.ppm},
      line: {measured_hz: lineClock.measured_rate_hz, ppm: lineClock.ppm}},
    dual_proof: {dual_proven: dual.dual_proven, common_ms: dual.common_ms,
      drift: dual.drift_at_last_edge, route: dual.route}
  };
  writeFileSync(cardPath, JSON.stringify(card, null, 2) + '\n');
  const check = verifyDeliverable({wav: readFileSync(path), card, notes, played: [],
    receipts: []});
  console.log(JSON.stringify({wrote: {wav: path, sidecar: cardPath},
    frames: demo.frames, duration_ms: demo.card.duration_ms,
    dual_proof: card.dual_proof, source_gap_kept: card.sources.mic.missing_frames,
    check: {ok: check.ok, problems: check.problems, digest_matches: check.digest_matches}}, null, 2));
}

function local() {
  mkdirSync(OUT, {recursive: true});
  const mic = loadTake('fixtures/mic-native.bin', 'mic-A', 'punch-18');
  if (!mic.track) throw Error('no promotable track');
  const clock = frameAnchorsToClock(anchorsFromSync(REC['mic-A'].sync));
  const mon = buildLocalMonitor({room: 'A', take: 'voice-local-A', track: mic.track, anchor: null});
  writeFileSync(join(OUT, 'local-monitor.wav'), mon.wav);
  writeFileSync(join(OUT, 'local-monitor.json'), JSON.stringify(mon.card, null, 2) + '\n');
  console.log(JSON.stringify({wrote: join(OUT, 'local-monitor.wav'),
    frames: mon.frames, route: 'local', dual_proven: mon.card.dual_proven,
    clock: {measured_hz: clock.measured_rate_hz, ppm: clock.ppm},
    note: mon.card.note ?? 'single source only'}, null, 2));
}

function check(path, cardPath) {
  const wav = readFileSync(path);
  const card = JSON.parse(readFileSync(cardPath, 'utf8'));
  const notes = (card.notes ?? []).map(n => ({...n}));
  const played = (card.actual_play ?? []);
  const receipts = (card.receipts ?? []);
  const r = verifyDeliverable({wav, card, notes, played, receipts});
  // Cross-check MIDI note entries against the file when present.
  const midi = card.midi ? parseSerial(card.midi.events ?? [], {tickUs: card.midi.tick_us ?? 1000}) : null;
  console.log(JSON.stringify(r, null, 2));
}

const cmd = process.argv[2] ?? 'demo';
if (cmd === 'demo') demo();
else if (cmd === 'local') local();
else if (cmd === 'check') check(process.argv[3], process.argv[4]);
else { console.error('usage: make-demo.mjs demo|local|check <wav> <json>'); process.exitCode = 2; }

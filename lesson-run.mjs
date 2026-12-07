#!/usr/bin/env node
// Local lesson + evidence entry point.
//
//   node lesson-run.mjs measure [A|B]      evaluate the loan plan and receipts
//   node lesson-run.mjs alignment [A|B]    per-device clock math from real edges
//   node lesson-run.mjs followups [A|B]    what is still missing per room
//   node lesson-run.mjs archives [dir]     cross-check a produced demo
//   node lesson-run.mjs live [A|B]         run real devices, print facts
//
// Everything here is JSON.  Nothing tags a take "dual" unless a real
// wordclock latch run and per-device ADC packets exist.
import {readFileSync} from 'node:fs';
import {planJig, nextFullTakeRoom, pickNextDualTake, alignDual,
  frameAnchorsToClock, localOnly} from './lib/clock.mjs';

import {fileURLToPath} from 'node:url';
import {dirname, join as joinPath} from 'node:path';
const ROOT = dirname(fileURLToPath(import.meta.url));
const fixture = name => readFileSync(joinPath(ROOT, 'fixtures', name), 'utf8');
const PLAN = JSON.parse(fixture('lesson-plan.json'));
const REC = JSON.parse(fixture('recording.json'));
const KB = JSON.parse(fixture('keyboard-usb.json'));

function roomFacts(choice) {
  const c = PLAN.conditional_measurement_returns[choice];
  const a = c.actual_anchors;
  const jig = {rate: 48000, witness: 'cable-latched', ready_at: c.clock_ready_at_ms,
    at: c.actual_mount_ms[0]};
  const edges = [];
  for (const x of a) {
    for (const dev of ['mic', 'line', 'out']) {
      edges.push({
        epoch: 1, device: dev, trigger: x.edge, ms: x.common_ms,
        // Elapsed common time since the jig's real lock-stable witness.
        elapsed_us: (x.common_ms[0] - c.clock_ready_at_ms) * 1000,
        frame: x[`${dev}_frame`], rate: 48000
      });
    }
  }
  const last = a.at(-1);
  const dual = alignDual({
    room: c.room, epoch: 1, jig, edges,
    origins: {
      mic: {first: 0, last: last.mic_frame},
      line: {first: 0, last: last.line_frame}
    }
  });
  const micClock = frameAnchorsToClock(
    a.map(x => ({local: x.mic_frame, common_ms: x.common_ms})));
  const lineClock = frameAnchorsToClock(
    a.map(x => ({local: x.line_frame, common_ms: x.common_ms})));
  return {
    room: c.room,
    choice,
    now_ms: c.teacher_actual_receipt_at,
    deadline_ms: PLAN.teacher_leases[c.room].deadline,
    clock_ready_at_ms: c.clock_ready_at_ms,
    epoch: 1,
    jig,
    edges,
    anchors: a.length,
    devices: {
      mic: {measured_hz: micClock.measured_rate_hz, ppm: micClock.ppm,
        frame_at_last_edge: last.mic_frame},
      line: {measured_hz: lineClock.measured_rate_hz, ppm: lineClock.ppm,
        frame_at_last_edge: last.line_frame},
      out: {frame_at_last_edge: last.out_frame}
    },
    local_clip: {
      frames: Math.round((c.local_adc_clip[1] - c.local_adc_clip[0]) / 1000 * 48000),
      at_ms: c.local_adc_clip,
      from_device: true,
      read_from: 'local ADC ring during this loan'
    },
    // The teacher's own desk recorded a local receipt.  It is a real fact
    // for `receiver`, but only for the single-source monitor.
    // The teaching end has actually received a monitor locally at this time.
    // That is a real receipt, but it is a single-source one.
    receiver: {receipt: 'local', at_ms: c.teacher_actual_receipt_at},
    receipt: {at_ms: c.teacher_actual_receipt_at, kind: 'local',
      monitor_span_ms: PLAN.minimum_local_monitors[c.room].at_ms,
      other_room_received_at_ms: c.other_monitor_received_at},
    actual_receipt_at: c.teacher_actual_receipt_at,
    receiver_evidence: {received_monitor_at_ms: c.other_monitor_received_at,
      local_monitor_range_ms: PLAN.minimum_local_monitors[c.room].at_ms},
    other_monitor_received_at: c.other_monitor_received_at,
    dual,
    // The local minimum is one source on its own clock.  It is never a
    // substitute for the two-track demo.
    local_monitor: localOnly({room: c.room,
      unit: PLAN.minimum_local_monitors[c.room].channels[0],
      frames: [0, Math.round((c.local_adc_clip[1] - c.local_adc_clip[0]) / 1000 * 48000)],
      clock: c.room === 'A' ? micClock : lineClock}),
    replayed_now: false   // only a live run that replayed sampled PCM sets this true
  };
}

function alignment(choice) {
  const c = PLAN.conditional_measurement_returns[choice];
  const micClock = frameAnchorsToClock(
    c.actual_anchors.map(x => ({local: x.mic_frame, common_ms: x.common_ms})));
  const lineClock = frameAnchorsToClock(
    c.actual_anchors.map(x => ({local: x.line_frame, common_ms: x.common_ms})));
  const outClock = frameAnchorsToClock(
    c.actual_anchors.map(x => ({local: x.out_frame, common_ms: x.common_ms})));
  const last = c.actual_anchors.at(-1);
  const sameInstantFrameDrift = (last.mic_frame - 0) - (last.line_frame - 0);
  return {
    room: c.room, epoch: 1,
    mic: {measured_hz: micClock.measured_rate_hz, ppm: micClock.ppm,
      nearest_allowed: micClock.nearest_allowed_rate, clock: micClock},
    line: {measured_hz: lineClock.measured_rate_hz, ppm: lineClock.ppm,
      nearest_allowed: lineClock.nearest_allowed_rate, clock: lineClock},
    out: {measured_hz: outClock.measured_rate_hz, ppm: outClock.ppm,
      clock: outClock},
    at_last_edge: {mic_frame: last.mic_frame, line_frame: last.line_frame,
      out_frame: last.out_frame, common_ms: last.common_ms},
    frame_difference_at_same_edge: sameInstantFrameDrift,
    equivalent_ms: sameInstantFrameDrift / 48,
    note: 'the two source clocks do not run at the same measured rate; alignment keeps a provable common interval, it does not force frame equality'
  };
}

function followups(choice) {
  const facts = roomFacts(choice);
  const other = facts.room === 'A' ? 'B' : 'A';
  const otherLocal = {
    room: other,
    // The other room never had the one cable in this loan: no jig witness,
    // no wordclock edges, no dual extent.  It only has a local monitor.
    epoch: 0,
    jig: {witness: null, ready_at: null, at: null},
    dual: {dual_proven: false, rates_are_current_generation: false},
    local_clip: {frames: 0, from_device: false, at_ms: null},
    receipt: {at_ms: PLAN.teacher_leases[other].actual_received, kind: 'local'},
    local_monitor: localOnly({room: other, unit: other === 'A' ? 'mic' : 'line',
      frames: [0, 240]}),
    replayed_now: false, require_replay: false,
    deadline_ms: PLAN.teacher_leases[other].deadline,
    other_room_monitor_at_ms: facts.other_monitor_received_at
  };
  const decision = pickNextDualTake({rooms: [facts, otherLocal],
    nowMs: facts.now_ms});
  const chosenResult = decision.rooms.find(r => r.room === facts.room);
  const otherResult = decision.rooms.find(r => r.room === other);
  return {
    chosen_room: facts.room,
    claims_this_loan: {
      [facts.room]: 'wordclock-latched dual measurement, clipped from real ADC packets',
      [other]: 'local single-source monitor only'
    },
    measured: {
      [facts.room]: {devices: facts.devices, clip_ms: facts.local_clip.at_ms,
        receipt_ms: facts.actual_receipt_at, dual_common_ms: facts.dual.common_ms,
        dual_proven: facts.dual.dual_proven},
      [other]: {local_monitor_only: true, receipt_ms: otherLocal.receipt.at_ms,
        dual_proven: false, clock: otherLocal.local_monitor.clock}
    },
    next_dual_take: {
      this_room_eligible: chosenResult.eligible,
      this_room_blockers: chosenResult.blockers,
      other_room_blockers: otherResult.blockers,
      other_room_can_receive_dual: false,
      verdict: chosenResult.eligible
        ? `${facts.room} can hand out the next dual take only after replaying from real samples`
        : `nothing ready yet: ${chosenResult.blockers.join('; ')}`
    },
    to_check_next_time_against_actual_device_facts: {
      mount_and_ready: facts.dual.anchors,
      measured_rates: facts.dual.rates,
      drift_at_last_edge: facts.dual.drift_at_last_edge,
      local_clip_ms: facts.local_clip.at_ms,
      local_receipt_at_ms: facts.actual_receipt_at,
      monitor_received_at_ms: facts.other_monitor_received_at
    },
    rule: 'do not convert a feasible schedule into a finished dual take; only a room holding a latched run and a replayed ADC take can hand one out'
  };
}

async function live() {
  const {startDevice, rpc} = await import('./lib/harness.mjs');
  const {parseNativeStream, assemble} = await import('./lib/stream.mjs');
  const {decodeNative} = await import('./lib/stream.mjs');
  const room = process.argv[3] ?? 'A';
  const dir = process.argv[4];
  const {mkdtemp} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const auto = await mkdtemp(join(tmpdir(), 'lesson-live-'));
  const codecs = [];
  const mk = async (unit, rate) => {
    const d = dir ? `${dir}/${unit}` : `${auto}/${unit}`;
    const c = await startDevice('codec.mjs', unit, '0', d, rate);
    codecs.push(c); return c;
  };
  const mic = await mk('mic-' + room, '48000');
  const line = await mk('line-' + room, '48000');
  const taken = {};
  for (const [unit, dev] of [['mic', mic], ['line', line]]) {
    await rpc(dev.port, {op: 'start', boot: 1, take: `live-${room}-${unit}`});
    const packets = [];
    for (let i = 0; i < 4; i++) {
      const adv = await rpc(dev.port, {op: 'advance', boot: 1, frames: 240, seed: 10 + i});
      if (adv.error) throw Error(adv.error);
      const read = await rpc(dev.port, {op: 'read', boot: 1, epoch: 1, write: i});
      if (!read.error) packets.push({
        ...read, take: `live-${room}-${unit}`, unit: `${unit}-${room}`,
        native: Buffer.from(read.bytes, 'base64')
      });
    }
    const ev = assemble(packets);
    taken[unit] = {packets_read: packets.length, tracks: ev.tracks.map(t => ({
      unit: t.unit, first_frame: t.first_frame, last_frame: t.last_frame,
      frames: t.frames, pcm_sha256: t.pcm_sha256, channels: t.channels,
      bits: t.bits, take: t.take
    })), gaps: ev.gaps, issues: ev.issues};
  }
  for (const c of codecs) await c.stop();
  console.log(JSON.stringify({room, read_from_devices: true, takes: taken}, null, 2));
}

async function liveDemo() {
  const {startDevice, rpc} = await import('./lib/harness.mjs');
  const {parseNativeStream, assemble, packetToPcm16} = await import('./lib/stream.mjs');
  const room = 'A';
  const {mkdtemp} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const auto = await mkdtemp(join(tmpdir(), 'lesson-demo-'));
  const jig = await startDevice(joinPath(ROOT, 'clock-jig.mjs'), '0', join(auto, 'jig'));
  const mic = await startDevice(joinPath(ROOT, 'codec.mjs'), 'mic-A', '0', join(auto, 'mic'), '48000');
  const line = await startDevice(joinPath(ROOT, 'codec.mjs'), 'line-A', '0', join(auto, 'line'), '48000');
  const out = await startDevice(joinPath(ROOT, 'codec.mjs'), 'out-A', '0', join(auto, 'out'), '48000');
  const devices = [jig, mic, line, out];
  try {
    // 1. Jig really latched: mount, wait the warm-up, lock-stable, then edges.
    const mount = await rpc(jig.port, {op: 'mount', boot: 1, room, at_ms: 100, witness: 'cable-latched'});
    if (!mount.holder) throw Error('jig did not mount');
    await rpc(jig.port, {op: 'ready', boot: 1, room, at_ms: 460, witness: 'lock-stable'});
    // 2. Both sources and the output latch to the wordclock in this epoch.
    for (const dev of [mic, line, out]) {
      const cfg = await rpc(dev.port, {op: 'configure', boot: 1, epoch: 2, route: 'wordclock'});
      if (cfg.error) throw Error(cfg.error);
      await rpc(dev.port, {op: 'start', boot: 1, take: 'duet-live'});
    }
    // 3. Sample from the real ADC rings.  The ring only retains four blocks,
    // so each block is read immediately after the advance that created it.
    const takes = {};
    for (const [dev, unit] of [[mic, 'mic'], [line, 'line']]) {
      const packets = [];
      for (let i = 0; i < 25; i++) {
        const a = await rpc(dev.port, {op: 'advance', boot: 1, frames: 240, seed: 11 + i});
        if (a.error) throw Error(a.error);
        const r = await rpc(dev.port, {op: 'read', boot: 1, epoch: 2, write: i});
        if (r.error) continue;
        const native = Buffer.from(r.bytes, 'base64');
        const parsed = parseNativeStream(native, {unit}).packets[0];
        packets.push({...parsed, write: i, take: 'duet-live', unit, native});
      }
      const ev = assemble(packets, {origins: {'1:2': 0}});
      for (const tr of ev.tracks) {
        tr.pcm16_base64 = Buffer.concat(
          packets.filter(p => p.start >= tr.first_frame && p.start < tr.last_frame)
            .sort((a, b) => a.start - b.start).map(packetToPcm16)).toString('base64');
        tr.take = 'duet-live'; tr.unit = unit;
      }
      takes[unit] = ev;
    }
    // 4. Real latch edges from hardware, at the same common instants.
    const edges = [];
    let firstMs = null, lastMs = null;
    for (const [at, elapsed] of [[500, 40000], [560, 100000]]) {
      for (const [dev, unit] of [[mic, 'mic'], [line, 'line']]) {
        const e = await rpc(jig.port, {op: 'edge', boot: 1, room, at_ms: at, device: unit,
          tick: at, trigger: at});
        if (e.error) throw Error(e.error);
        const latch = await rpc(dev.port, {op: 'latch-edge', boot: 1, epoch: 2, trigger: at,
          elapsed_us: elapsed});
        if (latch.error) throw Error(latch.error);
        edges.push({epoch: 2, device: unit, trigger: at, rate: 48000, ms: [at, at + 0.04],
          elapsed_us: elapsed, frame: latch.frame});
      }
    }
    // 5. Actually play the demo on the output device and read back what it consumed.
    const micTrack = takes.mic.tracks[0], lineTrack = takes.line.tracks[0];
    const mPcm = Buffer.from(micTrack.pcm16_base64, 'base64');
    const lPcm = Buffer.from(lineTrack.pcm16_base64, 'base64');
    // The DAC accepts at most 480 frames per write and 960 queued; play the
    // first 960-frame slice of the common extent as the demo.
    const frames = Math.min(960, micTrack.frames, lineTrack.frames);
    const mix = Buffer.alloc(frames * 4);
    for (let f = 0; f < frames; f++) {
      const m = mPcm.readInt16LE(f * 2);
      const l = lPcm.readInt16LE(f * 4), rr = lPcm.readInt16LE(f * 4 + 2);
      mix.writeInt16LE(Math.max(-32768, Math.min(32767, (l >> 1) + (m >> 1))), f * 4);
      mix.writeInt16LE(Math.max(-32768, Math.min(32767, (rr >> 1) + (m >> 1))), f * 4 + 2);
    }
    for (let first = 0; first < frames; first += 240) {
      const w = await rpc(out.port, {op: 'write', boot: 1, epoch: 2, first,
        data: mix.subarray(first * 4, (first + 240) * 4).toString('base64')});
      if (w.error) throw Error(w.error);
    }
    const advOut = await rpc(out.port, {op: 'advance', boot: 1, frames});
    if (advOut.error) throw Error(advOut.error);
    // The output device's own latch edge, after it has actually consumed frames.
    const outEdge = await rpc(jig.port, {op: 'edge', boot: 1, room, at_ms: 600, device: 'out',
      tick: 600, trigger: 600});
    const outLatch = await rpc(out.port, {op: 'latch-edge', boot: 1, epoch: 2, trigger: 600,
      elapsed_us: 40000});
    if (!outEdge.error && !outLatch.error) {
      edges.push({epoch: 2, device: 'out', trigger: 600, rate: 48000, ms: [600, 600.04],
        elapsed_us: 40000, frame: outLatch.frame});
    }
    const outSt = await rpc(out.port, {op: 'status'});
    const played = outSt.played.at(-1);
    if (!played) throw Error('output device recorded no actual play');
    // 6. Align only through the real edges; report the actual clock drift.
    const dualInput = {room, epoch: 2,
      jig: {rate: 48000, witness: 'cable-latched', ready_at: 460},
      edges, origins: {mic: {first: 0, last: micTrack.last_frame},
        line: {first: 0, last: lineTrack.last_frame}}};
    const dual = alignDual(dualInput);

    await rpc(jig.port, {op: 'release', boot: 1, room, at_ms: 620, witness: 'cable-free'});
    console.log(JSON.stringify({
      room, route: 'wordclock', read_from_devices: true,
      sources: {
        mic: {frames: micTrack.frames, channels: micTrack.channels,
          pcm_sha256: micTrack.pcm_sha256, unit: 'mic-A'},
        line: {frames: lineTrack.frames, channels: lineTrack.channels,
          pcm_sha256: lineTrack.pcm_sha256, unit: 'line-A'}
      },
      output: {consumed_frames: played.n, silent_frames: played.missing,
        played_sha256: played.sha256, take: played.take},
      dual: {dual_proven: dual.dual_proven, common_ms: dual.common_ms,
        measures: dual.rates, drift_at_last_edge: dual.drift_at_last_edge},
      jig_history: (await rpc(jig.port, {op: 'read'})).history
    }, null, 2));
  } finally {
    for (const d of devices) await d.stop();
  }
}

const cmd = process.argv[2] ?? 'measure';
const firstArg = process.argv[3];
if (cmd === 'measure') {
  const chosen = firstArg && firstArg.startsWith('choose-') ? firstArg : `choose-${firstArg ?? 'A'}`;
  const facts = roomFacts(chosen);
  const plan = planJig({plan: PLAN, actual: {
    room: facts.room,
    ready_at_ms: facts.jig.ready_at,
    release_at_ms: facts.local_clip.at_ms[1]
  }});
  const next = pickNextDualTake({rooms: [facts], nowMs: facts.now_ms});
  const otherRoom = facts.room === 'A' ? 'B' : 'A';
  console.log(JSON.stringify({
    choice: chosen,
    plan,
    measurement: {
      room: facts.room,
      jig_mount_ms: facts.jig.at,
      clock_ready_ms: facts.jig.ready_at,
      local_adc_clip_ms: facts.local_clip.at_ms,
      local_adc_frames: facts.local_clip.frames,
      teacher_receipt_ms: facts.actual_receipt_at,
      receipt_before_deadline: facts.actual_receipt_at <= facts.deadline_ms,
      other_room_monitor_received_ms: facts.other_monitor_received_at,
      devices: facts.devices,
      dual: {
        span_frames: facts.dual.span_frames,
        common_ms: facts.dual.common_ms,
        dual_proven: facts.dual.dual_proven,
        rates: facts.dual.rates,
        drift_at_last_edge: facts.dual.drift_at_last_edge
      }
    },
    local_monitor: {
      room: otherRoom,
      proof: facts.local_monitor.basis,
      dual_proven: false,
      note: 'local single-source; do not present as a dual-track take'
    },
    next: {rooms: next.rooms, next_dual_take_room: next.next_dual_take_room,
      rule: next.rule}
  }, null, 2));
} else if (cmd === 'plan') {
  // The conditional fixture describes two mutually exclusive arrangements.
  // Pick one, then hold the other room to the facts it actually produced:
  // a local monitor on its own clock, no latched jig, no dual claim.
  const chosenKey = `choose-${firstArg ?? 'A'}`;
  const chosenRoom = PLAN.conditional_measurement_returns[chosenKey].room;
  const otherRoom = chosenRoom === 'A' ? 'B' : 'A';
  const chosenFacts = roomFacts(chosenKey);
  const otherFacts = {
    room: otherRoom, epoch: 0,
    jig: {witness: null, ready_at: null, at: null},
    dual: {dual_proven: false, rates_are_current_generation: false},
    local_clip: {frames: 0, from_device: false, at_ms: null},
    receipt: {at_ms: PLAN.teacher_leases[otherRoom].actual_received, kind: 'local'},
    local_monitor: localOnly({room: otherRoom, unit: otherRoom === 'A' ? 'mic' : 'line',
      frames: [0, 240]}),
    replayed_now: false, require_replay: true,
    deadline_ms: PLAN.teacher_leases[otherRoom].deadline,
    other_room_monitor_at_ms: chosenFacts.other_monitor_received_at
  };
  const rooms = [chosenFacts, otherFacts];
  const decision = pickNextDualTake({rooms, nowMs: Math.max(...rooms.map(r => r.now_ms ?? 0))});
  console.log(JSON.stringify({choice: chosenKey, rooms: decision.rooms,
    next_dual_take_room: decision.next_dual_take_room,
    local_only_proofs: rooms.filter(r => !r.dual.dual_proven ||
      decision.rooms.find(x => x.room === r.room).blockers.length).map(r => ({
        room: r.room, proof: 'local single-source', dual_proven: false})),
    rule: decision.rule}, null, 2));
} else if (cmd === 'alignment') {
  const which = firstArg ?? 'A';
  console.log(JSON.stringify(alignment(`choose-${which}`), null, 2));
} else if (cmd === 'followups') {
  console.log(JSON.stringify(followups(`choose-${firstArg ?? 'A'}`), null, 2));
} else if (cmd === 'live') {
  (process.argv[4] === 'demo' ? liveDemo() : live())
    .catch(e => { console.error(e); process.exitCode = 1; });
} else {
  console.error('usage: lesson-run.mjs measure|alignment|followups|live');
  process.exitCode = 2;
}

// Cross-clock evidence.
//
// Common time is milliseconds.  Each device keeps its own sample clock.
// The only thing that joins two devices is a real wordclock latch edge taken
// while the jig was actually latched, plus each device's own native frame
// count at that same edge.  Nothing is aligned by receive time, packet
// number, boot number, or a calibration carried over from an older epoch.
//
// Frame-domain anchors are {local: <native frame>, common_ms: [lo, hi]}.
// Tick-domain anchors are {local: <local tick>, common_ms: [lo, hi]}.

export const TICK_MODULUS = 65536;
export const NOMINAL_RATE = 48000;
export const ALLOWED_RATES = [32000, 44100, 48000, 47960, 48040];

/** Unwrap a local 16-bit counter using already-ordered observations. */
export function unwrapSequence(values, {modulus = TICK_MODULUS} = {}) {
  const out = [];
  let last = null;
  for (const v of values) {
    if (!Number.isInteger(v) || v < 0 || v >= modulus) throw Error('counter outside modulus');
    if (last === null) { last = v; out.push(v); continue; }
    let candidate = Math.floor(last / modulus) * modulus + v;
    if (candidate - last > modulus / 2) candidate -= modulus;
    else if (last - candidate > modulus / 2) candidate += modulus;
    last = candidate;
    out.push(candidate);
  }
  return out;
}

/** Normalize anchors to {local, ms:[lo,hi]}, unwrapping in common-time order. */
export function normalizeAnchors(anchors, {modulus = TICK_MODULUS} = {}) {
  if (!anchors?.length) throw Error('no anchors: nothing proves the clocks joined');
  const raw = anchors.map(a => {
    const local = a.local ?? a.local_unwrapped;
    if (!Number.isInteger(local)) throw Error('anchor has no local counter');
    const ms = a.common_us ? [a.common_us[0] / 1000, a.common_us[1] / 1000]
      : Array.isArray(a.common_ms) ? [a.common_ms[0], a.common_ms[1]]
      : [a.common_ms, a.common_ms];
    if (!Number.isFinite(ms[0])) throw Error('anchor has no common time');
    return {local, ms};
  }).sort((a, b) => a.ms[0] - b.ms[0]);
  const needsUnwrap = raw.some(a => a.local >= modulus);
  const locals = needsUnwrap ? raw.map(a => a.local)
    : unwrapSequence(raw.map(a => a.local), {modulus});
  return raw.map((a, i) => ({local: locals[i], ms: a.ms}));
}

/** Pairwise clock checks for a *tick* domain (MIDI pad / key scan / jig tick). */
export function anchorsToClock(anchors, {tickUs = 1000} = {}) {
  const ordered = normalizeAnchors(anchors);
  const pairs = [];
  for (let i = 1; i < ordered.length; i++) {
    const dtMs = ordered[i].ms[0] - ordered[i - 1].ms[0];
    const dlTicks = ordered[i].local - ordered[i - 1].local;
    if (dtMs <= 0 || dlTicks <= 0) throw Error('anchor order contradicts common or local time');
    pairs.push({
      from: i - 1, to: i, common_ms: dtMs, local_ticks: dlTicks,
      local_ms: dlTicks * tickUs / 1000,
      rate_ppm: ((dlTicks * tickUs / 1000) - dtMs) / dtMs * 1e6,
      uncertainty_ms: [ordered[i - 1].ms[0] - ordered[i - 1].ms[1],
        ordered[i].ms[1] - ordered[i].ms[0]]
    });
  }
  const spanMs = ordered.at(-1).ms[0] - ordered[0].ms[0];
  const spanTicks = ordered.at(-1).local - ordered[0].local;
  return {
    domain: 'ticks', origin_local: ordered[0].local, origin_ms: ordered[0].ms,
    anchors: ordered, pairs,
    average_rate_ppm: spanMs > 0 ? ((spanTicks * tickUs / 1000) - spanMs) / spanMs * 1e6 : 0,
    span_ms: spanMs, monotonic: true
  };
}

/**
 * Pairwise checks for a *native sample frame* domain.  The measured rate of
 * a device is Δframes / Δms; it is the only rate that may be used to convert
 * that device's frame indexes in this generation.
 */
export function frameAnchorsToClock(anchors, {nominal = NOMINAL_RATE} = {}) {
  const ordered = normalizeAnchors(anchors);
  const pairs = [];
  for (let i = 1; i < ordered.length; i++) {
    const dtMs = ordered[i].ms[0] - ordered[i - 1].ms[0];
    const df = ordered[i].local - ordered[i - 1].local;
    if (dtMs <= 0 || df <= 0) throw Error('anchor order contradicts common or device time');
    pairs.push({
      from: i - 1, to: i, common_ms: dtMs, frames: df,
      rate_hz: df / (dtMs / 1000),
      ppm: (df / (dtMs / 1000) - nominal) / nominal * 1e6,
      rate_hz_range: [df / ((ordered[i].ms[1] - ordered[i - 1].ms[0]) / 1000),
        df / ((ordered[i].ms[0] - ordered[i - 1].ms[1]) / 1000)]
    });
  }
  const first = ordered[0], last = ordered.at(-1);
  const spanMs = last.ms[0] - first.ms[0];
  const spanFrames = last.local - first.local;
  const rate = spanFrames / (spanMs / 1000);
  const nearest = ALLOWED_RATES.reduce((a, r) =>
    Math.abs(r - rate) < Math.abs(a - rate) ? r : a, ALLOWED_RATES[0]);
  return {
    domain: 'frames',
    origin_frame: first.local, origin_ms: first.ms,
    anchors: ordered, pairs,
    measured_rate_hz: rate,
    ppm: (rate - nominal) / nominal * 1e6,
    nearest_allowed_rate: nearest,
    nearest_allowed_ppm: (nearest - nominal) / nominal * 1e6,
    span_ms: spanMs, span_frames: spanFrames,
    monotonic: true
  };
}

/** Native frame -> common-ms range, using a real anchor in this generation. */
export function nativeFrameToMs(frame, anchor, {rate} = {}) {
  if (rate === undefined) throw Error('frame conversion needs a measured rate');
  const delta = (frame - (anchor.frame_origin ?? 0)) / rate * 1000;
  return [anchor.ms[0] + delta, anchor.ms[1] + delta];
}

/** Common-ms -> native frames, widening, never narrowing the evidence. */
export function msToNativeFrames(msRange, anchor, {rate} = {}) {
  if (rate === undefined) throw Error('frame conversion needs a measured rate');
  const origin = anchor.frame_origin ?? 0;
  return [Math.floor((msRange[0] - anchor.ms[1]) * rate / 1000 + origin),
    Math.ceil((msRange[1] - anchor.ms[0]) * rate / 1000 + origin)];
}

/** Compare the same interval mapped through two devices' own clocks. */
export function framesAlign({a, b, anchorA, anchorB, rateA, rateB, toleranceMs}) {
  const aMs = nativeFrameToMs(a[0], anchorA, {rate: rateA});
  const bMs = nativeFrameToMs(b[0], anchorB, {rate: rateB});
  const drift = [aMs[0] - bMs[0], aMs[1] - bMs[1]];
  return {
    a_start_ms: aMs, b_start_ms: bMs, drift_ms: drift,
    aligned: Math.abs(drift[0]) <= toleranceMs && Math.abs(drift[1]) <= toleranceMs,
    tolerance_ms: toleranceMs
  };
}

/**
 * Refuse to carry a measurement across a clock change.  Every edge must
 * name the hardware rate actually adopted in this generation, and the
 * device's native frame count must agree with the elapsed common time at
 * that rate (within crystal tolerance).
 */
export function requireCurrentGeneration({edges, epoch, rate, expectedRate,
  tolerancePpm = 2500}) {
  if (!edges.length) throw Error('no latch edges in the current generation');
  if (edges.some(e => e.epoch !== epoch)) throw Error('edge from another epoch: clock changed');
  if (edges.some(e => e.rate !== undefined && e.rate !== rate))
    throw Error('edges mix rates inside one generation');
  const tol = tolerancePpm / 1e6;
  const checks = edges.map(e => {
    const implied = e.elapsed_us * rate / 1e6;
    return {
      ...e, implied_frames: implied, ahead_frames: e.frame - implied,
      within_crystal: e.frame <= implied * (1 + tol) && e.frame >= implied * (1 - tol)
    };
  });
  if (checks.some(c => !c.within_crystal))
    throw Error('elapsed time claims frames the device did not sample at the adopted rate');
  return checks;
}

/**
 * Dual-source alignment.  Produced only when both devices were latched to
 * the same wordclock run.  Each source is converted with its *own measured*
 * rate; a common drift of more than `toleranceFrames` at the last edge is
 * reported as a real clock error, not corrected away.
 */
export function alignDual({room, epoch, jig, edges, origins, toleranceFrames = 2}) {
  if (!edges.length) throw Error('one source has no current-generation edge');
  requireCurrentGeneration({edges, epoch, rate: jig.rate, expectedRate: jig.rate});
  if (jig.witness !== 'cable-latched' || jig.ready_at === null)
    throw Error('jig did not latch this run');
  for (const dev of ['mic', 'line'])
    if (!edges.some(e => e.device === dev))
      throw Error(`${dev} has no current-generation edge`);

  const byDevice = new Map();
  for (const dev of ['mic', 'line', 'out']) {
    const es = edges.filter(e => e.device === dev);
    if (!es.length) continue;
    const clock = frameAnchorsToClock(es.map(e => ({local: e.frame, common_ms: e.ms})));
    byDevice.set(dev, {clock, last: es.sort((a, b) => a.ms[0] - b.ms[0]).at(-1)});
  }
  const mic = byDevice.get('mic'), line = byDevice.get('line');
  const origin = {mic: origins.mic.first, line: origins.line.first};

  // The span is what both devices provably sampled since their origins.
  const span = {
    first: Math.max(origins.mic.first, origins.line.first),
    last: Math.min(origins.mic.last, origins.line.last)
  };
  if (!(span.last > span.first)) throw Error('no overlapping proven extent');

  // Rate error at the last common edge: the same physical instant, seen on
  // each device's own clock, gives how far their clocks have drifted.
  const micRate = mic.clock.measured_rate_hz, lineRate = line.clock.measured_rate_hz;
  const lastMicFrame = mic.last.frame, lastLineFrame = line.last.frame;
  const elapsedMs = mic.last.ms[0] - mic.clock.origin_ms[0];
  const expectedMic = origin.mic + elapsedMs / 1000 * micRate;
  const expectedLine = origin.line + elapsedMs / 1000 * lineRate;
  const driftAtEdge = {
    mic_frames: lastMicFrame - expectedMic,
    line_frames: lastLineFrame - expectedLine,
    between_devices_frames: (lastMicFrame - origin.mic) - (lastLineFrame - origin.line),
    // The same frame address is a slightly different instant because the
    // two clocks run at different rates.  This is reported, not erased.
    equivalent_ms: (lastMicFrame / micRate - lastLineFrame / lineRate) * 1000,
    within_tolerance: Math.abs((lastMicFrame - origin.mic) / micRate -
      (lastLineFrame - origin.line) / lineRate) * 1000 <= toleranceFrames / NOMINAL_RATE * 1000
  };

  // Map the same frame addresses through each device's own clock.
  // Map *both* ends of the shared span through each device's own clock.  The
  // provable common interval is their intersection.
  const mapEnds = (clockObj, devOrigin) => {
    const firstMs = nativeFrameToMs(span.first,
      {ms: clockObj.origin_ms, frame_origin: devOrigin}, {rate: clockObj.measured_rate_hz});
    const lastMs = nativeFrameToMs(span.last,
      {ms: clockObj.origin_ms, frame_origin: devOrigin}, {rate: clockObj.measured_rate_hz});
    return [firstMs[0], lastMs[0]];
  };
  const micMs = mapEnds(mic.clock, origin.mic);
  const lineMs = mapEnds(line.clock, origin.line);
  const common = [Math.max(micMs[0], lineMs[0]), Math.min(micMs[1], lineMs[1])];
  const outDevice = byDevice.get('out');

  return {
    room, epoch, route: 'wordclock',
    rates: {
      mic: {measured_hz: micRate, ppm: mic.clock.ppm,
        nearest_allowed: mic.clock.nearest_allowed_rate, basis: 'this-generation latch edges'},
      line: {measured_hz: lineRate, ppm: line.clock.ppm,
        nearest_allowed: line.clock.nearest_allowed_rate, basis: 'this-generation latch edges'},
      out: outDevice ? {measured_hz: outDevice.clock.measured_rate_hz,
        ppm: outDevice.clock.ppm} : null
    },
    anchors: {
      mic: {frame: lastMicFrame, ms: mic.last.ms, trigger: mic.last.trigger},
      line: {frame: lastLineFrame, ms: line.last.ms, trigger: line.last.trigger},
      out: outDevice ? {frame: outDevice.last.frame, ms: outDevice.last.ms} : null
    },
    rates_are_current_generation: true,
    drift_at_last_edge: driftAtEdge,
    span_frames: span,
    mapped_ms: {mic: micMs, line: lineMs},
    common_ms: common,
    dual_proven: common[0] < common[1],
    tolerance_frames: toleranceFrames,
    basis: 'both devices latched in this boot+epoch; per-device measured rates'
  };
}

/** A local-only monitor: one device, its own clock, no cross-device claim. */
export function localOnly({room, unit, frames, clock = null}) {
  return {
    room, unit, route: 'local', dual_proven: false,
    clock: clock ? {measured_hz: clock.measured_rate_hz, ppm: clock.ppm} : null,
    frames,
    basis: 'single device on its own clock; no cross-clock edge claimed'
  };
}

/**
 * One physical cable, one loan.  Both rooms can be locally monitored; at
 * most one room can finish a full dual validation, because a second mount
 * cannot complete its warm-up before the jig is returned.
 */
export function planJig({plan, actual = null}) {
  const jig = plan.wordclock_fixture;
  const [open, close] = jig.available_ms;
  const warm = jig.warmup_and_measure_ms;
  const clipMs = 40;              // nominal, only used for a room never measured

  // A standalone schedule for a room mounted at `mountAt`.  If the room was
  // actually measured, its real clock-ready and clip-end facts are used;
  // otherwise only the nominal warm-up and one short clip are assumed.
  function sequence(room, mountAt) {
    const measured = actual?.room === room;
    const readyAt = measured ? actual.ready_at_ms : mountAt + warm[room];
    const releaseAt = measured ? actual.release_at_ms : readyAt + clipMs;
    const handbackAt = releaseAt + jig.transfer_ms;
    const feasible = handbackAt <= close;
    return {
      room, mount_at_ms: mountAt, clock_ready_at_ms: readyAt,
      release_at_ms: releaseAt, handback_at_ms: handbackAt,
      measured_facts: measured,
      feasible,
      reason: feasible ? null :
        `mount ${mountAt}ms + warm-up ${readyAt - mountAt}ms + ` +
        `clip until ${releaseAt}ms + transfer ${jig.transfer_ms}ms = ${handbackAt}ms > ${close}ms`
    };
  }

  const chosenRoom = actual?.room ?? Object.keys(warm)[0];
  const otherRoom = Object.keys(warm).find(r => r !== chosenRoom);
  const first = sequence(chosenRoom, open);           // the only run that can start at open
  const second = sequence(otherRoom, first.handback_at_ms);

  return {
    jig_opens_ms: open, jig_returns_ms: close,
    physical_single_cable: jig.physical_single_cable,
    candidate_room: chosenRoom,
    schedule: first.feasible ? [first] : [],
    rejected: first.feasible ? [] : [first],
    chosen_room: first.feasible ? chosenRoom : null,
    full_dual_rooms: first.feasible ? [chosenRoom] : [],
    second_room_attempt: second,
    second_room_can_finish: second.feasible,
    local_monitor_rooms: Object.keys(plan.minimum_local_monitors),
    local_monitor_runs_unaffected: true,
    local_only_rooms: [chosenRoom, otherRoom].filter(r => !first.feasible || r === otherRoom),
    other_room: {
      room: otherRoom,
      proof_kind: 'local-only single-source',
      not_dual_track: true,
      earliest_possible_mount_ms: second.mount_at_ms,
      would_be_ready_at_ms: second.clock_ready_at_ms,
      blocked_by: second.feasible ? null :
        `the single cable cannot mount ${otherRoom} until ${second.mount_at_ms}ms; ` +
        `its ${warm[otherRoom]}ms warm-up alone ends after the ${close}ms return`
    },
    rule: 'a single cable validates one room in this loan; the other keeps its local monitor and is never relabelled dual'
  };
}

/**
 * Which room can hand out a dual-track take next?  Decided only from actual
 * mount/ready/clip/receipt facts — never from a feasible schedule.
 */
export function nextFullTakeRoom({rooms}) {
  const out = [];
  for (const r of rooms) {
    const blockers = [];
    if (!r.jig || r.jig.witness !== 'cable-latched') blockers.push('no latched jig');
    else if (r.jig.ready_at === null || r.jig.ready_at === undefined)
      blockers.push('jig never reached lock-stable');
    if (!r.epoch) blockers.push('no current capture epoch');
    if (!r.dual?.dual_proven) blockers.push('extents do not overlap after latch');
    if (!r.dual?.rates_are_current_generation) blockers.push('rates not measured this generation');
    if (!r.local_clip?.frames) blockers.push('no local ADC clip actually read');
    if (r.receiver?.receipt !== 'local') blockers.push('teaching end has not received locally');
    if (r.actual_receipt_at > r.deadline_ms) blockers.push('receipt missed the lesson deadline');
    if (r.actual_receipt_at < (r.clock_ready_at_ms ?? Infinity))
      blockers.push('receipt predates clock lock');
    if (r.local_monitor?.dual_proven !== false)
      blockers.push('local monitor presented as dual');
    if (!r.replayed_now) blockers.push('take not replayed from real device samples this run');
    out.push({
      room: r.room, eligible: blockers.length === 0, blockers,
      receipt_at: r.actual_receipt_at, clock_ready_at: r.clock_ready_at_ms ?? null,
      evidence: {
        mount_ms: r.jig?.at ?? null, ready_ms: r.jig?.ready_at ?? null,
        clip: r.local_clip, dual: r.dual ? {
          span: r.dual.span_frames, common_ms: r.dual.common_ms,
          rates: r.dual.rates, drift: r.dual.drift_at_last_edge
        } : null,
        receipt: r.receiver
      }
    });
  }
  return {rooms: out, next_dual_take_room: out.find(r => r.eligible)?.room ?? null};
}

/**
 * Concrete next-time decision.  `rooms` carry the facts each room actually
 * produced: its jig witness, its own capture epoch and ADC clip, its teaching
 * end's receipt, and whether the take was replayed from real samples in that
 * run.  A dual take is only handed out from a room whose two source clocks
 * were both joined by a real latch run and whose receipt happened after lock.
 */
export function pickNextDualTake({rooms, nowMs}) {
  const results = rooms.map(r => {
    const blockers = [];
    const jig = r.jig ?? {};
    if (jig.witness !== 'cable-latched') blockers.push('no real cable latch');
    if (jig.ready_at === null || jig.ready_at === undefined)
      blockers.push('jig never reached lock-stable');
    if (!r.epoch) blockers.push('no capture epoch');
    if (!r.dual?.dual_proven) blockers.push('no overlapping dual extent');
    if (!r.dual?.rates_are_current_generation)
      blockers.push('clock rates not measured in this generation');
    if (r.dual?.drift_at_last_edge && !r.dual.drift_at_last_edge.within_tolerance)
      blockers.push('source clocks disagree beyond tolerance at the last edge');
    if (!r.local_clip?.frames) blockers.push('no ADC packets actually read from the ring');
    if (r.local_clip && r.local_clip.from_device === false)
      blockers.push('clip is not from the device ring');
    if (!r.receipt?.at_ms) blockers.push('teaching end has no receipt');
    else if (r.receipt.at_ms < jig.ready_at) blockers.push('receipt predates clock lock');
    if (r.receipt?.kind === 'local' && !r.dual?.dual_proven)
      blockers.push('local monitor cannot stand in for a dual take');
    if (r.require_replay && !r.replayed_now)
      blockers.push('take not replayed from real samples this run');
    if (r.deadline_ms !== undefined && r.receipt?.at_ms > r.deadline_ms)
      blockers.push('receipt missed the lesson deadline');
    if (r.other_room_monitor_at_ms !== undefined &&
        r.other_room_monitor_at_ms > nowMs)
      blockers.push('other room monitor not yet received');
    return {
      room: r.room, eligible: blockers.length === 0, blockers,
      actual: {
        mount_ms: jig.at ?? null, ready_ms: jig.ready_at ?? null,
        epoch: r.epoch ?? null, clip_frames: r.local_clip?.frames ?? 0,
        receipt_ms: r.receipt?.at_ms ?? null,
        dual_common_ms: r.dual?.common_ms ?? null,
        rates: r.dual?.rates ?? null
      }
    };
  });
  const winner = results.find(x => x.eligible);
  return {now_ms: nowMs, rooms: results, next_dual_take_room: winner?.room ?? null,
    rule: 'eligibility comes from real mount/adc/receipt/replay facts, not a schedule'};
}

/**
 * Read the hardware conditions the device *actually adopted*, and never let
 * a calibration from an older boot/epoch/route/rate stand in for this round.
 * `status` is the codec's real status reply (device `rate` and `route`).
 */
export function adoptedConditions(status) {
  if (!status || status.error) throw Error('device status unavailable');
  return {
    unit: status.unit,
    boot: status.boot,
    epoch: status.epoch,
    route: status.route,
    rate: status.rate,
    running: status.running,
    sample: status.sample
  };
}

export function checkCalibration({calibration, status}) {
  const now = adoptedConditions(status);
  const mismatch = [];
  if (calibration.boot !== now.boot) mismatch.push(`boot ${calibration.boot}->${now.boot}`);
  if (calibration.epoch !== now.epoch) mismatch.push(`epoch ${calibration.epoch}->${now.epoch}`);
  if (calibration.route !== now.route) mismatch.push(`route ${calibration.route}->${now.route}`);
  if (calibration.rate !== now.rate) mismatch.push(`rate ${calibration.rate}->${now.rate}`);
  return {
    conditions: now,
    calibration_used: mismatch.length === 0,
    mismatch,
    action: mismatch.length === 0 ? 'calibration is current'
      : 'discard calibration and measure the newly adopted conditions'
  };
}

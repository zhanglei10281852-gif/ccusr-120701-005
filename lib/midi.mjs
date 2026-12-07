// Serial MIDI take decoding.
//
// The pad sends raw bytes: running-status channel messages, system-realtime
// bytes spliced *inside* a musical message, and 16-bit local tick counters
// that wrap.  Nothing here reorders by packet.  A retriggered boot is a new
// generation: an old note tail may still be heard, but it is never a live
// note in the new take and never backfilled from a state snapshot.

import {TICK_MODULUS, unwrapSequence} from './clock.mjs';

const NOTE_ON = 0x90, NOTE_OFF = 0x80, CONTROL = 0xb0, CLOCK = 0xf8;

export function bytesFromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 || !/^[0-9a-f]*$/i.test(hex))
    throw Error('not raw serial bytes');
  return Buffer.from(hex, 'hex');
}

/**
 * Parse an ordered list of {boot, seq, tick, hex}.  Each boot is its own
 * running-status generation.  seq orders retransmissions (unwrapped, so a
 * 255->0 wrap is not "old"); tick is the timing evidence and is unwrapped
 * within the generation.  A retransmitted (boot,seq) is not a second event.
 */
export function parseSerial(records, {tickUs = 1000, clockPulseDivisor = 24} = {}) {
  const byBoot = new Map();
  for (const r of records) {
    if (!byBoot.has(r.boot)) byBoot.set(r.boot, []);
    byBoot.get(r.boot).push(r);
  }
  const generations = [];
  const warnings = [];
  for (const [boot, rows] of byBoot) {
    // seq is a 16-bit-style wrap counter here, not an absolute index.
    const seqs = unwwrapMod256(rows.map(r => r.seq));
    const seenSeq = new Map();
    const ordered = [];
    for (let i = 0; i < rows.length; i++) {
      const key = seqs[i] % 256;
      if (seenSeq.has(key)) {
        const prior = seenSeq.get(key);
        if (prior.hex !== rows[i].hex || prior.tick !== rows[i].tick) {
          warnings.push({kind: 'seq-collision', boot, seq: key,
            first: {tick: prior.tick, hex: prior.hex},
            later: {tick: rows[i].tick, hex: rows[i].hex},
            message: 'same wire sequence number with different content: kept both in arrival order'});
        } else {
          warnings.push({kind: 'retransmit', boot, seq: key});
          continue;
        }
      }
      seenSeq.set(key, rows[i]);
      ordered.push({row: rows[i], order: seqs[i], arrival: i});
    }
    ordered.sort((a, b) => a.order - b.order || a.arrival - b.arrival);
    const ticks = unwrapSequence(ordered.map(o => o.row.tick), {modulus: TICK_MODULUS});
    for (let i = 1; i < ticks.length; i++) {
      if (ticks[i] < ticks[i - 1]) {
        warnings.push({kind: 'tick-order', boot, at: ordered[i].row,
          message: 'tick went backwards beyond half a wrap: kept evidence, flagged order'});
      }
    }
    let status = 0;
    let data = [];
    const messages = [];
    const clocks = [];
    for (let i = 0; i < ordered.length; i++) {
      const bytes = bytesFromHex(ordered[i].row.hex);
      for (const byte of bytes) {
        if (byte === CLOCK) {
          clocks.push({boot, local: ticks[i], raw: ordered[i].row.tick});
          continue;
        }
        if (byte >= 0xf8) continue;                 // other realtime: no musical effect
        if (byte >= 0xf0) {                         // system common cancels running status
          status = 0; data = [];
          warnings.push({kind: 'system-common', byte, boot, local: ticks[i]});
          continue;
        }
        if (byte & 0x80) {
          status = byte; data = [];
          continue;
        }
        if (!status) {
          warnings.push({kind: 'data-without-status', byte, boot, local: ticks[i]});
          continue;
        }
        data.push(byte);
        const kind = status & 0xf0;
        const need = kind === NOTE_ON || kind === NOTE_OFF || kind === CONTROL ? 2 : 1;
        if (data.length === need) {
          const name = kind === 0x90 ? 'NOTE_ON' : kind === 0x80 ? 'NOTE_OFF'
            : kind === 0xb0 ? 'CONTROL' : kind === 0xa0 ? 'AFTERTOUCH'
            : kind === 0xe0 ? 'PITCH_BEND' : 'CHANNEL';
          messages.push({
            boot, local: ticks[i], raw_tick: ordered[i].row.tick, status, kind: name,
            status_byte: status,
            channel: status & 0x0f, data: [...data],
            ...(name === 'NOTE_ON' || name === 'NOTE_OFF'
              ? {note: data[0], velocity: data[1]} : {}),
            ...(name === 'CONTROL' ? {controller: data[0], value: data[1]} : {})
          });
          data = [];
        }
      }
    }
    generations.push({
      boot, messages, clocks,
      tick_span: {first: ticks[0] ?? null, last: ticks.at(-1) ?? null},
      clock_interval_ticks: clockInterval(clocks),
      metronome: clocks.length
        ? {pulses: clocks.length, implied_pulse_ticks: clockInterval(clocks),
            pulse_divisor: clockPulseDivisor}
        : null
    });
  }
  generations.sort((a, b) => a.boot - b.boot);
  return {generations, warnings, tickUs, clockPulseDivisor};
}

function unwwrapMod256(values) {
  const out = [];
  let last = null;
  for (const v of values) {
    if (last === null) { last = v; out.push(v); continue; }
    let candidate = Math.floor(last / 256) * 256 + v;
    if (candidate - last > 128) candidate -= 256;
    else if (last - candidate > 128) candidate += 256;
    last = candidate;
    out.push(candidate);
  }
  return out;
}

function clockInterval(clocks) {
  if (clocks.length < 2) return null;
  const diffs = [];
  for (let i = 1; i < clocks.length; i++) diffs.push(clocks[i].local - clocks[i - 1].local);
  const sorted = [...diffs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Build note episodes with the release conditions the run actually had:
 *  - sustain (CC64) holds a release until the pedal is really lifted;
 *  - a note whose note-on was never received is unknown (not sounded);
 *  - a boot boundary ends old tails: they belong to the previous take.
 */
export function noteEpisodes(generation, {instrument = null, sustainStart = false} = {}) {
  const open = new Map();
  const episodes = [];
  const unknowns = [];
  let sustain = sustainStart;
  let sustainSince = null;
  const held = [];
  for (const m of generation.messages) {
    if (m.kind === 'CONTROL' && m.controller === 64) {
      const nowHeld = m.value >= 64;
      if (nowHeld === sustain) continue;
      sustain = nowHeld;
      if (!sustain) {
        sustainSince = null;
        for (const ep of held.splice(0)) {
          ep.released_at = m.local;
          ep.release_condition = 'sustain-lift';
          episodes.push(ep);
        }
      } else sustainSince = m.local;
      continue;
    }
    if (m.kind === 'NOTE_ON' && m.velocity === 0) m.kind = 'NOTE_OFF';
    if (m.kind === 'NOTE_ON') {
      if (open.has(m.note)) {
        warningsClose(open.get(m.note), m.local, episodes);
      }
      const ep = {
        note: m.note, started_at: m.local,
        started_boot: generation.boot,
        instrument,
        velocity: m.velocity,
        released_at: null, released_boot: null,
        release_condition: null
      };
      open.set(m.note, ep);
    } else if (m.kind === 'NOTE_OFF') {
      const ep = open.get(m.note);
      if (!ep) {
        unknowns.push({kind: 'unmatched-release', boot: generation.boot,
          local: m.local, note: m.note,
          message: 'release without a note-on in this run: no sound attributed'});
        continue;
      }
      open.delete(m.note);
      if (sustain) { ep.pending_release = m.local; held.push(ep); }
      else { ep.released_at = m.local; ep.release_condition = 'key-up'; episodes.push(ep); }
    }
  }
  // Keys still down when the run ends: boundary is the end of proven time.
  for (const [note, ep] of open) {
    ep.released_at = null;
    ep.release_condition = 'run-boundary-open';
    episodes.push(ep);
  }
  // Still held by sustain at the end: not released, history kept.
  for (const ep of held) {
    ep.released_at = null;
    ep.release_condition = 'sustain-held-at-boundary';
    episodes.push(ep);
  }
  episodes.sort((a, b) => a.started_at - b.started_at);
  return {episodes, unknowns, sustain_still_held: sustain};
}

function warningsClose(ep, now, episodes) {
  ep.released_at = now;
  ep.release_condition = 'retrigger';
  episodes.push(ep);
}

/**
 * Explain which keys/beats went through which judgement for the teacher's
 * MIDI and for the audio the room actually heard.  Nothing is sounded here.
 */
export function interpretTake({generations, audio, midi, rateHz}) {
  const notes = [];
  const unknowns = [];
  const boundaries = [];
  for (const gen of generations) {
    const {episodes, unknowns: unk, sustain_still_held} =
      noteEpisodes(gen, {instrument: audio?.instrument});
    for (const ep of episodes) {
      const startMs = ep.started_at * (midi?.tick_us ?? 1000) / 1000;
      const endMs = ep.released_at === null ? null : ep.released_at * (midi?.tick_us ?? 1000) / 1000;
      const pass = {note: ep.note, velocity: ep.velocity, boot: gen.boot,
        started_local: ep.started_at, started_ms: startMs,
        released_local: ep.released_at, released_ms: endMs,
        release_condition: ep.release_condition,
        confirmed: ep.release_condition !== null && ep.note !== undefined};
      if (rateHz) {
        pass.started_frame = Math.floor(startMs * rateHz / 1000);
        pass.released_frame = endMs === null ? null : Math.floor(endMs * rateHz / 1000);
      }
      notes.push(pass);
    }
    unknowns.push(...unk);
    boundaries.push({
      boot: gen.boot,
      first_tick: gen.tick_span.first, last_tick: gen.tick_span.last,
      metronome_ticks: gen.metronome?.implied_pulse_ticks ?? null,
      entry: gen.tick_span.first !== null && gen.boot !== generations[0]?.boot
        ? 'mid-run entry: earlier bars are not backfilled' : 'origin',
      sustain_at_end: sustain_still_held
    });
  }
  return {notes, unknowns, boundaries, silent_unknown_note_ons: unknowns.length};
}

/** A live initiator: new tempo, loop scope, fresh keyboard input. */
export function initiateRound({previous, rateHz, loop, keyboard}) {
  const words = [];
  if (loop) {
    words.push(`loop ${loop[0]}..${loop[1]} frames: only bounds the new round, ` +
      'does not move earlier takes');
  }
  if (rateHz && previous?.rateHz && rateHz !== previous.rateHz)
    words.push(`rate ${rateHz}Hz replaces ${previous.rateHz}Hz: frames are new, not rescaled`);
  if (keyboard && !keyboard.some(m => m.kind === 'NOTE_ON'))
    words.push('keyboard delivered no note-on yet: no note is claimed sounded');
  return {
    take: previous?.take ? `${previous.take}-next` : 'next',
    rateHz: rateHz ?? previous?.rateHz ?? 48000,
    loop: loop ?? null, announced: words
  };
}

/** Cross-check the pad's raw ticks against the audio take's anchored grid. */
export function crossCheckMidi(audio, midi) {
  if (!midi?.anchors?.length) throw Error('no pad anchors against the audio timebase');
  const midiClock = midiClockFromAnchors(midi);
  // Audio anchors are [frame, ms, ms] rows; frames are a *rate*, not ticks,
  // so they are converted as a sample clock rather than through tick_us.
  const audioClock = audio?.sync?.length ? frameSync(audio) : null;
  return {
    audio_domain: 'frames', midi_domain: 'ticks',
    midi_clock: midiClock,
    audio_clock: audioClock,
    audio_anchor_take: audio?.take, midi_boot: midi?.boot,
    originals_kept_separately: true,
    domains_not_mixed: true,
    note: 'MIDI ticks convert through the pad anchors; audio frames through its own anchors. Neither is rewritten into the other.'
  };
}

/** Anchors are [local, common_ms, common_ms] rows or {local, common_ms}. */
export function midiClockFromAnchors(domain, {tickUs = 1000} = {}) {
  const rows = domain.anchors.map(a => Array.isArray(a)
    ? {local: a[0], ms: a[1]} : {local: a.local, ms: Array.isArray(a.common_ms) ? a.common_ms[0] : a.common_ms});
  if (domain.tick_modulus) {
    // Unwrap a wrapped local tick counter in common-time order.
    let last = rows[0].local;
    rows[0].local_unwrapped = last;
    for (let i = 1; i < rows.length; i++) {
      const base = Math.floor(last / domain.tick_modulus) * domain.tick_modulus;
      let c = base + rows[i].local;
      if (c < last) c += domain.tick_modulus;
      rows[i].local_unwrapped = c; last = c;
    }
  } else {
    for (const r of rows) r.local_unwrapped = r.local;
  }
  const pairs = [];
  for (let i = 1; i < rows.length; i++) {
    const dt = rows[i].ms - rows[i - 1].ms;
    const dl = rows[i].local_unwrapped - rows[i - 1].local_unwrapped;
    pairs.push({ticks: dl, ms: dt,
      ppm: tickUs ? ((dl * tickUs / 1000 - dt) / dt) * 1e6 : null});
  }
  return {tick_hz: domain.tick_hz ?? null, tick_us: tickUs, pairs,
    originals_kept: true, wrapped_local: !!domain.tick_modulus};
}

function frameSync(take) {
  const rows = take.sync.map(([frame, lo, hi]) => ({frame, ms: [lo, hi]}));
  const pairs = [];
  for (let i = 1; i < rows.length; i++) {
    const dt = rows[i].ms[0] - rows[i - 1].ms[0];
    const df = rows[i].frame - rows[i - 1].frame;
    pairs.push({frames: df, ms: dt, rate_hz: df / (dt / 1000)});
  }
  return {rate_nominal: take.rate_nominal, pairs,
    originals_kept: true, domain: 'native-frame'};
}

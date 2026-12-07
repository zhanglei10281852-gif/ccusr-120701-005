// Deliverable artifacts.
//
// A dual-track demo and a local monitor are different proofs.  The demo is
// 48kHz PCM16 stereo RIFF with a sidecar of the *original* frame count and
// digest; a local monitor carries one device only and is never called dual.
// Originals from each device are never merged away: the demo records which
// frame interval of which original it took, plus the actual-play window and
// the teaching-end receipt ranges so all four can be cross-checked.
import {encodeWav, readWav, sidecar} from './wav.mjs';
import {framesAlign, nativeFrameToMs} from './clock.mjs';

function pcm16Of(track) {
  return Buffer.from(track.pcm16_base64, 'base64');
}

function sliceFrames(pcm, channels, first, last, originFrame = 0) {
  const start = (first - originFrame) * channels * 2;
  const end = (last - originFrame) * channels * 2;
  if (start < 0 || end > pcm.length) throw Error('requested frames are outside the proven take');
  return pcm.subarray(start, end);
}

/**
 * Mix one mono and one stereo take into the legacy 48k stereo format over
 * their common proven span.  This is a *derived* artifact; provenance lists
 * the originals and the exact slices.
 */
export function buildDualDemo({room, mic, line, dual, outAnchor, playedRangeMs,
  receipts, toleranceMs = 0.2}) {
  if (dual?.dual_proven !== true || dual.route !== 'wordclock')
    throw Error('dual demo requires a wordclock-proven overlap');
  const span = dual.span_frames;
  const micPcm = pcm16Of(mic), linePcm = pcm16Of(line);
  const micSlice = sliceFrames(micPcm, mic.channels, span.first, span.last, mic.first_frame);
  const lineSlice = sliceFrames(linePcm, line.channels, span.first, span.last, line.first_frame);
  const frames = micSlice.length / (mic.channels * 2);
  if (lineSlice.length / (line.channels * 2) !== frames)
    throw Error('source slices disagree in frame count');
  // The demo always renders stereo, so a mono source is duplicated below.
  
  // Keep the accompaniment's stereo image; fold the voice into both sides
  // at half gain so neither source is lost.
  const out = Buffer.alloc(frames * 4);
  for (let f = 0; f < frames; f++) {
    const m = micSlice.readInt16LE(f * mic.channels * 2);
    const l = lineSlice.readInt16LE(f * line.channels * 2);
    const r = line.channels === 2 ? lineSlice.readInt16LE(f * 4 + 2) : l;
    out.writeInt16LE(clamp((l >> 1) + (m >> 1)), f * 4);
    out.writeInt16LE(clamp((r >> 1) + (m >> 1)), f * 4 + 2);
  }
  const take = `${room}-duet-demo`;
  const wav = encodeWav(out, {rate: 48000, channels: 2});
  const card = sidecar(out, {take, frames});
  card.room = room;
  card.route = dual.route;
  card.originals = [
    {unit: mic.unit ?? 'mic', take: mic.take, boot: mic.boot, epoch: mic.epoch,
      first_frame: span.first, last_frame: span.last,
      pcm_sha256: mic.pcm_sha256, format: `${mic.channels}ch/${mic.bits}bit`},
    {unit: line.unit ?? 'line', take: line.take, boot: line.boot, epoch: line.epoch,
      first_frame: span.first, last_frame: span.last,
      pcm_sha256: line.pcm_sha256, format: `${line.channels}ch/${line.bits}bit`}
  ];
  card.common_ms = dual.common_ms;
  card.duration_ms = frames / 48;
  card.actual_play_ms = playedRangeMs ?? null;
  card.receipts = receipts ?? [];
  card.derived = true;
  card.note = 'derived stereo mix; each device original is retained separately';
  return {take, wav, card, frames, provenance: card.originals};
}

/** A local monitor uses one device, its own clock, and says so. */
export function buildLocalMonitor({room, take, track, anchor}) {
  const pcm = pcm16Of(track);
  const frames = pcm.length / (track.channels * 2);
  const stereo = Buffer.alloc(frames * 4);
  for (let f = 0; f < frames; f++) {
    const v = pcm.readInt16LE(f * track.channels * 2);
    stereo.writeInt16LE(v, f * 4);
    stereo.writeInt16LE(track.channels > 1 ? pcm.readInt16LE(f * 4 + 2) : v, f * 4 + 2);
  }
  const card = sidecar(stereo, {take, frames});
  card.room = room;
  card.route = 'local';
  card.dual_proven = false;
  card.original = {unit: track.unit, take: track.take, boot: track.boot, epoch: track.epoch,
    first_frame: track.first_frame, last_frame: track.last_frame,
    pcm_sha256: track.pcm_sha256};
  card.common_ms = anchor ? nativeFrameToMs(track.first_frame, anchor, {rate: 48000}) : null;
  return {take, wav: encodeWav(stereo, {rate: 48000, channels: 2}), card, frames};
}

function clamp(v) { return Math.max(-32768, Math.min(32767, v)); }

/**
 * Cross-check a deliverable against the facts recorded around it:
 *  - file duration vs frame count;
 *  - note entry times inside the file's span;
 *  - actual-play window inside the file's span;
 *  - receipts (each teaching end's own range) inside the file's span.
 */
export function verifyDeliverable({wav, card, notes = [], played = [], receipts = []}) {
  const audio = readWav(wav, card);
  const frames = audio.frames;
  const durationMs = frames / 48;
  const problems = [];
  if (!(card.frames === frames)) problems.push('frame count');
  if (Math.abs(durationMs - card.duration_ms) > 1e-9) problems.push('duration');
  const span = {first_frame: 0, last_frame: frames};
  const within = (a, b) => a >= b.first_frame && b <= b.last_frame;
  const noteChecks = notes.map(n => ({
    ...n,
    in_file: within(n.started_frame ?? -1, span),
    after_start: (n.started_frame ?? -1) >= 0
  }));
  if (noteChecks.some(n => !n.in_file || !n.after_start)) problems.push('note entry outside file');
  const playedChecks = played.map(p => ({...p, in_file: p.first >= span.first_frame && p.last <= span.last_frame}));
  if (playedChecks.some(p => !p.in_file)) problems.push('actual-play range outside file');
  const receiptChecks = receipts.map(r => ({
    ...r,
    in_file: r.first_frame >= span.first_frame && r.last_frame <= span.last_frame,
    overlaps_other: receipts.some(o => o !== r && o.first_frame < r.last_frame &&
      o.last_frame > r.first_frame)
  }));
  if (receiptChecks.some(r => !r.in_file)) problems.push('receipt range outside file');
  return {
    ok: problems.length === 0,
    problems,
    frames, duration_ms: durationMs,
    pcm_sha256: audio.pcm_sha256,
    card_pcm_sha256: card.pcm_sha256,
    digest_matches: audio.pcm_sha256 === card.pcm_sha256,
    notes: noteChecks, played: playedChecks, receipts: receiptChecks,
    quarantine_not_rewritten: (card.history ?? []).every(h => h.rewrote_downloaded === false &&
      h.rewrote_live_silence === false)
  };
}

/** Two teaching ends must be able to compare the same take independently. */
export function compareReceipts(receipts) {
  const groups = new Map();
  for (const r of receipts) {
    if (!groups.has(r.take)) groups.set(r.take, []);
    groups.get(r.take).push(r);
  }
  return [...groups].map(([take, rows]) => {
    const overlap = rows.length > 1
      ? [Math.max(...rows.map(r => r.first_frame)), Math.min(...rows.map(r => r.last_frame))]
      : null;
    return {take, ends: rows.map(r => r.room), ranges: rows.map(r => [r.first_frame, r.last_frame]),
      common_overlap: overlap && overlap[0] < overlap[1] ? overlap : null,
      both_ends_can_review: overlap ? overlap[0] < overlap[1] : false};
  });
}

/** Note entries and their frame positions, for the sidecar cross-check. */
export function noteEntriesFrom(notes, rate = 48000) {
  return notes.map(n => ({
    note: n.note,
    at_ms: n.started_ms ?? n.started_at * 0.001,
    started_frame: n.started_frame ?? Math.floor((n.started_ms ?? 0) * rate / 1000),
    confirmed: n.confirmed !== false
  }));
}

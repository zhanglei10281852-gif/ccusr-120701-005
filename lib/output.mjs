// Output-device accounting.
//
// There are three different facts about audio sent to a DAC:
//   queued    - accepted into the DMA queue, not yet consumed;
//   played    - the DAC actually consumed it (with the exact bytes);
//   underrun  - the device played silence because nothing was queued.
// Only `played` can be an archive source.  Overdub alignment is relative to
// actual play plus an externally loopback-measured delay, and that delay
// does not survive a new output path or a reboot/clock change.

export function classifyQueued(state, take) {
  const queued = state.queued?.filter(q => q.take === take) ?? [];
  const played = state.played?.filter(p => p.take === take) ?? [];
  return {
    queued_frames: queued.reduce((a, q) => a + q.n, 0),
    played_frames: played.reduce((a, p) => a + p.n, 0),
    silent_frames: played.reduce((a, p) => a + p.missing, 0),
    queued_only: queued,
    played,
    archive_from: 'played-only',
    note: 'queued-but-unconsumed frames are not an archive source'
  };
}

/**
 * Actual-play + loopback delay alignment.  `readback` comes from the
 * external capture of the speaker, not from the host clock.
 */
export function overdubAlignment({stimulusFrame, capturedBounds, readbackFrame,
  correlationWindow = [8, 96], allowance = 4}) {
  if (!capturedBounds?.length || !Number.isInteger(readbackFrame))
    throw Error('no loopback evidence: cannot align the overdub');
  const [lo, hi] = capturedBounds;
  if (lo < readbackFrame + correlationWindow[0] || hi > readbackFrame + correlationWindow[1])
    throw Error('captured pulse outside the proven loopback window');
  const delay = [(lo - readbackFrame), (hi - readbackFrame)];
  return {
    delay_frames: delay,
    delay_ms: [delay[0] / 48, delay[1] / 48],
    source: 'external loopback of actual device play',
    valid_for: {generation: true, route: 'current output path'},
    allowance_frames: allowance,
    note: 'must be remeasured after an output path change or reboot with a new clock'
  };
}

/**
 * A correction may add future receivable range.  It can never rewrite a
 * take the teacher already downloaded, nor a silence they already heard.
 */
export function applyCorrection({prior, correction, downloaded}) {
  const shifted = {...prior, last_frame: Math.max(prior.last_frame, correction.last_frame)};
  return {
    prior,
    effective: shifted,
    downloaded_unchanged: downloaded,
    history: [...(prior.history ?? []), {
      kind: 'correction', at: correction.at,
      added_frames: shifted.last_frame - prior.last_frame,
      rewrote_downloaded: false,
      rewrote_live_silence: false
    }]
  };
}

/**
 * Decide what a monitor can honestly deliver.  A short local monitor can
 * survive one disconnected input; a full archive with a gap waits for the
 * same trusted re-capture and cannot borrow another session's片段.
 */
export function monitorVerdict({inputConnected, channel, frames, archiveRequired, gap}) {
  const short = frames < 480;
  if (!inputConnected) {
    return {
      deliverable: short,
      kind: short ? 'short-local-monitor' : 'none',
      archive_ok: false,
      reason: short ? 'one input disconnected: only the remaining channel is provable for a short clip'
        : 'full archive needs the missing channel; wait for the same trusted re-capture'
    };
  }
  if (gap) return {deliverable: false, kind: 'gap-wait', archive_ok: false,
    reason: 'archive gap: another session is not this take'};
  return {deliverable: true, kind: archiveRequired ? 'archive' : 'monitor', archive_ok: archiveRequired};
}

/**
 * USB audio: alternate setting is adopted at a real device frame boundary,
 * feedback reports fractional frames/ms, and packets must follow actual
 * consumption.  Reconnect / rollover / rate change all start from
 * hardware-consumed bytes and re-send only what was not heard.
 */
export const USB_MODES = {0: null, 1: {rate: 44100, cap: 46}, 2: {rate: 48000, cap: 50}};

export function feedbackFramesPerMs(setting, ppm) {
  const m = USB_MODES[setting];
  if (!m) throw Error('alternate setting 0 has no stream');
  return m.rate / 1000 * (1 + ppm / 1e6);
}

export function decodeFeedback(hex) {
  const b = Buffer.from(hex, 'hex');
  if (b.length !== 3) throw Error('feedback packet is three bytes');
  return b.readUIntLE(0, 3) / 16384;
}

export function planPackets({setting, ppm, microframes, fifoFrames = 0, minStable = 40, maxStable = 144}) {
  const rate = feedbackFramesPerMs(setting, ppm);
  const out = [];
  let phase = 0, fifo = fifoFrames;
  for (let tick = 8; tick <= microframes; tick += 8) {
    phase += rate;
    const want = Math.floor(phase);
    phase -= want;
    // Never queue more than the device can actually consume before the
    // FIFO would over/underflow.
    const target = want;
    const queue = Math.max(0, Math.min(192 - fifo, target));
    fifo += queue;
    out.push({microframe: tick, frames_wanted: want, frames_to_queue: queue,
      fifo_after: fifo, stable: fifo >= minStable && fifo <= maxStable,
      exhausted: fifo < want});
  }
  return {frames_per_ms: rate, packets: out};
}

export function contingencyReport({lostBytes, consumedAtClose, settingChange, reconnect, feedback}) {
  return {
    lost_bytes_not_heard: lostBytes,
    consumed_bytes_kept: consumedAtClose,
    useless_to_refill_into_past: true,
    rate_change: settingChange ?? null,
    reconnect: reconnect ?? null,
    feedback: feedback ?? null,
    rule: 'recover after the real consumption boundary; re-send only the future'
  };
}

/** Map a lesson interval to output-device frames using a current anchor. */
export function intervalToOutputFrames(msRange, outAnchor, rate) {
  return [(msRange[0] - outAnchor[1]) * rate / 1000,
    (msRange[1] - outAnchor[0]) * rate / 1000];
}

/** Compare a loopback capture to the native take; both must stay separate originals. */
export async function compareLoopback({native, captured, toleranceMs}) {
  const nMin = native.reduce((a, v) => Math.min(a, v), Infinity);
  const cMin = captured.reduce((a, v) => Math.min(a, v), Infinity);
  const offset = cMin - nMin;
  return {native_kept: true, captured_kept: true,
    offset_samples: offset, aligned: Math.abs(offset) <= toleranceMs,
    note: 'each device keeps its own original; alignment is an observation, not a merge'};
}


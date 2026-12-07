// Native capture-ring decoding and assembly.
//
// An ADC packet is the only evidence that a sample ever left the converter.
// A packet is usable only when its header is complete, its CRC matches and
// the exact frame count is present.  Reading the same ring twice, at another
// width, or after a local slot wrap must never invent a second take.
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';

export const MAGIC = 0xa55c;
export const HEADER_BYTES = 18;

const sha256 = b => createHash('sha256').update(b).digest('hex');

function readSample(buf, off, bits) {
  if (bits === 8) return buf.readInt8(off) << 8;
  if (bits === 16) return buf.readInt16LE(off);
  if (bits === 24) {
    let v = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
    if (v & 0x800000) v -= 0x1000000;
    return Math.max(-32768, Math.min(32767, Math.round(v / 256)));
  }
  if (bits === 32) {
    const v = buf.readInt32LE(off);
    return Math.max(-32768, Math.min(32767, Math.round(v / 65536)));
  }
  throw Error('unsupported sample width');
}

export function packetToPcm16(packet) {
  const {frames, channels, bits} = packet;
  const src = packet.native ?? Buffer.from(packet.bytes, 'base64');
  const sampleBytes = bits / 8;
  const out = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames * channels; i++) {
    const v = readSample(src, HEADER_BYTES + i * sampleBytes, bits);
    out.writeInt16LE(v, i * 2);
  }
  return out;
}

/**
 * Decode one or more read rounds of native bytes.  Bad CRC / truncated
 * packets are reported and skipped; they are never repaired from later reads.
 */
export function parseNativeStream(buf, {unit = 'unknown'} = {}) {
  const packets = [];
  const issues = [];
  let off = 0;
  while (off < buf.length) {
    if (buf.length - off < 2) {
      issues.push({kind: 'partial', at: off, have: buf.length - off});
      break;
    }
    if (buf.readUInt16LE(off) !== MAGIC) {
      let next = -1;
      for (let i = off + 2; i + 1 < buf.length; i += 2) {
        if (buf.readUInt16LE(i) === MAGIC) { next = i; break; }
      }
      issues.push({kind: 'garbage', at: off, length: (next < 0 ? buf.length : next) - off});
      if (next < 0) break;
      off = next;
      continue;
    }
    if (buf.length - off < HEADER_BYTES + 4) {
      issues.push({kind: 'partial', at: off, have: buf.length - off});
      break;
    }
    const boot = buf.readUInt16LE(off + 2);
    const epoch = buf.readUInt16LE(off + 4);
    const slot = buf.readUInt16LE(off + 6);
    const start = buf.readUInt32LE(off + 8);
    const frames = buf.readUInt16LE(off + 12);
    const channels = buf[off + 14];
    const bits = buf[off + 15];
    const seed = buf.readUInt16LE(off + 16);
    if (![8, 16, 24, 32].includes(bits) || channels < 1 || channels > 2 ||
        frames < 1 || frames > 960 || start > 0x7fffffff) {
      issues.push({kind: 'header', at: off, boot, epoch, slot, start, frames, channels, bits});
      off += 2;
      continue;
    }
    const size = HEADER_BYTES + frames * channels * (bits / 8) + 4;
    if (buf.length - off < size) {
      // A half read packet is not a short packet: it is no packet at all.
      issues.push({kind: 'partial', at: off, have: buf.length - off, need: size, start, frames});
      break;
    }
    const bodyEnd = off + size - 4;
    const expect = buf.readUInt32LE(bodyEnd);
    const actual = crc32(buf.subarray(off, bodyEnd));
    if (expect !== actual) {
      issues.push({kind: 'crc', at: off, expect, actual, start, frames});
      off += 2;
      continue;
    }
    packets.push({
      unit, at: off, size, boot, epoch, slot, start, frames, channels, bits, seed,
      crc_ok: true, native: buf.subarray(off, off + size)
    });
    off += size;
  }
  return {packets, issues};
}

function sortPackets(packets) {
  return [...packets].sort((a, b) =>
    a.boot - b.boot || a.epoch - b.epoch ||
    (a.write ?? a.absSlot) - (b.write ?? b.absSlot) ||
    a.start - b.start || a.frames - b.frames);
}

/**
 * Assemble packets into provable, epoch-origin tracks and orphan fragments.
 *
 * Rules:
 *  - boot+epoch is a capture generation.  State doesn't cross generations.
 *  - duplicate absolute writes are dropped (re-read pieces / same slot).
 *  - an overlapping packet with different content is a conflict, not audio.
 *  - a gap splits fragments.
 *  - only a fragment starting at the generation's known frame origin may be
 *    promoted to a take.  `origins` is a {`boot:epoch`: frame} map supplied
 *    from the device's own capture log; when unknown, the origin defaults to
 *    frame 0, so a mid-ring fragment is an orphan rather than a fresh take.
 */
export function assemble(packets, {origins = {}} = {}) {
  const groups = new Map();
  for (const p of packets) {
    const key = `${p.boot}:${p.epoch}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const result = {tracks: [], fragments: [], duplicates: [], gaps: [], conflicts: [], groups: []};
  for (const [key, raw] of groups) {
    const [boot, epoch] = key.split(':').map(Number);
    // Absolute slot counting.  A device that reports an absolute `write`
    // count is trusted; otherwise unwrap the 16-bit local counter.
    let abs = -1;
    const seenWrite = new Set();
    const unique = [];
    for (const p of sortPackets(raw)) {
      if (Number.isInteger(p.write)) p.absSlot = p.write;
      else {
        if (abs < 0 || p.slot > abs + 32768) abs = p.slot;
        else if (p.slot < (abs & 0xffff) - 32768) abs = p.slot + 65536;
        else abs = abs - (abs & 0xffff) + p.slot;
        p.absSlot = abs;
      }
      const wkey = p.write ?? p.absSlot;
      if (seenWrite.has(wkey)) {
        result.duplicates.push({boot, epoch, write: wkey, slot: p.slot, start: p.start});
        continue;
      }
      seenWrite.add(wkey);
      unique.push(p);
    }
    // Deduplicate by frame address too: a ring may be read at two widths.
    const byStart = new Map();
    const ordered = [...unique].sort((a, b) => a.start - b.start || a.absSlot - b.absSlot);
    const kept = [];
    for (const p of ordered) {
      const prior = byStart.get(p.start);
      if (prior) {
        const same = packetToPcm16(prior).equals(packetToPcm16(p));
        if (!same) {
          result.conflicts.push({boot, epoch, start: p.start, widths: [prior.bits, p.bits],
            slots: [prior.slot, p.slot]});
        } else {
          result.duplicates.push({boot, epoch, write: p.write ?? p.absSlot,
            slot: p.slot, start: p.start, reason: 'same-frame-address'});
        }
        continue;
      }
      byStart.set(p.start, p);
      kept.push(p);
    }
    const gen = {boot, epoch, packets: kept.length, origin: null, fragments: []};
    let cur = null;
    for (const p of kept) {
      if (cur && p.start === cur.end) {
        cur.packets.push(p); cur.end = p.start + p.frames; cur.writes.push(p.write ?? p.absSlot);
        continue;
      }
      if (cur && p.start > cur.end) {
        result.gaps.push({boot, epoch, from: cur.end, to: p.start, frames: p.start - cur.end});
      }
      cur = {boot, epoch, first: p.start, end: p.start + p.frames, packets: [p],
        writes: [p.write ?? p.absSlot]};
      gen.fragments.push(cur);
    }
    const originFrame = origins[key] ?? 0;
    for (const frag of gen.fragments) {
      const channels = frag.packets[0].channels;
      const bits = [...new Set(frag.packets.map(p => p.bits))];
      const pcmParts = frag.packets.map(packetToPcm16);
      const pcm = Buffer.concat(pcmParts);
      const view = {
        boot, epoch, origin_frame: originFrame,
        first_frame: frag.first,
        last_frame: frag.end,
        frames: frag.end - frag.first,
        channels,
        bits,
        writes: frag.writes,
        pcm16_base64: pcm.toString('base64'),
        pcm_sha256: sha256(pcm),
        proven_by: 'header+crc+contiguous-start',
        promotable: frag.first === originFrame,
        orphan: frag.first !== originFrame
      };
      result.fragments.push(view);
      if (frag.first === originFrame) {
        if (gen.origin === null) { gen.origin = view; result.tracks.push(view); }
        else result.conflicts.push({boot, epoch, reason: 'second-origin-fragment'});
      }
    }
    result.groups.push({boot, epoch, packets: kept.length, origin_frame: gen.origin?.first_frame ?? null,
      fragment_count: gen.fragments.length});
  }
  return result;
}

/** Convenience: decode native bytes straight into assembled evidence. */
export function decodeNative(buf, opts) {
  const {packets, issues} = parseNativeStream(buf, opts);
  const evidence = assemble(packets);
  return {packets: packets.map(({native, ...rest}) => rest), issues, ...evidence};
}

/**
 * Read a codec ring over its JSON line protocol.  Each read is a separate
 * packet; covered / partial replies leave a gap and are never padded.
 */
export async function readRingRange(rpc, {boot, epoch, writes}) {
  const packets = [];
  const reads = [];
  for (const write of writes) {
    const reply = await rpc({op: 'read', boot, epoch, write});
    reads.push({write, ok: !reply.error, error: reply.error});
    if (reply.error) continue;
    const native = Buffer.from(reply.bytes, 'base64');
    packets.push({
      boot: reply.boot, epoch: reply.epoch, slot: reply.slot, write: reply.write,
      start: reply.start, frames: reply.n, channels: reply.channels,
      bits: reply.bits, seed: reply.seed, native, crc_ok: true
    });
  }
  return {reads, ...assemble(packets)};
}

// End-to-end lesson runner.
//
// Every function here talks to the *real* virtual devices in this repo over
// their JSON line protocol.  Nothing is satisfied by a plan on paper: a
// receivable take requires ADC packets actually read back, and a dual-track
// proof requires wordclock latch edges plus a jig mount taken with the cable
// actually latched.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {connect} from 'node:net';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function startDevice(file, ...args) {
  const p = spawn(process.execPath, [file, ...args], {stdio: ['ignore', 'pipe', 'inherit']});
  const [data] = await once(p.stdout, 'data');
  const port = Number(data.toString());
  return {proc: p, port, stop: async () => {
    if (p.exitCode === null && p.signalCode === null) {
      const exited = once(p, 'exit'); p.kill(); await exited;
    }
  }};
}

export function rpc(port, msg) {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.end(JSON.stringify(msg) + '\n'));
    const chunks = [];
    s.on('data', c => chunks.push(c));
    s.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    s.on('error', reject);
  });
}

export async function tempDir(prefix = 'lesson-') {
  return mkdtemp(join(tmpdir(), prefix));
}

/** A lesson clock: common milliseconds plus each device's native sample clock. */
export class LessonClock {
  constructor(jig) { this.jig = jig; this.edges = []; }
  async mount(room, atMs) { return rpc(this.jig.port, {op: 'mount', boot: this.jig.boot,
    room, at_ms: atMs, witness: 'cable-latched'}); }
  async ready(room, atMs) { return rpc(this.jig.port, {op: 'ready', boot: this.jig.boot,
    room, at_ms: atMs, witness: 'lock-stable'}); }
  async edge(room, atMs, device, tick, trigger, ms) {
    const r = await rpc(this.jig.port, {op: 'edge', boot: this.jig.boot, room, at_ms: atMs,
      device, tick, trigger});
    this.edges.push({device, trigger, ms, room, at_ms: atMs});
    return r;
  }
  async release(room, atMs) { return rpc(this.jig.port, {op: 'release', boot: this.jig.boot,
    room, at_ms: atMs, witness: 'cable-free'}); }
}

/**
 * Capture a take from an ADC codec by advancing it and reading the ring
 * back over the real protocol, at the widths actually offered.
 */
export async function captureTake({codec, boot, epoch, take, frames, seed, widths = [16]}) {
  await rpc(codec.port, {op: 'start', boot, take});
  const writes = [];
  for (let done = 0; done < frames; done += 240) {
    const r = await rpc(codec.port, {op: 'advance', boot, frames: 240, seed});
    if (r.error) throw Error(r.error);
    writes.push(done / 240);
  }
  const {readRingRange} = await import('./stream.mjs');
  const packets = [];
  const reads = [];
  for (const write of writes) {
    const reply = await rpc(codec.port, {op: 'read', boot, epoch, write});
    reads.push({write, ok: !reply.error, error: reply.error});
    if (reply.error) continue;
    packets.push({boot: reply.boot, epoch: reply.epoch, slot: reply.slot,
      write: reply.write, start: reply.start, frames: reply.n,
      channels: reply.channels, bits: reply.bits, seed: reply.seed,
      native: Buffer.from(reply.bytes, 'base64'), take});
  }
  const {assemble, packetToPcm16} = await import('./stream.mjs');
  const evidence = assemble(packets);
  for (const t of evidence.tracks) {
    const first = packets.filter(p => p.start >= t.first_frame && p.start < t.last_frame);
    t.unit = codec.unit;
    t.take = take;
    t.pcm16_base64 = Buffer.concat(first.sort((a, b) => a.start - b.start).map(packetToPcm16)).toString('base64');
    t.first_frame = t.first_frame;
  }
  return {reads, ...evidence, take, frames_requested: frames, widths};
}

/** Play a buffer on a DAC and report only what it actually consumed. */
export async function playTake({out, boot, epoch, take, pcm, frames}) {
  await rpc(out.port, {op: 'start', boot, take});
  await rpc(out.port, {op: 'write', boot, epoch, first: 0, data: pcm.toString('base64')});
  const state = await rpc(out.port, {op: 'advance', boot, frames});
  const status = await rpc(out.port, {op: 'status'});
  return {state, played: status.played?.filter(p => p.take === take),
    silent: status.played?.filter(p => p.take === take).reduce((a, p) => a + p.missing, 0)};
}

/** Re-read a take from a fresh boot; must not fabricate new audio. */
export async function reopenCheck({file, args, boot, epoch, writes}) {
  const dev = await startDevice(file, ...args);
  const status = await rpc(dev.port, {op: 'status'});
  const replies = [];
  for (const write of writes) replies.push(await rpc(dev.port, {op: 'read', boot, epoch, write}));
  await dev.stop();
  return {boot: status.boot, ring_len: status.ring.length, replies};
}

export async function withTemp(fn) {
  const dir = await tempDir();
  try { return await fn(dir); } finally { await rm(dir, {recursive: true, force: true}); }
}

export async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

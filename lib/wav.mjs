// Strict legacy reader/writer: RIFF WAVE, PCM16, 48kHz, two channels, with a
// sidecar of the *original* PCM digest.  The old desk accepts exactly this;
// nothing here up-samples or invents frames to fit.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const sha = b => createHash('sha256').update(b).digest('hex');

export function readWav(buf, card = null) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE')
    throw Error('not a RIFF/WAVE file');
  if (buf.readUInt32LE(4) + 8 !== buf.length) throw Error('RIFF size does not match file');
  let fmt = null, data = null;
  for (let at = 12; at + 8 <= buf.length;) {
    const tag = buf.toString('ascii', at, at + 4);
    const len = buf.readUInt32LE(at + 4);
    at += 8;
    if (at + len > buf.length) throw Error(`chunk ${tag} runs past end`);
    if (tag === 'fmt ') fmt = buf.subarray(at, at + len);
    if (tag === 'data') data = buf.subarray(at, at + len);
    at += len + (len % 2);
  }
  if (!fmt || !data) throw Error('missing fmt or data chunk');
  const format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  const bits = fmt.readUInt16LE(14);
  if (format !== 1 || channels !== 2 || bits !== 16 || rate !== 48000)
    throw Error(`legacy desk needs PCM16 stereo 48k, got fmt=${format} ch=${channels} bits=${bits} rate=${rate}`);
    if (data.length % 4) throw Error('PCM16 stereo data is not whole frames');
  const frames = data.length / 4;
  if (card) {
    if (card.frames !== frames) throw Error('sidecar frame count disagrees with PCM');
    if (card.pcm_sha256 !== sha(data)) throw Error('sidecar PCM digest disagrees with file');
  }
  return {frames, channels, rate, bits, pcm: data, pcm_sha256: sha(data)};
}

export function encodeWav(pcm, {rate = 48000, channels = 2} = {}) {
  if (pcm.length % (channels * 2)) throw Error('PCM not a whole frame');
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4); fmt.writeUInt32LE(rate * channels * 2, 8);
  fmt.writeUInt16LE(channels * 2, 12); fmt.writeUInt16LE(16, 14);
  const dataLen = pcm.length;
  const header = Buffer.alloc(12);
  header.write('RIFF', 0); header.writeUInt32LE(4 + 8 + 16 + 8 + dataLen + (dataLen % 2), 4);
  header.write('WAVE', 8);
  const fmtChunk = Buffer.alloc(8); fmtChunk.write('fmt ', 0); fmtChunk.writeUInt32LE(16, 4);
  const dataHeader = Buffer.alloc(8); dataHeader.write('data', 0); dataHeader.writeUInt32LE(dataLen, 4);
  const parts = [header, fmtChunk, fmt, dataHeader, pcm];
  if (dataLen % 2) parts.push(Buffer.alloc(1));
  return Buffer.concat(parts);
}

export function sidecar(pcm, {take, frames = pcm.length / 4} = {}) {
  return {take, frames, pcm_sha256: sha(pcm)};
}

export function readLegacy(path, cardPath) {
  const buf = readFileSync(path);
  const card = cardPath ? JSON.parse(readFileSync(cardPath, 'utf8')) : null;
  return readWav(buf, card);
}

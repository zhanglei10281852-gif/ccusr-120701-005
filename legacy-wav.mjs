import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const b=readFileSync(process.argv[2]);const card=JSON.parse(readFileSync(process.argv[3],'utf8'));
assert.equal(b.toString('ascii',0,4),'RIFF');assert.equal(b.toString('ascii',8,12),'WAVE');assert.equal(b.readUInt32LE(4)+8,b.length);
let format,data;
for(let at=12;at+8<=b.length;){const tag=b.toString('ascii',at,at+4),len=b.readUInt32LE(at+4);at+=8;assert.ok(at+len<=b.length);if(tag==='fmt ')format=b.subarray(at,at+len);if(tag==='data')data=b.subarray(at,at+len);at+=len+len%2;}
assert.ok(format&&data);assert.equal(format.readUInt16LE(0),1);assert.equal(format.readUInt16LE(2),2);assert.equal(format.readUInt16LE(14),16);assert.equal(format.readUInt32LE(4),48000);
assert.equal(data.length%4,0);assert.equal(card.frames,data.length/4);assert.equal(card.pcm_sha256,createHash('sha256').update(data).digest('hex'));assert.equal(typeof card.take,'string');
console.log(JSON.stringify({take:card.take,frames:card.frames,accepted_clip:card.local_clip}));

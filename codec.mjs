import {serve,readState,save} from './wire.mjs';
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';
const [unit,port='0',disk,rateText='48000',feedbackDisk]=process.argv.slice(2);
if(!['mic-A','line-A','mic-B','line-B','out-A','out-B'].includes(unit)||!disk)throw Error('设备型号或盘路径不正确');
const source=!unit.startsWith('out');
const rate=Number(rateText);if(![32000,44100,48000,47960,48040].includes(rate))throw Error('时钟档位无效');
let s=readState(disk,{unit,boot:0,epoch:1,sample:0,slot:0,route:'local',running:false,played:[],captures:[],edges:[]});
if(s.unit!==unit)throw Error('此盘属于另一台设备');
s.boot++;s.running=false;
let pending=[];
let queued=[];
save(disk,s);
const sha=b=>createHash('sha256').update(b).digest('hex');
function generate(start,n,seed){
  const channels=unit.startsWith('line')?2:1;
  const packet=Buffer.alloc(22+n*channels*2);
  packet.writeUInt16LE(0xa55c);packet.writeUInt16LE(s.boot,2);packet.writeUInt16LE(s.epoch,4);
  packet.writeUInt16LE(s.slot%65536,6);packet.writeUInt32LE(start>>>0,8);packet.writeUInt16LE(n,12);
  packet[14]=channels;packet[15]=16;packet.writeUInt16LE(seed,16);
  const feedback=feedbackDisk?readState(feedbackDisk,{played:[]}):null;
  const consumed=feedback?.consumed??feedback?.played??[];
  for(let i=0;i<n;i++)for(let c=0;c<channels;c++){
    let v=Math.round(9000*Math.sin((start+i)*2*Math.PI*(unit.startsWith('mic')?220:330)/rate+c*.4+seed/50));
    if(feedback){
      const index=Math.floor((start+i)*(s.feedback_rate??48000)/rate)-31;
      const p=consumed.findLast(y=>y.take===s.take&&(!s.feedback_identity||Object.entries(s.feedback_identity).every(([k,v])=>y[k]===v))&&y.first<=index&&index<y.first+y.n);
      v=p?Math.round(Buffer.from(p.bytes,'base64').readInt16LE((index-p.first)*4+c*2)*.9):0;
    }
    packet.writeInt16LE(v,18+(i*channels+c)*2);
  }
  packet.writeUInt32LE(crc32(packet.subarray(0,packet.length-4)),packet.length-4);
  return {boot:s.boot,epoch:s.epoch,slot:s.slot%65536,write:s.slot,start,n,seed,bytes:packet.toString('base64')};
}
function act(x){
  if(x.op==='status')return {...s,rate,ring:pending.map(({bytes,...other})=>other),queued:queued.map(({bytes,...other})=>other),capacity_frames:960};
  if(x.boot!==s.boot)return {error:'旧启动号'};
  if(x.op==='configure'&&!s.running&&['local','wordclock'].includes(x.route)&&Number.isInteger(x.epoch)&&x.epoch>s.epoch){
    s.route=x.route;s.epoch=x.epoch;s.sample=0;s.slot=0;pending=[];queued=[];
  }else if(x.op==='start'&&typeof x.take==='string'&&!s.running){s.running=true;s.take=x.take;s.feedback_rate=[44100,48000].includes(x.feedback_rate)?x.feedback_rate:48000;s.feedback_identity=x.feedback_identity&&Object.fromEntries(Object.entries(x.feedback_identity).filter(([k,v])=>['boot','connection','setting','epoch'].includes(k)&&Number.isInteger(v)));}
  else if(x.op==='stop'){s.running=false;}
  else if(x.op==='write'&&!source&&s.running&&x.epoch===s.epoch&&Number.isInteger(x.first)&&x.first>=s.sample&&typeof x.data==='string'){
    const b=Buffer.from(x.data,'base64');if(!b.length||b.length%4||b.length/4>480|| queued.reduce((a,y)=>a+y.n,0)+b.length/4>960)return {error:'DMA缓冲满或帧长错误'};
    const n=b.length/4;if(queued.some(y=>x.first<y.first+y.n&&y.first<x.first+n))return {error:'帧重叠'};
    queued.push({first:x.first,n,bytes:x.data,sha256:sha(b)});queued.sort((a,b)=>a.first-b.first);
  }else if(x.op==='advance'&&s.running&&Number.isInteger(x.frames)&&x.frames>0&&x.frames<=960){
    if(source){
      if(x.frames%240||!Number.isInteger(x.seed)||x.seed<0||x.seed>65535)return {error:'采样块无效'};
      for(let i=0;i<x.frames;i+=240){const row=generate(s.sample+i,240,x.seed);pending.push(row);s.slot++;if(pending.length>4)pending.shift();s.captures.push({boot:s.boot,epoch:s.epoch,take:s.take,first:s.sample+i,n:240});}
    }else{
      const first=s.sample,finish=first+x.frames;
      const played=Buffer.alloc(x.frames*4);let missing=0;
      for(let f=first;f<finish;f++){
        const q=queued.find(y=>y.first<=f&&f<y.first+y.n);
        if(!q)missing++;else Buffer.from(q.bytes,'base64').copy(played,(f-first)*4,(f-q.first)*4,(f-q.first+1)*4);
      }
      queued=queued.filter(q=>q.first+q.n>finish);
      s.played.push({boot:s.boot,epoch:s.epoch,take:s.take,first,n:x.frames,missing,sha256:sha(played),bytes:played.toString('base64')});
    }
    s.sample+=x.frames;
  }else if(x.op==='latch-edge'&&s.running&&s.route==='wordclock'&&x.epoch===s.epoch&&Number.isSafeInteger(x.elapsed_us)&&x.elapsed_us>=0&&Number.isInteger(x.trigger)){
    const frame=Math.floor(x.elapsed_us*rate/1000000);
    if(frame>s.sample)return {error:'采样钟未走到此时'};
    s.edges??=[];
    const edge={unit,boot:s.boot,epoch:s.epoch,take:s.take,trigger:x.trigger,elapsed_us:x.elapsed_us,frame};s.edges.push(edge);save(disk,s);return edge;
  }else if(x.op==='read'&&source&&Number.isInteger(x.write)){
    const p=pending.find(y=>y.write===x.write&&y.epoch===x.epoch);return p??{error:'缓冲已覆盖'};
  }else return {error:'状态或方向无效'};
  save(disk,s);return {boot:s.boot,epoch:s.epoch,take:s.take,route:s.route,running:s.running,sample:s.sample};
}
serve(port,act);

import {serve,readState,save} from './wire.mjs';
const [unit,port='0',disk]=process.argv.slice(2);
if(!['A','B'].includes(unit)||!disk)throw Error('需 USB 音频口与独立盘');
const modes={0:null,1:{rate:44100,cap:46},2:{rate:48000,cap:50}};
const s=readState(disk,{unit,boot:0,connection:0,consumed:[],changes:[]});
if(s.unit!==unit)throw Error('错误的接口盘');
s.boot++;s.connection++;s.link=null;s.at=0;s.active=0;s.pending=null;s.fifo=0;let audio=Buffer.alloc(0);save(disk,s);
serve(port,x=>{
 if(x.op==='status')return {...s,sof:s.at%16384,capacity_frames:192};
 if(x.boot!==s.boot)return {error:'根控制器重开'};
 if(x.op==='attach'&&s.link===null&&typeof x.serial==='string'&&[-80,-40,35,70].includes(x.ppm)){
   s.connection++;s.link={serial:x.serial,ppm:x.ppm};s.phase=0;
 }else if(x.op==='detach'&&s.link&&x.connection===s.connection){
   s.link=null;s.pending=null;s.active=0;s.fifo=0;audio=Buffer.alloc(0);
 }else if(s.link&&x.connection===s.connection){
   if(x.op==='alternate'&&Object.hasOwn(modes,x.setting)&&x.setting!==s.active&&!s.pending){
     s.pending={setting:x.setting,take:typeof x.take==='string'?x.take:'',at:(Math.floor(s.at/8)+2)*8};
   }else if(x.op==='sync'&&Number.isInteger(x.to)&&x.to>=s.at&&x.to-s.at<=256){
     for(;s.at<x.to;s.at++){
       const tick=s.at+1;
       if(s.pending?.at===tick){s.active=s.pending.setting;s.take=s.pending.take;s.sample=0;s.pending=null;s.phase=0;s.fifo=0;audio=Buffer.alloc(0);s.changes.push({boot:s.boot,connection:s.connection,tick,setting:s.active});}
       if(tick%8!==0||!s.active)continue;
       const fixed=modes[s.active].rate/1000*(1+s.link.ppm/1e6);
       s.phase+=fixed;const want=Math.floor(s.phase);s.phase-=want;
       const got=Math.min(want,s.fifo);s.fifo-=got;
       const pcm=Buffer.alloc(want*4);audio.copy(pcm,0,0,got*4);audio=audio.subarray(got*4);
       s.consumed.push({boot:s.boot,connection:s.connection,tick,sof:tick%16384,setting:s.active,take:s.take,first:s.sample,n:want,want,got,missing:want-got,bytes:pcm.toString('base64')});s.sample+=want;
     }
   }else if(x.op==='packet'&&s.active&&x.setting===s.active&&Number.isInteger(x.frames)&&x.frames>0&&x.frames<=modes[s.active].cap&&s.fifo+x.frames<=192&&typeof x.bytes==='string'){const pcm=Buffer.from(x.bytes,'base64');if(pcm.length!==x.frames*4)return {error:'USB音频帧长错误'};audio=Buffer.concat([audio,pcm]);s.fifo+=x.frames;}
   else if(x.op==='feedback'&&s.active){
     const rate=modes[s.active].rate/1000*(1+s.link.ppm/1e6);
     const b=Buffer.alloc(3);b.writeUIntLE(Math.round(rate*16384),0,3);
     return {boot:s.boot,connection:s.connection,sof:s.at%16384,packet:b.toString('hex'),setting:s.active};
   }else return {error:'接口备用配置尚未采用或FIFO不可用'};
 }else return {error:'本连接已失效'};
 save(disk,s);return {...s,sof:s.at%16384};
});

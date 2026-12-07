import {serve,readState,save} from './wire.mjs';
const [unit,port='0',disk]=process.argv.slice(2);
if(!['A','B'].includes(unit)||!disk)throw Error('需键床与独立盘');
const s=readState(disk,{unit,boot:0,contacts:[],reads:[],wiring:1});
if(s.unit!==unit)throw Error('错误的键床');
s.boot++;s.tick=0;s.drive=null;save(disk,s);
serve(port,x=>{
 if(x.op==='status')return {unit,boot:s.boot,tick:s.tick,wiring:s.wiring,drive:s.drive,reads:s.reads};
 if(x.boot!==s.boot||!Number.isInteger(x.at)||x.at<s.tick)return {error:'扫描世代或时标错误'};
 if(x.op==='contacts'&&Array.isArray(x.closed)&&x.closed.every(k=>Number.isInteger(k)&&k>=0&&k<12)){
   s.contacts=[...new Set(x.closed)];
 }else if(x.op==='wire'&&[1,2].includes(x.revision)&&s.drive===null&&x.witness==='keybed-locked'){
   s.wiring=x.revision;
 }else if(x.op==='drive'&&(x.row===null||[0,1,2].includes(x.row))){
   s.drive=x.row===null?null:{row:x.row,at:x.at};
 }else if(x.op==='read'&&s.drive&&x.at-s.drive.at>=2){
   const rows=new Set([s.drive.row]),cols=new Set();
   for(let n=0;n<4;n++)for(const key of s.contacts){
     const r=Math.floor(key/4),c=key%4;
     if(rows.has(r))cols.add(c);
     if(cols.has(c))rows.add(r);
   }
   const reading={unit,boot:s.boot,revision:s.wiring,at:x.at%65536,row:s.drive.row,columns:[...cols].sort((a,b)=>a-b)};
   s.tick=x.at;s.reads.push(reading);save(disk,s);return reading;
 }else return {error:'驱动行未稳定或换线失败'};
 s.tick=x.at;save(disk,s);return {boot:s.boot,tick:s.tick,wiring:s.wiring,drive:s.drive};
});

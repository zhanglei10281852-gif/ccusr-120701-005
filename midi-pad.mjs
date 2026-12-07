import {serve,readState,save} from './wire.mjs';
const [unit,port='0',disk]=process.argv.slice(2);if(!['pad-A','pad-B'].includes(unit)||!disk)throw Error('设备无效');
let s=readState(disk,{unit,boot:0,next:0,events:[]});s.boot++;s.next=0;let entries=[];save(disk,s);
serve(port,x=>{
  if(x.op==='read')return {unit,boot:s.boot,entries,history:s.events};
  if(x.boot!==s.boot||x.op!=='inject'||!Number.isInteger(x.tick)||x.tick<0||x.tick>65535||typeof x.hex!=='string'||!(/^(?:[a-f0-9]{2})+$/i.test(x.hex)))return {error:'串口状态错误'};
  const event={unit,boot:s.boot,seq:s.next++%256,tick:x.tick,hex:x.hex};
  entries.push(event);if(entries.length>12)entries.shift();s.events.push(event);save(disk,s);return event;
});

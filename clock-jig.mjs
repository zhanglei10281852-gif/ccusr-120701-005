import {serve,readState,save} from './wire.mjs';
const [port='0',disk]=process.argv.slice(2);if(!disk)throw Error('校验器盘未指定');
let s=readState(disk,{boot:0,holder:null,history:[],last_at:0});s.boot++;save(disk,s);
serve(port,x=>{
  if(x.op==='read')return s;
  if(x.boot!==s.boot||!Number.isInteger(x.at_ms)||x.at_ms<(s.last_at??0))return {error:'旧校验器或时标'};
  if(x.op==='mount'&&s.holder===null&&['A','B'].includes(x.room)&&x.witness==='cable-latched'){s.holder={room:x.room,at:x.at_ms,ready_at:null};s.history.push({...x});}
  else if(x.op==='ready'&&x.room===s.holder?.room&&s.holder.ready_at===null&&x.at_ms-s.holder.at>=({A:360,B:380})[x.room]&&x.witness==='lock-stable'){s.holder.ready_at=x.at_ms;s.history.push({...x});}
  else if(x.op==='edge'&&x.room===s.holder?.room&&s.holder.ready_at!==null&&['mic','line','out','pad'].includes(x.device)&&Number.isInteger(x.tick)&&Number.isInteger(x.trigger))s.history.push({...x});
  else if(x.op==='release'&&x.room===s.holder?.room&&x.witness==='cable-free'){s.history.push({...x});s.holder=null;}
  else return {error:'接头未实际采用'};
  s.last_at=x.at_ms;save(disk,s);return s;
});

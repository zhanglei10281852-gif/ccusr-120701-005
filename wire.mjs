import {createServer} from 'node:net';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
export function readState(path,initial){
  try{return JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e; return initial;}
}
export function save(path,state){writeFileSync(path+'.new',JSON.stringify(state));renameSync(path+'.new',path);}
export function serve(port,handler){
  const server=createServer(s=>{
    s.setEncoding('utf8');let pending='';
    s.on('data',chunk=>{
      pending+=chunk;
      if(pending.length>1024*1024){s.destroy();return;}
      const at=pending.indexOf('\n');if(at<0)return;
      let reply;try{reply=handler(JSON.parse(pending.slice(0,at)));}catch{reply={error:'本机报文不合法'};}
      s.end(JSON.stringify(reply)+'\n');
    });
  });server.listen(Number(port), '127.0.0.1',()=>console.log(server.address().port));
}

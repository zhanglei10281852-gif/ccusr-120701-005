import {createServer} from 'node:http';
import {appendFileSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const [room,port='0',disk]=process.argv.slice(2);if(!['A','B'].includes(room)||!disk)throw Error('需本地教学受理台');
let rows=[];try{rows=readFileSync(disk,'utf8').split('\n').filter(Boolean).map(JSON.parse);}catch(e){if(e.code!=='ENOENT')throw e;}
const srv=createServer(async(req,res)=>{
  let data={};try{
    if(req.url!=='/takes')res.statusCode=404;
    else if(req.method==='GET')data=rows;
    else if(req.method==='POST'){
      const chunks=[];for await(const b of req)chunks.push(b);const x=JSON.parse(Buffer.concat(chunks));
      if(typeof x.take!=='string'||typeof x.lesson!=='string'||typeof x.receipt!=='string'||!['monitor','archive','return'].includes(x.kind)||!Array.isArray(x.tracks)||!x.tracks.length||!Number.isInteger(x.first_frame)||!(x.last_frame>x.first_frame)||!x.tracks.every(y=>typeof y==='string'))throw Error('字段不齐');
      const old=rows.find(e=>e.receipt===x.receipt);const previous=rows.filter(e=>e.take===x.take).at(-1);
      const digest=createHash('sha256').update(JSON.stringify(x)).digest('hex');
      if(old){data=old;if(old.digest!==digest)res.statusCode=409;}
      else if((x.kind==='return'&&previous?.kind!=='archive')||(x.kind==='archive'&&previous?.kind==='archive')||x.room!==room){res.statusCode=409;}
      else {data={...x,digest,room};rows.push(data);appendFileSync(disk,JSON.stringify(data)+'\n');}
    }else res.statusCode=405;
  }catch{res.statusCode=422;}
  res.setHeader('content-type','application/json');res.end(JSON.stringify(data));
});srv.listen(Number(port),'127.0.0.1',()=>console.log(srv.address().port));

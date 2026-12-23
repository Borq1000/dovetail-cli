// Counts writes by the current UI renderer, without measuring host paint time.
import {EventEmitter} from "node:events";
import {Terminal} from "../../dist/src/tui/index.js";
import assert from "node:assert/strict";
delete process.env.NO_COLOR;
process.env.TERM="xterm-256color";
class IO extends EventEmitter {
 isTTY=true; isRaw=false; rows=30; columns=120; writes=[];
 setRawMode(v){this.isRaw=v}
 setEncoding(){} pause(){}
 write(t){this.writes.push(t);return true}
 stats(){const data=this.writes.join("");const r={writes:this.writes.length,bytes:Buffer.byteLength(data),eraseLine:(data.match(/\x1b\[K/g) || []).length,eraseScreen:(data.match(/\x1b\[\d*J/g) || []).length};
 this.writes=[];return r}
}
const result=[];
for(const columns of [60,70,71,80,120,160]){
 const io=new IO();io.columns=columns;
 const ui=new Terminal({input:io,output:io,status:()=>({model:"review-profile",mode:"build",step:"idle",isolation:"Docker",usage:"8 calls",background:"2 workers",context:"4096 B"})});
 let line;
 const run=ui.run(async text=>{line=text;return false});
 io.emit("data","черновик 漢💡");io.stats();
 for(let i=0;i<100;i++) ui.refresh();
 const identical=io.stats();
 const events=Array.from({length:100},(_,i)=>"author-"+i%2+" read_file src/"+i+".ts");
 for(const event of events)ui.write(event);
 const individual=io.stats();
 ui.write(events.join("\n"));
 const grouped=io.stats();
 io.emit("data","\r");
 await run;
 assert.equal(line,"черновик 漢💡");
 assert.equal(io.isRaw,false);
 result.push({columns,identical,individual,grouped,inputPreserved:true});
}
console.log(JSON.stringify(result,null,2));

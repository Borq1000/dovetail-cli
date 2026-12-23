// Isolated synthetic localhost fixture. No user site, model, credentials or profile.
import { Mcp } from "../../dist/src/mcp/index.js";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join,isAbsolute } from "node:path";
import { mkdtempSync, writeFileSync,rmSync,readFileSync } from "node:fs";
import assert from "node:assert/strict";
const script=process.env.DOVETAIL_CHROME_MCP;
assert(script && isAbsolute(script),"Provide the absolute path to the audited chrome-devtools-mcp entry point");
const home=mkdtempSync(join(tmpdir(),"dovetail-browser-audit-"));
let fixed=false;
const server=createServer((req,res)=>{
 if(req.url==="/ping"){res.writeHead(200,{"Content-Type":"text/plain"}).end("pong");return}
 res.writeHead(200,{"Content-Type":"text/html","Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"});
 res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Audit</title><style>body{margin:0}main{width:'+(fixed?"100%":"850px")+'}</style><main><input aria-label="Test label"><button onclick="this.textContent=document.querySelector(\'input\').value">Send</button></main><script>fetch("/ping");'+(fixed?"":"console.error('fixture-overflow')")+'</script>');
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const url="http://127.0.0.1:"+server.address().port+"/";
const mcp=new Mcp(home,async()=>true);
let calls=0,pageId;
const signal=AbortSignal.timeout(90000);
const call=async(name,args={})=>{
 if(process.env.AUDIT_SCHEMA) console.log(name,JSON.stringify(mcp.tools.find(t=>t.name.endsWith("__"+name))?.parameters));
 const result=await mcp.call({id:String(++calls),name:"mcp_chrome__"+name,arguments:pageId && mcp.tools.find(t=>t.name.endsWith("__"+name))?.parameters.properties.pageId ? {pageId,...args} : args},signal);
 return JSON.parse(result).join("\n");
};
try {
 writeFileSync(join(home,"mcp.json"),JSON.stringify({version:1,servers:{chrome:{command:process.execPath,args:[script,"--headless","--isolated","--no-usage-statistics","--no-performance-crux","--chrome-arg=--disable-background-networking","--chrome-arg=--disable-sync","--chrome-arg=--no-first-run"]}}}));
 await mcp.command("connect chrome",signal);
 assert.match(await call("list_pages"),/about:blank/);
 await call("new_page",{url});
 const pages=await call("list_pages");
 const tab=pages.split("\n").find(x=>x.includes(url));
 assert(tab);
 pageId=Number(tab.match(/(\d+):/)?.[1]);
 assert(pageId,tab);
 await call("resize_page",{width:375,height:720});
 const measured = await call("evaluate_script",{function:"() => [window.innerWidth,window.innerHeight].join('x')"});
 const size=measured.match(/(\d+)x(\d+)/);
 assert(size);
 await call("emulate",{viewport:"375x720x1"});
 const after=await call("evaluate_script",{function:"() => [window.innerWidth,window.innerHeight].join('x')"});
 const exact=after.match(/(\d+)x(\d+)/);
 assert.equal(exact?.[0],"375x720");
 const first=await call("take_snapshot");
 const uid=role=>first.match(new RegExp("uid=([\\w-]+) "+role))?.[1]||assert.fail("missing "+role);
 await call("fill",{uid:uid("textbox"),value:"sample-42"});
 const updated=await call("take_snapshot");
 const btn=updated.match(/uid=([\w-]+) button/);
 assert(btn);
 await call("click",{uid:btn[1]});
 assert.match(await call("take_snapshot"),/button "sample-42"/);
 const testWidth=()=>call("evaluate_script",{function:"() => document.documentElement.scrollWidth > window.innerWidth ? 'TOO_WIDE' : 'FITS'"});
 assert.match(await testWidth(),/TOO_WIDE/);
 assert.match(await call("list_console_messages"),/fixture-overflow/);
 assert.match(await call("list_network_requests"),/\/ping/);
 const filePath=join(home,"synthetic.png");
 await call("take_screenshot",{filePath,format:"png"});
 const png=readFileSync(filePath);
 assert.equal(png.toString("hex",0,8),"89504e470d0a1a0a");
 const text=await call("take_screenshot",{format:"png"});
 assert(!text.includes("iVBOR"));
 fixed=true; // Deliberate fixture toggle, never represented as a model-generated patch.
 await call("navigate_page",{type:"reload",ignoreCache:true});
 assert.match(await testWidth(),/FITS/);
 assert.doesNotMatch(await call("list_console_messages"),/fixture-overflow/);
 console.log(JSON.stringify({calls,isolated:true,requestedViewport:[375,720],afterResize:[Number(size[1]),Number(size[2])],afterEmulate:[Number(exact[1]),Number(exact[2])],input:"ok",click:"ok",pngBytes:png.length,inlineTextContainsPngHeader:text.includes("iVBOR"),overflow:[true,false],errorMarker:[true,false],ping:true,changedBy:"fixture harness",model:false}));
} finally {
 await mcp.close();
 server.closeAllConnections();
 server.close();
 rmSync(home,{recursive:true,force:true,maxRetries:4});
}

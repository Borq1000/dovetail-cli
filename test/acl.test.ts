import test from "node:test"
import assert from "node:assert/strict"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,realpathSync,symlinkSync} from "node:fs"
import {inspectStateAcl,parseAclCounts} from "../src/security/acl.js"

test("state ACL counts do not claim protection when absent, unsupported or broad",()=>{
 assert.equal(parseAclCounts("0 1 0 0 0").status,"no-unexpected-allow")
 assert.equal(parseAclCounts("1 1 0 0 0").status,"warning")
 assert.equal(parseAclCounts("0 1 0 1 0").status,"warning")
 assert.equal(parseAclCounts("0 0 0 0 1").status,"warning")
 assert.equal(parseAclCounts("0 0 1 0 0").status,"unknown")
 assert.equal(parseAclCounts("invalid response").status,"unknown")
})
test("state ACL diagnostics are read-only and use literal paths",async t=>{
 const base=realpathSync.native(mkdtempSync(join(tmpdir(),"acl test ")))
 t.after(()=>rmSync(base,{recursive:true,force:true}))
 const home=realpathSync.native(mkdtempSync(join(base,"данные '$env:'.replace".replace(':','_')+" [*] ".replace('*','$'))))
 const file=join(home,"canary")
 writeFileSync(file,"no disclosure")
 const result=await inspectStateAcl(home)
 if(process.platform==="win32"){
   assert.notEqual(result.status,"unknown",result.reason)
   assert.equal(typeof result.inherited,"boolean")
   t.diagnostic(JSON.stringify(result))
   const alias=join(base,"alias")
   symlinkSync(home,alias,"junction")
   assert.equal((await inspectStateAcl(alias)).status,"unknown")
 }else assert.equal(result.status,"unknown")
 assert.equal((await inspectStateAcl(join(base,"missing"))).status,"unknown")
 assert.equal((await inspectStateAcl("relative")).status,"unknown")
 assert.equal((await inspectStateAcl(file)).status,"unknown")
 assert.doesNotMatch(JSON.stringify(result),/no disclosure|данные|S-1-/)
 assert.deepEqual(readdirSync(home),["canary"])
 assert.equal(readFileSync(file,"utf8"),"no disclosure")
})

import {commands} from "../dist/src/tui/registry.js";
import {readFileSync,writeFileSync} from "node:fs";
import assert from "node:assert/strict";
const path="docs/commands.md";
const old=readFileSync(path,"utf8").replaceAll("\r","");
const tail=old.indexOf("\nВводите ");
const head=old.indexOf("\n`/");
assert(head>0 && tail>head);
assert.equal(commands.length,new Set(commands.map(c=>c.name)).size);
const rows=commands.map(c=>[
 "`/"+[c.name,c.args].filter(Boolean).join(" ")+"`", c.description,c.en,c.network?"→":"—"
].map(x=>x.replaceAll("|","\\|")).join(" | "));
const next=old.slice(0,head+1)+rows.join("\n")+"\n"+old.slice(tail);
if(process.argv.includes("--check"))assert.equal(old,next,"Regenerate with node scripts/command-reference.mjs");
else writeFileSync(path,next);
console.log(commands.length+" commands");


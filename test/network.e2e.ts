import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Board } from "../src/runtime/board.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";

for (const scenario of ["workspace", "ask", "decline", "unscoped", "revoke"])
  test(
    "F059 interactive board routes scoped search through live parent • " +
      scenario,
    (t) => {
      const base = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-board-network-")),
      );
      t.after(() =>
        rmSync(base, { recursive: true, force: true, maxRetries: 4 }),
      );
      const home = join(base, "state"),
        root = join(base, "repo");
      mkdirSync(root);
      mkdirSync(home, { mode: 0o700 });
      const env = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        COMSPEC: process.env.COMSPEC,
        PATHEXT: process.env.PATHEXT,
        HOME: home,
        TMP: base,
        TEMP: base,
        TMPDIR: base,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        DOVETAIL_HOME: home,
        DOVETAIL_SEARCH_URL: "https://docs.example.test/search",
      };
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        env,
        windowsHide: true,
      });
      writeFileSync(join(root, "README.md"), "fixture");
      writeFileSync(
        join(home, "profiles.json"),
        JSON.stringify({
          version: 1,
          defaultProfile: "local",
          profiles: {
            local: {
              provider: "custom",
              protocol: "fixture-net",
              model: "offline",
              baseURL: "http://127.0.0.1:1",
            },
          },
        }),
      );
      const db = new Store(root, home);
      const { id } = db.create("local", "build");
      const board = new Board(db, id);
      board.plan([
        {
          key: "alpha",
          agent: "alpha",
          objective: "lookup docs",
          paths: ["alpha.txt"],
          after: [],
        },
      ]);
      const owner = board.list()[0].board + "-alpha";
      db.close();
      const shim = join(base, "keyboard.mjs");
      writeFileSync(
        shim,
        `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { createServer } from "node:http";
    import { registerAdapter } from "${new URL("../src/providers/index.js", import.meta.url).href}";
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import { Config } from "${new URL("../src/config.js", import.meta.url).href}";
    import { routeToFixture } from "${new URL("./network-transport.js", import.meta.url).href}";
    new Config(process.env.DOVETAIL_HOME, process.cwd()).trust(true);
    for(const io of [process.stdin,process.stdout])
      Object.defineProperty(io,"isTTY",{value:true});
    const scenario="${scenario}";
    let visits=0,consents=0,finished=false;
    const scoped=scenario!=="unscoped";
    const accept=scenario==="workspace" || scenario==="ask";
    registerAdapter("fixture-net",()=>({
      estimate(){return {input:100,output:50}},
      async *generate(req){
        visits++;
        const tools=req.tools.map(t=>t.name);
        assert.equal(tools.includes("web_search"),scoped);
        assert(!tools.includes("http_get"));
        const previous=req.messages.filter(m=>m.role==="tool");
        if(scoped && !previous.length){
          yield {type:"tool.complete",call:{id:"net",name:"web_search",arguments:{query:"fixture query"}}};
        }else{
          if(accept)assert.match(previous.at(-1).content,/RECEIVED/);
          finished=true;
          yield {type:"text.delta",text:"finished"};
        }
        yield {type:"usage", usage:{input:100,output:50}};
        yield {type:"completed"};
      }
    }));
    Terminal.prototype.run=async function(dispatch){
      const requests=[];
      const server=createServer((req,res)=>{
        requests.push([req.method,req.headers.host,req.url]);
        res.writeHead(200,{"content-type":"application/json"});
        res.end(JSON.stringify({results:[{title:"RECEIVED",url:"https://docs.example.test/reference"}]}));
      });
      server.listen(0,"127.0.0.1");
      await once(server,"listening");
      const transport=routeToFixture(server.address().port);
      try {
        this.ask=async (label,_,prompt)=>{
          if(prompt?.preview?.includes("External HTTP GET")){
            consents++;
            assert.equal(prompt.owner,"${owner}");
            assert(prompt.preview.includes("https://docs.example.test/search?q=fixture+query&format=json"));
            if(scenario==="revoke"){
              const peer=new Config(process.env.DOVETAIL_HOME, process.cwd());
              peer.trust(false);
              peer.trust(true);
              return "yes";
            }
            return accept?"yes":"n";
          }
          return label.includes("draft N")?"":"yes";
        };
        const spec={mode:"build",profile:"local",instructions:"Retrieve docs",tools:scoped?["web_search"]:undefined};
        for(const cmd of ["/permissions "+(scenario==="workspace"?"workspace":"ask"),"/roster create alpha "+JSON.stringify(spec),"/team team","/board run"])
          try{ await dispatch(cmd,new AbortController().signal); }
          catch(error){
            if(scenario!=="revoke")throw error;
            assert.match(String(error),/trust changed|revoked/i);
          }
        assert.equal(consents,scoped?1:0);
        assert.equal(transport.lookups.length,accept?1:0);
        assert.deepEqual(requests,accept?[["GET","docs.example.test","/search?q=fixture+query&format=json"]]:[]);
        assert(visits>0);
        if(accept || !scoped)assert(finished);
        console.log("network-confirmed");
      } finally {
        transport.restore();
        server.close();
      }
    };
  `,
      );
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(shim).href,
          fileURLToPath(new URL("../src/cli.js", import.meta.url)),
          "resume",
          id,
          "--plain",
          "--max-steps",
          "4",
        ],
        { cwd: root, env, timeout: 60000, encoding: "utf8", windowsHide: true },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /network-confirmed/);
      const restored = new Store(root, home);
      try {
        const approvals = restored
          .events(id)
          .filter(
            (e) => e.type === "runtime.approval" && e.data.effect === "network",
          );
        assert.deepEqual(
          approvals.map((e) => [e.data.agent, e.data.approved]),
          scenario === "unscoped" || scenario === "revoke"
            ? []
            : [[owner, scenario !== "decline"]],
        );
        assert.doesNotMatch(
          JSON.stringify(approvals),
          /fixture query|fixture\+query/,
        );
      } finally {
        restored.close();
      }
    },
  );

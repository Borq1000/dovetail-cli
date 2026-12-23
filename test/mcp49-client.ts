// A clean client process, with no inherited in-memory links, approvals or locks.
import assert from "node:assert/strict";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { Mcp } from "../src/mcp/index.js";

const [, , root, home, session, operationId, command] = process.argv;
const config = new Config(home, root);
const db = new Store(root, home);
let approvals = 0;
const mcp = new Mcp(home, async () => ++approvals <= 2, { project: root });
try {
  assert.equal(db.resume(session).readOnly, false);
  const pending = db.unknown(session);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].operationId, operationId);
  assert.equal(pending[0].status, "unknown");
  const call = { id: "retry", name: "mcp_lab__increment", arguments: {} };
  assert.equal(pending[0].args.name, call.name);
  const signal = AbortSignal.timeout(30000);
  await mcp.command(command + " lab", signal);
  assert.equal(approvals, 2);
  assert(mcp.tools.some((tool) => tool.name === call.name));
  const broker = new Broker(config, db, session, async () => true, "workspace");
  broker.extension = mcp;
  await assert.rejects(broker.execute(call, "build", signal), (error) => {
    assert.match(String(error), /effect is unknown/);
    assert.ok(String(error).includes(operationId));
    return true;
  });
  assert.deepEqual(db.unknown(session), pending);
} finally {
  await mcp.close();
  db.close();
}

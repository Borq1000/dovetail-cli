"""F107. Two real Windows CLI sessions sharing one disposable Dovetail home."""
from contextlib import ExitStack
import _winapi
import json
import unittest

from a16_conpty import CLI, NODE, QUESTION, Terminal
from acceptance_conpty import project


SERVER = """
require("node:fs").writeFileSync("lab.pid", String(process.pid));
setTimeout(() => process.exit(), 90000).unref();
require("node:readline").createInterface({input: process.stdin}).on("line", (line) => {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ?
    {protocolVersion: params.protocolVersion, serverInfo: {name: "lab", version: "1"},
     capabilities: {tools: {}}} :
    {tools: [{name: "echo", inputSchema: {type: "object"}}]};
  console.log(JSON.stringify({jsonrpc: "2.0", id, result}));
});
"""


class Lifecycle(unittest.TestCase):
    def connect(self, terminal):
        self.assertIn("UNISOLATED", terminal.send("/mcp connect lab", QUESTION))
        self.assertIn("Enable untrusted", terminal.send("y", QUESTION))
        self.assertIn("mcp_lab__echo", terminal.send("y"))
        self.assertIn("mcp_lab__echo", terminal.send("/mcp tools lab"))

    def test_external_disable(self):
        with project([]) as (root, home, env, requests, rpc, _), ExitStack() as stack:
            env.pop("DOVETAIL_SANDBOX_IMAGE", None)
            script = home / "lab.cjs"
            script.write_text(SERVER, encoding="utf-8")
            server = {"command": NODE, "args": [str(script)], "disabled": False}
            (home / "mcp.json").write_text(json.dumps({
                "version": 1, "servers": {"lab": server}
            }), encoding="utf-8")

            def start():
                terminal = Terminal([NODE, CLI, "--plain"], root, env)
                stack.callback(terminal.proc.close, force=True)
                terminal.expect()
                terminal.send("/build")
                return terminal

            one, two = start(), start()
            self.connect(one)
            pid = int((home / "lab.pid").read_text())
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
            stack.callback(_winapi.CloseHandle, handle)
            self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_TIMEOUT)
            self.assertIn("MCP disable lab", two.send("/mcp disable lab"))
            self.assertEqual(_winapi.WaitForSingleObject(handle, 10000), _winapi.WAIT_OBJECT_0)
            self.assertIn("[]", one.send("/mcp tools lab"))
            two.finish()
            restarted = start()
            self.assertIn("disabled", restarted.send("/mcp connect lab"))
            self.assertIn("MCP enable lab", restarted.send("/mcp enable lab"))
            self.assertIn("[]", one.send("/mcp tools lab"))
            self.connect(one)
            self.assertNotEqual(int((home / "lab.pid").read_text()), pid)
            self.assertIn("Disconnected lab", one.send("/mcp disconnect lab"))
            self.assertIn("[]", one.send("/mcp tools"))
            restarted.finish()
            one.finish()
            self.assertEqual((requests, rpc), ([], []))


if __name__ == "__main__":
    unittest.main()

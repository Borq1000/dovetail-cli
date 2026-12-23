"""F215 F218 F221. Requires Windows, pywinpty and the built CLI. No provider."""

from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

from a16_conpty import CLI, NODE, QUESTION, ROOT, Terminal


SEED = r"""
import {Config} from "./dist/src/config.js";
import {Store} from "./dist/src/store/index.js";
import {Team} from "./dist/src/runtime/team.js";
import {FileTools} from "./dist/src/tools/index.js";
import {sha} from "./dist/src/tools/files.js";
import {workspaceKey} from "./dist/src/security/workspace.js";
import {join} from "node:path";
import {writeFileSync} from "node:fs";
const [root, home, label] = process.argv.slice(1);
new Config(home, root).trust(true);
const db = new Store(root, home);
const {id} = db.create("demo");
db.append(id, "message.user", {content: "base_" + label});
db.append(id, "budget", {currency: "USD", maxCost: 1});
const usage = {input: 3, output: 4};
const key = db.reserve(id, "demo", usage, {currency: "USD", input: 1, output: 2});
db.settle(key, usage);
writeFileSync(join(root, "marker.txt"), "initial_" + label);
const files = new FileTools(root, home, id);
files.read("read_file", {path: "marker.txt"});
files.prepare("replace_text", {path: "marker.txt", old: "initial_", new: "edited_"}).apply();
files.checkpoint();
const fork = db.fork(id).id;
const {seq} = db.append(id, "message.assistant", {content: "through_" + label});
db.append(id, "message.user", {content: "forgetOnly_" + label});
const team = new Team(db, id);
team.start("left", "demo", "author", "fixture", new AbortController().signal);
team.send("left", "pending_" + label, "user", "hold");
db.begin(id, "uncertain_" + label, {name: "run_process", spec: {argv: ["never-run"]}});
const archive = db.create("demo").id;
db.append(archive, "message.user", {content: "archived_" + label});
db.archive(archive, true);
db.create("demo");
db.close();
const path = join(home, "patches", sha(workspaceKey(home, root)));
console.log(JSON.stringify({id, seq, fork, archive, path, source: sha(id), copy: sha(fork)}));
"""


@contextmanager
def visit(project, env, *args):
    term = Terminal([NODE, CLI, "--plain", *args], project, env)
    try:
        yield term, term.expect()
        term.finish()
    finally:
        term.proc.close(force=True)


def decode(text, start):
    return json.JSONDecoder().raw_decode(text[text.index(start):])[0]


class History(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="dt history ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "state"
        self.home.mkdir()
        self.env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
                    if k in os.environ}
        self.env.update(DOVETAIL_HOME=str(self.home), TEMP=tmp.name, TMP=tmp.name,
                        GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
        self.data = {}
        for label in ("one", "two"):
            project = Path(tmp.name) / label
            project.mkdir()
            result = subprocess.check_output(
                [NODE, "--input-type=module", "-e", SEED, str(project), str(self.home), label],
                cwd=ROOT, env=self.env, text=True, encoding="utf-8", timeout=40,
            )
            self.data[label] = dict(json.loads(result), project=project)
        uri = (self.home / "history.sqlite").as_uri() + "?mode=ro"
        self.db = self.enterContext(closing(sqlite3.connect(uri, uri=True)))

    def journal(self, sid):
        return [
            dict(seq=seq, time=time, role=role, text=json.loads(data)["content"], rewindable=True)
            for seq, time, role, data in self.db.execute(
                "SELECT seq,time,type,data FROM events WHERE session=? "
                "AND type IN ('message.user','message.assistant') ORDER BY seq", (sid,)
            )
        ]

    def check_resume(self, result, label, sid):
        item = self.data[label]
        start = result.rindex("{", 0, result.index('"root":'))
        status = json.JSONDecoder().raw_decode(result[start:])[0]
        self.assertEqual(Path(status["root"]), item["project"])
        self.assertEqual(status["session"]["id"], sid)
        if sid != item["archive"]:
            self.assertEqual(status["budget"]["spentMicros"], 11)
        for msg in self.journal(sid):
            self.assertIn(msg["text"], result)
        return status

    def history(self, term, sid):
        result = decode(term.send("/history"), "[")
        self.assertEqual(result, self.journal(sid))
        return result

    def test_two_projects(self):
        for label, other in (("one", "two"), ("two", "one")):
            item = self.data[label]
            project, sid, archive = item["project"], item["id"], item["archive"]
            original = self.journal(sid)
            for args in (("resume",), ("resume", "--last"), ("resume", archive)):
                expected = archive if len(args) == 2 and args[1] == archive else sid
                with visit(project, self.env, *args) as (term, boot):
                    self.check_resume(boot, label, expected)
                    self.history(term, expected)
            with visit(project, self.env) as (term, _):
                for cmd, expected in (("/resume", sid), ("/resume " + archive, archive),
                                      ("/last", sid), ("/resume " + sid, sid)):
                    self.check_resume(term.send(cmd), label, expected)
                    self.history(term, expected)
                before = decode(term.send("/status"), "{")
                self.assertEqual(before["unknown"][0]["operationId"], "uncertain_" + label)
                self.assertIn("No matching session", term.send("/resume " + self.data[other]["id"]))
                self.assertEqual(before, decode(term.send("/status"), "{"))
                self.assertEqual(self.history(term, sid), original)
                self.assertIn("unknown", term.send("/rewind " + str(item["seq"])))
                self.assertEqual(before, decode(term.send("/status"), "{"))
                self.assertEqual((project / "marker.txt").read_text(), "edited_" + label)
        second = self.data["two"]
        second_history = self.journal(second["id"])
        self.forget_and_rewind()
        with visit(second["project"], self.env, "resume") as (term, boot):
            self.assertIn("uncertain_two", boot)
            self.check_resume(boot, "two", second["id"])
            self.assertEqual(self.history(term, second["id"]), second_history)
            self.assertIn("pending_two", term.send("/mail"))
            self.assertEqual((second["project"] / "marker.txt").read_text(), "edited_two")
            term.send("/mail cancel hold@left")
            self.reconcile_and_rewind(term, "two")
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM sessions WHERE owner IS NOT NULL").fetchone(), (0,))

    def reconcile_and_rewind(self, term, label):
        item = self.data[label]
        sid = item["id"]
        original = self.journal(sid)
        self.assertIn("uncertain_" + label, term.send("/continue", QUESTION))
        term.send("y", QUESTION)
        term.send("checked locally")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM ops WHERE session=? AND finished IS NULL",
                                         (sid,)).fetchone(), (0,))
        rewind = "/rewind " + str(item["seq"])
        self.assertIn("through_" + label, term.send(rewind, QUESTION))
        term.send("n")
        self.assertEqual(self.history(term, sid), original)
        term.send(rewind, QUESTION)
        result = term.send("y")
        branch = decode(result, "{")["session"]["id"]
        status = self.check_resume(result, label, branch)
        self.assertEqual(status["session"]["parent"], sid)
        self.assertEqual([msg["text"] for msg in self.history(term, branch)],
                         ["base_" + label, "through_" + label])
        self.assertEqual(self.journal(sid), original)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM ops WHERE session=?", (branch,)).fetchone(), (0,))
        self.assertEqual((item["project"] / "marker.txt").read_text(), "edited_" + label)
        self.check_resume(term.send("/resume " + sid), label, sid)
        return branch

    def forget_and_rewind(self):
        item = self.data["one"]
        project, sid = item["project"], item["id"]
        path = Path(item["path"])
        original = self.journal(sid)
        with visit(project, self.env, "resume", sid) as (term, _):
            for reason in ("Unconfirmed instructions", "Reconcile unknown operations"):
                preview = term.send("/forget", QUESTION)
                self.assertIn(sid, preview)
                self.assertIn("uncertain_one", preview)
                self.assertIn(reason, term.send("y"))
                self.assertEqual(self.history(term, sid), original)
                if reason.startswith("Unconfirmed"):
                    self.assertIn("hold@left", term.send("/mail"))
                    term.send("/mail cancel hold@left")
                    self.assertIn("[]", term.send("/mail"))
            branch = self.reconcile_and_rewind(term, "one")
            term.send("/forget", QUESTION)
            term.send("n")
            self.assertIn("forgetOnly_one", term.send("/history forgetOnly_one"))
            term.send("/forget", QUESTION)
            self.assertNotIn(sid, term.send("y"))
            # Recall past the old /forget command, then prove the editor still starts empty.
            self.check_empty_recall(term, sid)
            self.assertFalse(self.journal(sid))
            self.assertFalse((path / item["source"]).exists())
            self.assertTrue((path / item["copy"] / "history.json").is_file())
        with visit(project, self.env, "resume", item["fork"]) as (term, boot):
            self.check_resume(boot, "one", item["fork"])
            self.check_empty_recall(term, sid)
            self.assertIn("No matching session", term.send("/resume " + sid))
            self.assertEqual(decode(term.send("/sessions forgetOnly_one"), "["), [])
            self.assertNotIn("forgetOnly_one", str(self.history(term, item["fork"])))
            diff = term.send("/diff")
            self.assertIn("initial_one", diff)
            self.assertIn("edited_one", diff)
            self.check_resume(term.send("/resume " + branch), "one", branch)
            self.assertEqual((project / "marker.txt").read_text(), "edited_one")
        self.assertEqual(self.db.execute("SELECT count(*),sum(cost) FROM ledger").fetchone(), (2, 22))

    def check_empty_recall(self, term, deleted):
        term.proc.write("\x1b[A" * 4 + "/status")
        recalled = term.expect("/status")
        self.assertNotIn("forgetOnly_one", recalled)
        self.assertNotIn("/forget", recalled)
        term.proc.write("\r")
        self.assertNotEqual(decode(term.expect(), "{")["session"]["id"], deleted)

    def test_project_consent_does_not_cover_a_new_session(self):
        project = self.home.parent / "third"
        project.mkdir()
        subprocess.check_output([NODE, CLI, "trust", "--root", str(project)],
                                cwd=project, env=self.env, timeout=30)
        with visit(project, self.env) as (first, _):
            preview = first.send("/forget --project", QUESTION)
            with visit(project, self.env) as (second, _):
                sid = decode(second.send("/status"), "{")["session"]["id"]
                self.assertNotIn(sid, preview)
                self.assertIn("new-session", second.send("/rename new-session"))
            self.assertIn("changed", first.send("y"))
            self.assertIn(sid, first.send("/sessions new-session"))
            self.assertIn(sid, first.send("/forget --project", QUESTION))
            self.assertIn('"trusted": false', first.send("y"))
            self.assertEqual(decode(first.send("/sessions new-session"), "["), [])
            self.assertIn("No matching session", first.send("/resume " + sid))
        for item in self.data.values():
            self.assertEqual(len(self.journal(item["id"])), 3)


if __name__ == "__main__":
    unittest.main()

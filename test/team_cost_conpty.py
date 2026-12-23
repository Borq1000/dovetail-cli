"""F023/F024: real Windows CLI, local parallel generation, SQLite and resume."""

from contextlib import closing, ExitStack
from decimal import Decimal, ROUND_CEILING
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading

from a16_conpty import Terminal, CLI, NODE


def micros(tariff, usage, hold=False):
    if not tariff:
        return None
    regular, cached, write, output = (
        Decimal(str(tariff[k])) for k in ("input", "cached", "cacheWrite", "output")
    )
    read_count, write_count = usage.get("cached", 0), usage.get("cacheWrite", 0)
    if hold:
        regular = max(regular, cached, write)
    # Reasoning is part of output. Round once per request, before summation.
    amount = ((usage["input"] - read_count - write_count) * regular
              + read_count * cached + write_count * write + usage["output"] * output)
    return int(amount.to_integral_value(rounding=ROUND_CEILING))


def money(amount, tariff):
    if amount is None:
        return "?"
    return f"≈{Decimal(amount) / 1000000:.6f} {tariff['currency']}"


def scenario(tmp, stack, tariffs, replies):
    root, home = tmp / "repo", tmp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    (root / "trace.txt").write_text("only-a-local-fixture", encoding="utf-8")
    requests = {model: [] for model in replies}
    starts = {model: threading.Event() for model in replies}
    release = threading.Event()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            model = packet["model"]
            assert self.path == f"/{model}/chat/completions"
            assert self.headers.get("Authorization") is None
            index = len(requests[model])
            requests[model].append(packet)
            if not index:
                starts[model].set()
                assert release.wait(50)
            usage = replies[model][index]
            message = {"role": "assistant", "content": "DONE_" + model}
            if index + 1 < len(replies[model]):
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"type": "function", "id": "read_" + model,
                     "function": {"name": "read_file", "arguments": '{"path":"trace.txt"}'}}
                ]}
            answer = {"choices": [{"message": message,
                                   "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}]}
            if usage is not None:
                answer["usage"] = {
                    "prompt_tokens": usage["input"], "completion_tokens": usage["output"],
                    "prompt_tokens_details": {k: usage[v] for k, v in
                                              [("cached_tokens", "cached"), ("cache_write_tokens", "cacheWrite")]
                                              if v in usage},
                    "completion_tokens_details": ({"reasoning_tokens": usage["reasoning"]}
                                                  if "reasoning" in usage else {}),
                }
            response = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    profiles = {model: {
        "provider": "custom", "model": model, "protocol": "chat-completions",
        "baseURL": f"http://127.0.0.1:{server.server_port}/{model}",
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
        **({"tariff": tariff} if tariff else {}),
    } for model, tariff in tariffs.items()}
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": next(iter(profiles)), "profiles": profiles
    }), encoding="utf-8")

    def launch(*args):
        term = Terminal([NODE, CLI, *args], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        return term

    term = launch("--mode", "build", "--permissions", "workspace", "--max-steps", "4")
    stack.callback(release.set)
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.send("/build", '"mode": "build"')
    term.send("/permissions workspace", '"permission": "workspace"')
    term.send("/compare " + ",".join(replies) + " Inspect trace.txt", "y/N")
    term.enter("y")
    assert all(event.wait(15) for event in starts.values()), "workers did not overlap"
    uri = (home / "history.sqlite").as_uri() + "?mode=ro"
    db = stack.enter_context(closing(sqlite3.connect(uri, uri=True)))
    db.row_factory = sqlite3.Row
    session, = db.execute("SELECT DISTINCT session FROM ledger").fetchall()
    session = session[0]

    def dashboard(phase):
        pending = phase == "waiting"
        term.proc.write("\x1b[17~")
        for i, (model, reports) in enumerate(replies.items()):
            if i:
                term.proc.write("\x1b[B")
            tariff = tariffs[model]
            rows = db.execute("SELECT * FROM ledger WHERE session=? AND profile=? ORDER BY rowid",
                              (session, model)).fetchall()
            assert len(rows) == len(requests[model]) == (1 if pending else len(reports))
            meta = json.loads(rows[0]["meta"])
            worker = meta["agentId"]
            event = db.execute(
                """SELECT data FROM events WHERE session=? AND type='runtime.metrics'
                   AND json_extract(data,'$.id')=? ORDER BY seq DESC LIMIT 1""", (session, worker)
            ).fetchone()
            entry = json.loads(event[0])
            metrics = entry["metrics"]
            assert metrics["model"] == model and metrics["requests"] == len(rows)
            term.expect(f"{worker} · {model} / {model}")
            # Selection changes repaint only differing rows. Open the full
            # card to inspect fields even when their text is identical.
            term.proc.write("\x1b[C")
            term.expect("· card ·")
            panel = term.expect("← назад")
            assert f"{worker} · {model} / {model}" in panel, panel
            term.proc.write("\x1b[D")
            term.expect("Esc назад")
            spent, held, open_count = 0, 0, 0
            for idx, row in enumerate(rows):
                record = json.loads(row["meta"])
                assert (record["agentId"], record["attemptId"]) == (worker, entry["attempt"])
                assert row["currency"] == (tariff or {}).get("currency")
                estimate = json.loads(row["estimate"])
                assert estimate["input"] > 0 and estimate["output"] == 4096
                assert row["reserved"] == micros(tariff, estimate, hold=True)
                if pending or reports[idx] is None:
                    assert row["finished"] is row["actual"] is row["cost"] is None
                    held += row["reserved"] or 0
                    open_count += 1
                else:
                    assert row["finished"] is not None and json.loads(row["actual"]) == reports[idx]
                    assert row["cost"] == micros(tariff, reports[idx])
                    spent += row["cost"] or 0
            if open_count:
                expected = "Резерв " + money(held if tariff else None, tariff)
                assert expected in panel, (expected, panel)
            else:
                assert "Резерв " not in panel, panel
            if pending:
                assert "1 API · ? · ?" in panel and "input" not in metrics, panel
                print(phase, model, "held", money(held if tariff else None, tariff))
                continue
            known = [r for r in reports if r is not None]
            for key in ("input", "output", "cached", "cacheWrite", "reasoning"):
                values = known if key in ("input", "output") else reports
                expected = (sum(r[key] for r in values)
                            if values and all(r and key in r for r in values) else None)
                assert metrics.get(key) == expected, (metrics, key, expected)
            cost = spent if tariff and known else None
            assert metrics.get("costMicros") == cost
            tokens = f"{metrics['input']}↑ {metrics['output']}↓" if known else "?"
            token_label = tokens + (" + ?" if known and open_count else "")
            cost_label = money(cost, tariff) + (" + ?" if cost is not None and open_count else "")
            expected = f"{len(rows)} API · {token_label} · {cost_label}"
            assert expected in panel, (expected, panel)
            if cost is None:
                assert "≈0.000000" not in panel
            read, write, reasoning = ("?" if metrics.get(k) is None else metrics[k]
                                      for k in ("cached", "cacheWrite", "reasoning"))
            assert f"Кэш {read} · запись {write} · рассуждения {reasoning}" in panel, panel
            print(phase, model, tokens, read, write, reasoning, money(cost, tariff), "open", open_count)
        term.proc.write("\x1b[17~")

    dashboard("waiting")
    term.expect("all ›")
    release.set()
    term.expect("Номера совместимых")
    term.proc.write("\r")
    term.expect("No patch applied")
    term.expect("›")
    dashboard("done")
    term.finish()
    term = launch("resume", session)
    dashboard("restored")
    if "absent" in replies:
        charge, = db.execute("SELECT id FROM ledger WHERE session=? AND profile='absent'",
                             (session,)).fetchone()
        term.expect("›")
        term.send(f"/cost reconcile {charge} 101 10 1 1 0", "Источник подтверждения")
        term.send("synthetic-statement", "y/N")
        term.send("y", '"costMicros": 281')
        term.expect("›")
        actual, cost, finished = db.execute("SELECT actual,cost,finished FROM ledger WHERE id=?",
                                            (charge,)).fetchone()
        assert json.loads(actual) == dict(input=101, output=10, cached=1, reasoning=1, cacheWrite=0)
        assert cost == 281 and finished is not None
        term.proc.write("\x1b[17~")
        term.expect("absent / absent")
        panel = term.expect("Esc назад")
        assert "101↑ 10↓ · ≈0.000281 EUR" in panel and "Резерв " not in panel, panel
        assert "Кэш 1 · запись 0 · рассуждения 1" in panel, panel
        term.proc.write("\x1b[17~")
        print("reconciled absent", cost, "EUR micros")
    term.finish()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    eur = dict(currency="EUR", input=2, cached=0.5, cacheWrite=2.5, output=8)
    usd = dict(currency="USD", input=1.125, cached=0.25, cacheWrite=1.6, output=7.25)
    for prices, reports in [
        ({"west": eur, "east": usd}, {
            "west": [dict(input=10000, output=1000, cached=4000, cacheWrite=0, reasoning=300),
                     dict(input=501, output=33, cached=2, cacheWrite=3, reasoning=11)],
            "east": [dict(input=601, output=55, cached=17, cacheWrite=25, reasoning=22),
                     dict(input=1107, output=45, cached=10, cacheWrite=2, reasoning=0)],
        }),
        ({"free": eur, "missing": None}, {
            "free": [dict(input=0, output=0, cached=0, cacheWrite=0, reasoning=0)],
            "missing": [dict(input=37, output=2, cached=0)],
        }),
        ({"absent": eur, "partial": usd}, {
            "absent": [None],
            "partial": [dict(input=82, output=19, cached=12, cacheWrite=3, reasoning=8), None],
        }),
    ]:
        with tempfile.TemporaryDirectory(prefix="dt-cost-") as directory, ExitStack() as stack:
            scenario(Path(directory), stack, prices, reports)
    print("PASS F023 F024 ConPTY")

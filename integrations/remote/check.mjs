import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { verify } from "./client.mjs";

const [credentials, port, revision] = process.argv.slice(2);
if (
  !process.stdin.isTTY ||
  !process.stdout.isTTY ||
  process.argv.length !== 5
) {
  console.error(
    "Interactive terminal required: node check.mjs CREDENTIAL_DIR PORT REVISION",
  );
  process.exitCode = 2;
} else {
  const id = randomUUID();
  const abort = new AbortController();
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  terminal.on("SIGINT", () => abort.abort());
  terminal.on("close", () => abort.abort());
  try {
    const result = await verify({
      credentials,
      id,
      port: Number(port),
      revision,
      signal: abort.signal,
      async consent(scope) {
        console.log(JSON.stringify(scope, null, 2));
        const answer = await terminal.question(
          "Передать идентификатор запроса и отпечаток снимка этому исполнителю и запустить проверку Node.js в Docker? [y/N] ",
          { signal: abort.signal },
        );
        return /^(да|yes|y)$/i.test(answer.trim());
      },
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "passed" ? 0 : 1;
  } catch {
    console.error(
      "Нет подтверждённого результата. Перед повтором сверьте журнал исполнителя по ID " +
        id,
    );
    process.exitCode = 2;
  } finally {
    terminal.close();
  }
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { safePath } from "../security/path.js";
import { workspaceIdentity } from "../security/workspace.js";

/** Bind approval to the existing directory and publish only a complete file. */
export function prepareExport(root: string, arg: string) {
  const path = safePath(root, arg, true);
  const parent = dirname(path);
  const identity = workspaceIdentity(parent);
  function checkPath() {
    if (
      safePath(root, arg, true) !== path ||
      workspaceIdentity(parent) !== identity
    )
      throw Error("Export directory changed during approval");
  }
  function publish(text: string, authorize: () => void) {
    authorize();
    checkPath();
    if (fs.existsSync(path)) throw Error("Export destination already exists");
    const tmp = join(parent, ".dovetail-export-" + randomUUID() + ".tmp");
    const fd = fs.openSync(tmp, "wx", 0o600);
    let opened: fs.BigIntStats | undefined;
    function stage() {
      const current = fs.lstatSync(tmp, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (
        opened?.ino &&
        current?.isFile() &&
        current.ino === opened.ino &&
        (process.platform === "win32" || current.dev === opened.dev)
      )
        return current;
    }
    try {
      try {
        opened = fs.fstatSync(fd, { bigint: true });
        checkPath();
        if (stage()?.nlink !== 1n) throw Error("Export staging file changed");
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      authorize();
      checkPath();
      const current = stage();
      if (
        current?.nlink !== 1n ||
        current.size !== BigInt(Buffer.byteLength(text))
      )
        throw Error("Export staging file changed");
      // Unlike rename, link fails if another writer won the destination.
      fs.linkSync(tmp, path);
    } finally {
      if (workspaceIdentity(parent) === identity && stage()) fs.unlinkSync(tmp);
    }
  }
  return { path, publish };
}

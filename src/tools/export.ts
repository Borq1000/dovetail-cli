import { createHash, randomUUID } from "node:crypto";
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
    const fd = fs.openSync(tmp, "wx+", 0o600);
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
        authorize();
        checkPath();
        const current = stage();
        const bytes = Buffer.byteLength(text);
        if (current?.nlink !== 1n || current.size !== BigInt(bytes))
          throw Error("Export staging file changed");
        // Verify the exact bytes using the still-open original descriptor.
        // Size and inode alone cannot detect an in-place replacement.
        const hash = createHash("sha256");
        const block = Buffer.allocUnsafe(Math.min(bytes, 65536));
        for (let offset = 0; offset < bytes;) {
          const n = fs.readSync(
            fd,
            block,
            0,
            Math.min(block.length, bytes - offset),
            offset,
          );
          if (!n) throw Error("Export staging file changed");
          hash.update(block.subarray(0, n));
          offset += n;
        }
        const final = stage();
        if (
          hash.digest("hex") !==
            createHash("sha256").update(text).digest("hex") ||
          final?.nlink !== 1n ||
          final.size !== BigInt(bytes) ||
          final.mtimeNs !== current.mtimeNs
        )
          throw Error("Export staging file changed");
        checkPath();
        // Unlike rename, link fails if another writer won the destination.
        fs.linkSync(tmp, path);
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      if (workspaceIdentity(parent) === identity && stage()) fs.unlinkSync(tmp);
    }
  }
  return { path, publish };
}

import {
  lstatSync,
  realpathSync,
  readFileSync,
  openSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { relative, resolve, isAbsolute, sep, join, basename, posix } from "node:path";
import ignore from "ignore";

const secretName =
  /^(?:\.env.*|\.git|\.dovetail.*|\.ssh|\.gnupg|\.aws|\.kube|\.npmrc|\.pypirc|\.netrc|_netrc|\.docker|\.password-store|id_(?:rsa|dsa|ecdsa|ed25519).*|(?:access[_-]?tokens?|secrets?|credentials?|auth|service[_-]?account|private[_-]?key)(?:[._-].*)?|.*\.(?:pem|p12|pfx|key|keystore|jks|kdbx|ppk))$/i;
export function sensitive(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .some((s) => secretName.test(s.replace(/[ .]+$/, "")));
}

export function redact(text: string): string {
  return maskSecrets(text, () => "[redacted]");
}

// For code navigation, preserve UTF-16 offsets when that produces the same
// public text. Ambiguous changes (controls, nested matches, etc.) fail closed.
export function maskedSource(text: string) {
  const clean = redact(text);
  if (text === clean) return { text: clean };
  const masked = maskSecrets(text, (s) => s.replace(/[^\n]/g, "*"));
  if (masked.length === text.length && redact(masked) === clean)
    return { text: clean, code: masked };
  return { text: clean, unsupportedPositions: true };
}

function maskSecrets(text: string, mask: (value: string) => string): string {
  let clean = text.replace(
    /\x1b\[[\d;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value &&
      value.length >= 6 &&
      /key|token|password|secret|credential|auth|connection_string/i.test(key)
    )
      clean = clean.replaceAll(value, mask);
  }
  return clean
    .replace(
      /-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gi,
      mask,
    )
    .replace(
      /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+|xox[baprs]-[\w-]+)/g,
      mask,
    )
    .replace(
      /(\b(?:bearer|basic)\s+)[^\s,;"']+/gi,
      (match, key) => key + mask(match.slice(key.length)),
    )
    .replace(
      /((?<![\w-])[\w-]{0,80}(?:api[_-]?key|token|secret|authorization|password|passwd|credential)["']?\s*[:=]\s*)(?:"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*')/gi,
      (match, key) =>
        key +
        match.at(-1) +
        mask(match.slice(key.length + 1, -1)) +
        match.at(-1),
    )
    .replace(
      /((?<![\w-])[\w-]{0,80}(?:api[_-]?key|token|secret|authorization|password|passwd|credential)["']?\s*[:=]\s*["']?)(?!(?:bearer|basic)\s|\[redacted\])[^"'\s,;}\]]+/gi,
      (match, key) => key + mask(match.slice(key.length)),
    )
    .replace(
      /(\b\w{1,32}:\/\/)[^/\s@]+@/g,
      (match, key) => key + mask(match.slice(key.length, -1)) + "@",
    );
}

const forbidden = () =>
  new Error("Path outside allowed scope, ignored, linked or sensitive");
const lstat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
function within(root: string, path: string) {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw forbidden();
  return rel;
}
const win = process.platform === "win32";
export function checkFormat(p: string) {
  if (
    /^[\\/]{2}|[\x00-\x1f]|^[A-Za-z]:(?![\\/])/.test(p) ||
    p.replace(win ? /^[a-z]:/i : /^$/, "").includes(":")
  )
    throw forbidden();
  for (const s of p.split(/[\\/]/)) {
    if (s === "." || s === "..") continue;
    if (
      /[ .]$|^(?:con|nul|prn|aux|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i.test(
        s,
      ) ||
      (win && /~\d/.test(s))
    )
      throw forbidden();
  }
}

/** Open only the object that was inspected. Callers must still revalidate before a rename. */
export function readChecked(path: string, limit: number): Buffer {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > limit)
    throw forbidden();
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      (!win && before.dev !== opened.dev) ||
      before.ino !== opened.ino ||
      opened.nlink !== 1n ||
      opened.size > limit ||
      realpathSync.native(path) !== path
    )
      throw forbidden();
    const data = readFileSync(fd);
    if (data.length > limit) throw forbidden();
    return data;
  } finally {
    closeSync(fd);
  }
}

let rules:
  | { file: string; stamp: string; patterns: ReturnType<typeof ignore> }
  | undefined;
function ignored(root: string, rel: string, dir: boolean) {
  const file = join(root, ".dovetailignore");
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1n) throw forbidden();
  const stamp = [stat.ctimeNs, stat.mtimeNs, stat.ino, stat.size].join(":");
  if (rules?.file !== file || rules.stamp !== stamp) {
    rules = {
      file,
      stamp,
      patterns: ignore().add(readChecked(file, 128 * 1024).toString()),
    };
  }
  return rules.patterns.ignores(rel.split(sep).join("/") + (dir ? "/" : ""));
}
// A selected leaf may be inside a nested checkout or a bare repository
// without having a literal .git component anywhere in its own path.
export function checkTreeParents(root: string, path: string) {
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw forbidden();
  for (let parent = posix.dirname(path); ; parent = posix.dirname(parent)) {
    const dir = safePath(root, parent);
    const exists = (name: string) => !!lstat(join(dir, name));
    if (
      basename(dir).toLowerCase() === ".git" ||
      (parent !== "." && exists(".git")) ||
      (exists("HEAD") && exists("objects") && exists("refs"))
    )
      throw Error("Cannot snapshot Git metadata or cross a nested repository");
    if (parent === ".") return;
  }
}
export function safePath(
  root: string,
  path: string,
  write = false,
  directory = false,
): string {
  checkFormat(root);
  checkFormat(path);
  const base = resolve(root);
  const canonical = realpathSync.native(base);
  if (relative(base, canonical) !== "" || !lstatSync(base).isDirectory())
    throw forbidden();
  const rel = within(canonical, resolve(canonical, path));
  if (!rel) {
    if (write) throw forbidden();
    return canonical;
  }
  if (sensitive(rel)) throw forbidden();
  const state = process.env.DOVETAIL_HOME;
  if (state) {
    const r = relative(resolve(state), resolve(base, rel));
    if (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r))
      throw forbidden();
  }
  let current = canonical;
  const parts = rel.split(sep);
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstat(current);
    if (stat) {
      if (
        !stat.isDirectory() &&
        (!stat.isFile() || stat.nlink !== 1 || i + 1 !== parts.length)
      )
        throw forbidden();
      const actual = realpathSync.native(current);
      if (
        relative(current, actual) !== "" ||
        sensitive(within(canonical, actual))
      )
        throw forbidden();
      current = actual;
    }
    if (
      ignored(
        canonical,
        within(canonical, current),
        i + 1 < parts.length || directory || !!stat?.isDirectory(),
      )
    )
      throw forbidden();
  }
  return current;
}

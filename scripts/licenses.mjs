import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (...path) =>
  readFileSync(join(root, ...path), "utf8").replace(/\r\n/g, "\n");
const lock = JSON.parse(read("package-lock.json"));
const allowed = new Set([
  "Apache-2.0",
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
]);
const counts = {};
const entries = [];
for (const dir of Object.keys(lock.packages).sort()) {
  const pkg = lock.packages[dir];
  if (!dir || pkg.dev) continue;
  const installed = JSON.parse(read(dir, "package.json"));
  const name = dir.split("node_modules/").at(-1);
  assert.equal(installed.name, name, dir);
  assert.equal(installed.version, pkg.version, dir);
  assert.equal(installed.license, pkg.license, dir);
  assert(
    allowed.has(pkg.license),
    "Review license " + pkg.license + " in " + dir,
  );
  assert(pkg.integrity, "Missing lock integrity for " + name);
  const notices = readdirSync(join(root, dir), {
    recursive: true,
    withFileTypes: true,
  })
    .filter(
      (f) =>
        f.isFile() &&
        /^(licen[sc]e|copying|notice|copyright|thirdpartynotice(?:s|text))([._-]|$)/i.test(
          f.name,
        ),
    )
    .map((f) =>
      join(f.parentPath, f.name)
        .slice(join(root, dir).length + 1)
        .replaceAll("\\", "/"),
    )
    .filter((f) => !f.includes("node_modules/"))
    .sort();
  // npm omits this notice. Vendored from the gitHead published for saxes@6.0.0
  // https://github.com/lddubeau/saxes/blob/211fa0ebec9b628affc09219199639887174bfc3/LICENSE
  if (name === "saxes" && pkg.version === "6.0.0" && !notices.length)
    notices.push("saxes-6.0.0.txt");
  assert(notices.length, "Missing license for " + name);
  const text = notices
    .map((file) =>
      [
        file,
        (file === "saxes-6.0.0.txt"
          ? read("docs", "licenses", file)
          : read(dir, file)
        ).replace(/[ \t]+$/gm, "").trimEnd(),
      ].join("\n\n"),
    )
    .join("\n\n");
  assert(/copyright/i.test(text), "Review copyright for " + name);
  assert(
    /Apache License|permission is hereby granted|permission to use|redistribution and use/i.test(
      text,
    ),
    "Review notice for " + name,
  );
  entries.push(
    [
      "=".repeat(72),
      name + "@" + pkg.version + " (" + pkg.license + ")",
      dir,
      pkg.resolved,
      pkg.integrity,
      "",
      text,
    ].join("\n"),
  );
  counts[pkg.license] = (counts[pkg.license] ?? 0) + 1;
}
const output =
  [
    "Dovetail Code CLI — third-party notices",
    "",
    "Production dependency tree recorded in package-lock.json. Each installation",
    "path is listed separately. Development tools and the Node.js runtime are",
    "not bundled. To reproduce from source, run npm ci and node scripts/licenses.mjs.",
    "",
    entries.join("\n\n"),
  ].join("\n") + "\n";
if (process.argv.includes("--check")) {
  assert(
    read("THIRD_PARTY_NOTICES") === output,
    "Notices stale. Run node scripts/licenses.mjs",
  );
} else writeFileSync(join(root, "THIRD_PARTY_NOTICES"), output);
console.log(
  entries.length + " runtime dependency records, " + JSON.stringify(counts),
);

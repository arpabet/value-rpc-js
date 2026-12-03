#!/usr/bin/env node
// Sets one version on the root package and every published workspace
// package, and moves the workspaces' ranges on those packages to it, in each
// package.json and in package-lock.json.
//
//   npm run bump -- 0.6.0             (or: node scripts/bump-version.mjs 0.6.0)
//   npm run bump -- 0.6.0 --dry-run   prints the changes, writes nothing
//
// The root package.json and every workspace that is not "private" (today the
// three under packages/, the ones release.yaml publishes) take the version.
// A private workspace (the examples) keeps its own, and only its ranges on
// the bumped packages move: npm links a workspace only where the range takes
// its version, and ^0.5.0 does not take 0.6.0. A range keeps its operator
// (^, ~, = or none). Nothing is committed or tagged.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
// The grammar of semver.org.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
// A range that names one version, after ^, ~, = or nothing.
const ONE_VERSION = /^([\^~=]?)v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;
const USAGE = "usage: npm run bump -- <version> [--dry-run]    e.g. npm run bump -- 0.6.0";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(path) {
  const text = readFileSync(path, "utf8");
  return {
    file: relative(ROOT, path).split(sep).join("/"),
    path,
    text,
    data: JSON.parse(text),
    indent: /^([ \t]+)"/m.exec(text)?.[1] ?? "  ",
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

// As npm writes them: the file's own indent and line ending, a final newline.
function serialize({ data, indent, eol }) {
  return `${JSON.stringify(data, null, indent)}\n`.replaceAll("\n", eol);
}

// The workspace folders that hold a package.json, for patterns of the two
// forms this repository uses: "dir/*" and "dir".
function workspaceDirs(workspaces) {
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
  const dirs = new Set();
  for (const pattern of patterns) {
    const normalized = pattern.replace(/^\.\//, "").replace(/\/$/, "");
    const base = normalized.endsWith("/*") ? normalized.slice(0, -2) : normalized;
    if (/[*?!{}[\]]/.test(base)) fail(`bump: workspace pattern "${pattern}" is not supported; use "dir/*" or "dir"`);
    const candidates =
      base === normalized
        ? [base]
        : readdirSync(join(ROOT, base), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => `${base}/${entry.name}`)
            .sort();
    // A folder without package.json, such as examples/server (Go), is no workspace.
    for (const dir of candidates) if (existsSync(join(ROOT, dir, "package.json"))) dirs.add(dir);
  }
  return [...dirs];
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}
const positional = args.filter((arg) => !arg.startsWith("-"));
if (positional.length !== 1 || args.some((arg) => arg.startsWith("-") && arg !== "--dry-run")) fail(USAGE);
// `npm run bump 0.6.0 --dry-run`, without `--`, hands the flag to npm, which
// passes it on only as npm_config_dry_run.
const dryRun = args.includes("--dry-run") || process.env.npm_config_dry_run === "true";
// A leading "v", as in the tag v0.6.0, is dropped.
const version = positional[0].replace(/^v/, "");
if (!SEMVER.test(version)) {
  fail(`bump: "${positional[0]}" is not a version: major.minor.patch, with an optional -prerelease and +build`);
}

const root = readJson(join(ROOT, "package.json"));
const manifests = [
  { dir: "", doc: root },
  ...workspaceDirs(root.data.workspaces).map((dir) => ({ dir, doc: readJson(join(ROOT, dir, "package.json")) })),
];
const bumped = manifests.filter(({ dir, doc }) => dir === "" || doc.data.private !== true);
const names = new Set(bumped.map(({ doc }) => doc.data.name));
const changes = [];
const notes = [];

for (const { doc } of bumped) {
  if (doc.data.version === version) continue;
  changes.push([doc.file, "version", String(doc.data.version ?? "none"), version]);
  doc.data.version = version;
}

for (const { doc } of manifests) {
  for (const field of DEP_FIELDS) {
    for (const [name, range] of Object.entries(doc.data[field] ?? {})) {
      if (!names.has(name)) continue;
      const match = ONE_VERSION.exec(range);
      if (!match) {
        notes.push(`${doc.file}: ${field} ${name} "${range}" is left as is; check that it takes ${version}`);
        continue;
      }
      const next = match[1] + version;
      if (next === range) continue;
      changes.push([doc.file, `${field} ${name}`, range, next]);
      doc.data[field][name] = next;
    }
  }
}

// package-lock.json records each workspace's version and ranges as its
// package.json states them, and npm ci refuses a lockfile that disagrees.
const docs = manifests.map(({ doc }) => doc);
const lockPath = join(ROOT, "package-lock.json");
if (existsSync(lockPath)) {
  const lock = readJson(lockPath);
  const entries = lock.data.packages ?? {};
  if ("version" in lock.data) lock.data.version = root.data.version;
  for (const { dir, doc } of manifests) {
    const entry = entries[dir];
    if (!entry) {
      notes.push(`package-lock.json has no entry for ${dir || "the root"}; run npm install`);
      continue;
    }
    if (doc.data.version !== undefined) entry.version = doc.data.version;
    for (const field of DEP_FIELDS) {
      for (const name of names) {
        if (entry[field]?.[name] !== undefined && doc.data[field]?.[name] !== undefined) {
          entry[field][name] = doc.data[field][name];
        }
      }
    }
  }
  // A workspace package installed from the registry instead of linked: some
  // range did not take the local version before this run.
  for (const [key, entry] of Object.entries(entries)) {
    const name = key.split("node_modules/").at(-1);
    if (key.includes("node_modules/") && names.has(name) && !entry.link) {
      notes.push(`package-lock.json installs ${name}@${entry.version} from the registry at ${key}; run npm install to link the workspace`);
    }
  }
  docs.push(lock);
}

if (changes.length > 0) {
  const width = (column) => Math.max(...changes.map((row) => row[column].length));
  const [fileWidth, whatWidth] = [width(0), width(1)];
  for (const [file, what, from, to] of changes) {
    console.log(`${file.padEnd(fileWidth)}  ${what.padEnd(whatWidth)}  ${from} -> ${to}`);
  }
}
for (const note of notes) console.log(`note: ${note}`);

const pending = docs.filter((doc) => serialize(doc) !== doc.text);
const listed = pending.map((doc) => doc.file).join(", ");
if (pending.length === 0) {
  console.log(`Already at ${version}; nothing to write.`);
} else if (dryRun) {
  console.log(`Dry run; would write ${listed}`);
} else {
  for (const doc of pending) writeFileSync(doc.path, serialize(doc));
  console.log(`Wrote ${listed}`);
}

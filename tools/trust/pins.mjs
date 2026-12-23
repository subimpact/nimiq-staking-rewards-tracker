#!/usr/bin/env node
// pins step (written by trust-kit): no unpinned tools at run time. Fails on a tracked shell, JS, JSON, YAML or
// Makefile line with `npx [--yes|-y] <pkg>@latest`, and on `npx <tool>` with no version when <tool> is not a
// dependency of the nearest package.json. Existing hits live in tools/trust/allowlist-pins.json
// (entries { path, contains, reason, debt }); an entry that matches no line fails as stale. `npx <name>` with no
// version is not a hit when <name> is the name of a tracked package.json of the repo (the repo's own package in its
// help text or page copy; BRIEF-K4 item 8). `npx <own name>@latest` is still a hit.
//
//   node tools/trust/pins.mjs [--json] [--init-allowlist]
// Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

import { gitLs, isMain, lintFiles, readJsonOr, readTrust, result, ROOT, withoutEchoText, writeAtomic } from './lib.mjs';

export const ALLOW_REL = 'tools/trust/allowlist-pins.json';
const FILES = /(\.(sh|bash|zsh|js|mjs|cjs|ts|mts|cts|json|jsonc|ya?ml)$)|(^|\/)(Makefile|GNUmakefile|Dockerfile)$/;
const SKIP = /(^|\/)(node_modules|dist|\.astro|vendor)\/|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;
const NPX = 'npx';
const LATEST = 'latest';
const SHELL_OP = /^(\|\||&&|[;|&)])$/;
const FLAGS_WITH_VALUE = new Set(['-p', '--package', '--prefix', '-c', '--call', '--cache', '--registry']);

function deps(pkgFile) {
  const p = readJsonOr(pkgFile, {});
  return new Set(Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.optionalDependencies, ...p.peerDependencies }));
}

function nearestPkg(rel) {
  let d = posix.dirname(rel);
  for (;;) {
    const f = join(ROOT, d === '.' ? '' : d, 'package.json');
    if (existsSync(f)) return f;
    if (d === '.' || d === '' || d === '/') return null;
    d = posix.dirname(d);
  }
}

/** Parse every npx call on a line. Returns [{ tool, version, prefix }]. */
export function npxCalls(line) {
  const calls = [];
  // echo text is no call (K5 item 8a). BRIEF-K11 item 4: a shell operator (||, &&, ;, |, &, a closing bracket, the
  // line end) ends the command, so `$(command -v npx || echo /usr/bin/npx)` names npx and calls nothing; the operator
  // stays a token of its own.
  const tokens = withoutEchoText(line).replace(/(\|\||&&|[;|&)])/g, ' $1 ').replace(/["'`(]/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] !== NPX && !tokens[i].endsWith(`/${NPX}`)) continue;
    let prefix = null;
    let pkg = null;
    let j = i + 1;
    while (j < tokens.length && tokens[j].startsWith('-') && !SHELL_OP.test(tokens[j])) {
      const t = tokens[j];
      if (t.includes('=')) {
        const [k, v] = t.split('=');
        if (k === '--prefix') prefix = v;
        if (k === '--package') pkg = v;
      } else if (FLAGS_WITH_VALUE.has(t)) {
        if (t === '--prefix') prefix = tokens[j + 1];
        if (t === '-p' || t === '--package') pkg = tokens[j + 1];
        j += 1;
      }
      j += 1;
    }
    const spec = pkg ?? (SHELL_OP.test(tokens[j] ?? '') ? null : tokens[j]);
    // Only a real package spec counts (a JS identifier called npx, or prose, is not a call).
    if (!spec || !/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*-]+)?$/.test(spec)) continue;
    const at = spec.lastIndexOf('@');
    const tool = at > 0 ? spec.slice(0, at) : spec;
    const version = at > 0 ? spec.slice(at + 1) : null;
    calls.push({ tool, version, prefix });
  }
  return calls;
}

/** The names of the tracked package.json files of the repo (its own packages). */
export function ownPackages(root = ROOT, tracked = gitLs(root)) {
  const names = new Set();
  for (const rel of tracked) {
    if (posix.basename(rel) !== 'package.json' || SKIP.test(rel)) continue;
    let name = null;
    try {
      name = readJsonOr(join(root, rel), {})?.name;
    } catch {
      continue; // not valid JSON (a template or fixture file): it names no package
    }
    if (typeof name === 'string' && name) names.add(name);
  }
  return names;
}

/**
 * The declared JSON data files: trust.json deploy.dirty_ok entries that end in .json (a build stamp, a job's snapshot;
 * such as a public/timeline.json that holds commit titles). Data is no script. A package.json is never data.
 */
export function dataFiles(root = ROOT) {
  const list = readJsonOr(join(root, 'tools/trust/trust.json'), {})?.deploy?.dirty_ok;
  return new Set((Array.isArray(list) ? list : []).filter((p) => typeof p === 'string' && p.endsWith('.json') && posix.basename(p) !== 'package.json'));
}

/** Every hit: { file, line, text, kind, tool }. */
export function findHits(root = ROOT) {
  const hits = [];
  const tracked = gitLs(root);
  // BRIEF-K11 item 4 (B9 5): lint.ignore counts here too (lib.mjs lintFiles: the git index minus lint.ignore), so
  // third-party code that the owner left out is not scanned; the own package names still come from every tracked file.
  const scanned = lintFiles(readJsonOr(join(root, 'tools/trust/trust.json'), {}), root);
  hits.ignored = scanned.ignored.length;
  const data = dataFiles(root);
  let own = null;
  for (const rel of scanned.files) {
    if (data.has(rel)) continue;
    if (!FILES.test(rel) || SKIP.test(rel) || /^tools\/(trust|lint)\//.test(rel) || !existsSync(join(root, rel))) continue; // kit-owned files are checked in the kit
    let text;
    try {
      text = readFileSync(join(root, rel), 'utf8');
    } catch {
      continue;
    }
    if (!text.includes(NPX)) continue;
    text.split('\n').forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith('#') || t.startsWith('//')) return;
      for (const c of npxCalls(line)) {
        if (c.version === LATEST) hits.push({ file: rel, line: i + 1, text: t, kind: 'latest', tool: c.tool });
        else if (!c.version) {
          own ??= ownPackages(root, tracked);
          if (own.has(c.tool)) continue;
          const pkgFile = c.prefix ? join(root, c.prefix, 'package.json') : nearestPkg(rel);
          if (!pkgFile || !deps(pkgFile).has(c.tool)) hits.push({ file: rel, line: i + 1, text: t, kind: 'unpinned', tool: c.tool });
        }
      }
    });
  }
  return hits;
}

const what = (h) => (h.kind === 'latest'
  ? `${h.file}:${h.line} npx ${h.tool}@${LATEST}: pin the version (the repo devDependency version, else the fleet pin such as wrangler@4.176.0); @${LATEST} changes under you between runs`
  : `${h.file}:${h.line} npx ${h.tool} with no version, and ${h.tool} is not a dependency of the nearest package.json: pin it (npx ${h.tool}@<version>) or add it as a devDependency`);

export async function runStep() {
  const allow = readJsonOr(join(ROOT, ALLOW_REL), { entries: [] });
  const entries = allow.entries ?? [];
  const used = new Set();
  const notes = [...dataFiles()].map((p) => `note  pins: ${p} is a declared data file (deploy.dirty_ok): not scanned`);
  let open = 0;
  const hits = findHits();
  if (hits.ignored) notes.push(`note  pins: trust.json lint.ignore leaves out ${hits.ignored} tracked files: not scanned`);
  for (const h of hits) {
    const i = entries.findIndex((e) => e.path === h.file && h.text.includes(e.contains));
    if (i >= 0) {
      used.add(i);
      notes.push(`note  pins: allowlisted (${entries[i].debt ? 'debt' : 'allowed'}): ${what(h)}`);
      continue;
    }
    open += 1;
    notes.push(`pins: ${what(h)} (see trust-kit docs/RULES.md#pins)`);
  }
  let stale = 0;
  entries.forEach((e, i) => {
    if (!used.has(i)) {
      stale += 1;
      notes.push(`pins: stale allowlist entry ${e.path} "${e.contains}" matches no line: remove it from ${ALLOW_REL}`);
    }
  });
  return result(open === 0 && stale === 0, `${open} unpinned, ${used.size} allowlisted, ${stale} stale`, notes);
}

/** init: existing hits go into the allowlist as debt (an existing allowlist is kept). */
export function initAllowlist(root = ROOT) {
  const file = join(root, ALLOW_REL);
  if (existsSync(file)) return readJsonOr(file, { entries: [] });
  const entries = findHits(root).map((h) => ({ path: h.file, contains: h.text.slice(0, 160), reason: `found at trust-kit init (${h.kind})`, debt: 'pin it in the batch lane; allowlist only a line in a file the repo does not own' }));
  const body = { _doc: 'Lines that may keep an unpinned npx call. Each entry { path, contains, reason, debt }. An entry that matches no line fails as stale. Batch lanes pin the hits; only a line in a file the repo does not own stays here.', entries };
  writeAtomic(file, `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

if (isMain(import.meta)) {
  if (process.argv.includes('--init-allowlist')) {
    const b = initAllowlist();
    console.log(`pins: ${b.entries.length} existing hits in ${ALLOW_REL}`);
  } else {
    const r = await runStep({ trust: readTrust() });
    for (const n of r.notes) console.log(n);
    console.log(`pins: ${r.summary}`);
    process.exitCode = r.ok ? 0 : 1;
  }
}

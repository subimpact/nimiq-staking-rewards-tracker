#!/usr/bin/env node
// build-sources step (written by trust-kit, BRIEF-K8 item 8): a source file that the build needs must be in git, else a
// clean clone (a deploy clone, the hub, a new server) cannot build what the main tree builds (B7: a .gitignore line
// hid the main.go of a Go command, and only one server had the file). Node built-ins only.
//
// - Go: each `package main` file on disk (not a _test.go file) in a Go unit is tracked. Folders that Go skips
//   (vendor, testdata, names that start with "." or "_") and nested modules (their own go.mod) are left out.
// - Node: each local file that a package.json script of a unit names (`node build.mjs`, `tsx scripts/gen.ts`), each
//   entry of a bundler config (`input`, `entry`, `entryPoints` in vite, rollup or esbuild config files) and each
//   `<script src>` of a Vite index.html is tracked. Paths under build output folders are left out.
// The step starts in report mode (`init`); set steps.build-sources.mode to "block" when it is clean.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import { gitLs, isMain, readTrust, result, ROOT, run } from './lib.mjs';

const GO_SKIP = new Set(['vendor', 'testdata', 'node_modules']);
const OUT_DIRS = new Set(['dist', 'build', 'out', '.next', '.output', '.astro', '.wrangler', '.svelte-kit', 'coverage', 'node_modules']);
const SRC_EXT = /\.(?:m?[jt]sx?|c[jt]s|sh|py)$/;
const at = (dir, rel) => (dir === '.' ? rel : posix.join(dir, rel));

function readOr(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Every `package main` .go file on disk in a Go unit folder (repo-relative). */
export function goMainFiles(root, dir) {
  const out = [];
  const walk = (rel, top) => {
    const abs = join(root, rel);
    let names;
    try {
      names = readdirSync(abs);
    } catch {
      return;
    }
    if (!top && names.includes('go.mod')) return; // a nested module: its own unit
    for (const n of names) {
      const r = rel === '.' ? n : `${rel}/${n}`;
      let st;
      try {
        st = statSync(join(root, r));
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (n.startsWith('.') || n.startsWith('_') || GO_SKIP.has(n)) continue;
        walk(r, false);
      } else if (n.endsWith('.go') && !n.endsWith('_test.go') && /^\s*package\s+main\b/m.test(readOr(join(root, r)) ?? '')) out.push(r);
    }
  };
  walk(dir, true);
  return out.sort();
}

/** Local source paths that a shell command text names (repo-relative to `dir`), without build output paths. */
export function scriptPaths(cmd, dir) {
  const out = [];
  for (const raw of String(cmd).split(/\s+|&&|\|\||[;|()]/)) {
    const tok = raw.replace(/^['"]|['"]$/g, '').replace(/^--?[\w-]+=/, '');
    if (!tok || tok.startsWith('-') || /[*?{}$`<>]/.test(tok) || /^[a-z][\w+.-]*:/i.test(tok)) continue;
    if (!SRC_EXT.test(tok) || tok.startsWith('/')) continue;
    const rel = posix.normalize(at(dir, tok.replace(/^\.\//, '')));
    if (rel.startsWith('../') || rel.split('/').some((s) => OUT_DIRS.has(s))) continue;
    out.push(rel);
  }
  return out;
}

/** Entry paths in a bundler config text (`input`, `entry`, `entryPoints`) and the `<script src>` of an index.html. */
export function entryPaths(text, dir, html = false) {
  const out = [];
  const add = (p) => {
    const rel = posix.normalize(at(dir, p.replace(/^\.?\//, '')));
    if (SRC_EXT.test(rel) && !rel.startsWith('../') && !rel.split('/').some((s) => OUT_DIRS.has(s))) out.push(rel);
  };
  if (html) {
    for (const m of String(text).matchAll(/<script\b[^>]*\bsrc=["']([^"'?#]+)["']/gi)) if (!/^[a-z]+:|^\/\//i.test(m[1])) add(m[1]);
    return out;
  }
  for (const m of String(text).matchAll(/\b(?:input|entry|entryPoints)\s*:\s*(\[[^\]]*\]|\{[^}]*\}|(["'`])[^"'`]+\2)/g)) {
    for (const s of m[1].matchAll(/(["'`])([^"'`]+)\1/g)) if (/\//.test(s[2]) || SRC_EXT.test(s[2])) add(s[2]);
  }
  return out;
}

/** Findings: [{ file, why }] for each needed source that git does not track. */
export function buildSourceFindings(trust, root = ROOT) {
  const tracked = new Set(gitLs(root));
  const need = new Map(); // path -> why
  for (const u of trust.units ?? []) {
    if (u.stack === 'go') {
      for (const f of goMainFiles(root, u.dir)) if (!need.has(f)) need.set(f, `a package main file of the Go unit ${u.dir}`);
      continue;
    }
    if (!['node-js', 'node-ts', 'astro'].includes(u.stack)) continue;
    const pkgRel = at(u.dir, 'package.json');
    let pkg = null;
    try {
      pkg = JSON.parse(readOr(join(root, pkgRel)) ?? 'null');
    } catch {
      pkg = null;
    }
    for (const [name, cmd] of Object.entries(pkg?.scripts ?? {})) {
      for (const f of scriptPaths(cmd, u.dir)) if (!need.has(f)) need.set(f, `named by ${pkgRel} scripts.${name}`);
    }
    for (const f of [...tracked].filter((x) => posix.dirname(x) === (u.dir === '.' ? '.' : u.dir) && /^(?:vite|rollup|esbuild)\.config\.[cm]?[jt]s$/.test(posix.basename(x)))) {
      for (const p of entryPaths(readOr(join(root, f)) ?? '', u.dir)) if (!need.has(p)) need.set(p, `an entry of ${f}`);
      const html = at(u.dir, 'index.html');
      if (/^vite\./.test(posix.basename(f)) && tracked.has(html)) {
        for (const p of entryPaths(readOr(join(root, html)) ?? '', u.dir, true)) if (!need.has(p)) need.set(p, `a script of ${html}`);
      }
    }
  }
  const missing = [...need.keys()].filter((f) => !tracked.has(f)).sort();
  if (!missing.length) return [];
  const ign = run('git', ['check-ignore', '--stdin', '-z'], { cwd: root, timeoutS: 60, input: `${missing.join('\0')}\0` });
  const ignored = new Set(ign.stdout.split('\0').filter(Boolean));
  return missing.map((f) => ({
    file: f,
    why: `${f} (${need.get(f)}) is not in git: ${ignored.has(f) ? 'a .gitignore rule hides it' : existsSync(join(root, f)) ? 'it is untracked' : 'it is missing'}, so a clean clone cannot build; git add it (git add -f past an ignore rule) or fix the name`,
  }));
}

export async function runStep({ trust, root = ROOT }) {
  const found = buildSourceFindings(trust, root);
  return result(found.length === 0, `${found.length} build sources not in git`, found.map((x) => `build-sources: ${x.why}`));
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust() });
  for (const x of r.notes) console.log(x);
  console.log(`build-sources: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}

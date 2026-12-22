#!/usr/bin/env node
// public-paths step (written by trust-kit; BRIEF-K6 item 1): a public repo (trust.json repo.public true, set by
// `trust-kit init --public`) must not show a server path. It fails when a TRACKED kit file (tools/trust/,
// tools/lint/, ops/, AGENTS.md) holds an absolute path under one of the top folders root, home, opt, etc or
// var/lib; it prints the file and the line number. The one allowed text is the host file name (HOST_FILE in lib.mjs): the tools must
// say where they read the host paths. Node built-ins only.
//
//   node tools/trust/public-paths.mjs
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { gitLs, HOST_FILE, isMain, readTrust, result, ROOT } from './lib.mjs';

const KIT_FILE = /^(tools\/trust\/|tools\/lint\/|ops\/)|^AGENTS\.md$/;
// An absolute path: the folder name starts the path (no letter, digit, dot, slash, ~, $ or - in front of it).
const SERVER_PATH = /(?<![\w./~$-])\/(?:root|home|opt|etc|var\/lib)\/[^\s'"`)\]}>,;]*/g;

/** The server paths in one text: [{ line, path }]. */
export function serverPaths(text) {
  const hits = [];
  String(text).split('\n').forEach((l, i) => {
    for (const m of l.matchAll(SERVER_PATH)) {
      const path = m[0].replace(/[.:]+$/, '');
      if (path === HOST_FILE) continue;
      hits.push({ line: i + 1, path });
    }
  });
  return hits;
}

export function findPaths(root = ROOT) {
  const out = [];
  for (const rel of gitLs(root).filter((f) => KIT_FILE.test(f))) {
    let text;
    try {
      text = readFileSync(join(root, rel), 'utf8');
    } catch {
      continue; // a tracked file that is gone from the work tree: git status shows it
    }
    for (const h of serverPaths(text)) out.push({ file: rel, ...h });
  }
  return out;
}

export async function runStep({ trust }) {
  if (trust.repo?.public !== true) return result(true, '0 paths (not a public repo)');
  const hits = findPaths();
  // BRIEF-K6 item 7: install_paths names a host folder: a public repo keeps it empty (whatever the folder).
  const install = Array.isArray(trust.install_paths) ? trust.install_paths : [];
  if (install.length) hits.push({ file: 'tools/trust/trust.json', line: 0, path: `install_paths (${install.length} entries)` });
  const notes = hits.slice(0, 50).map((h) => `public-paths: ${h.file}:${h.line} ${h.path} is a server path in a public repo: remove it (host paths come from the host file, never from the repo)`);
  return result(hits.length === 0, `${hits.length} server paths in ${new Set(hits.map((h) => h.file)).size} files`, notes);
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust() });
  for (const n of r.notes) console.log(n);
  console.log(`public-paths: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}

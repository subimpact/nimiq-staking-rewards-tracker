#!/usr/bin/env node
// tracked-out step (written by trust-kit, BRIEF-K11 item 8): a repo that deploys a TRACKED build output folder
// (trust.json build.tracked_out: true, build.out the folder). The step copies the tracked files of the WORKING tree
// (their working-tree text) into a temp folder, runs trust.json build there (build.cwd, build.env), and compares the
// built folder with the folder in the working tree, file by file. A hand edit of a built file, a source edit with no
// build, and a file in the folder that the build does not write (also an untracked one, which a deploy uploads) are red.
// A tracked file of the folder that the build does not write is a note (K11 review 3): an old page of a deleted source
// stays live that way, but it can also be a hand file. It never writes into the repo. Dist parity cannot see this: it rebuilds from git archive and hashes the build only.
//
//   node tools/trust/step.mjs tracked-out
// Node built-ins only.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';

import { buildEnv, buildEnvProblem, gitLs, result, ROOT, runGroup } from './lib.mjs';

/** Every file under dir, repo-style relative paths ([] when dir is missing); links count as files. */
function files(dir, base = dir, out = []) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    const st = lstatSync(p);
    if (st.isDirectory()) files(p, base, out);
    else out.push(posix.relative(base, p));
  }
  return out;
}

const same = (a, b) => {
  try {
    const sa = lstatSync(a);
    const sb = lstatSync(b);
    if (sa.isSymbolicLink() || sb.isSymbolicLink()) return sa.isSymbolicLink() && sb.isSymbolicLink() && readlinkSync(a) === readlinkSync(b);
    return sa.size === sb.size && readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};

export async function runStep({ trust, root = ROOT }) {
  const b = trust.build;
  if (b?.tracked_out !== true) return result(false, 'trust.json build.tracked_out is not true (0 run)', ['tracked-out: set trust.json build.tracked_out to true, or remove the step (see trust-kit docs/RULES.md#tracked-out)']);
  if (!Array.isArray(b.argv) || !b.argv.length || typeof b.out !== 'string' || !b.out || b.out.startsWith('/') || b.out.split('/').includes('..')) {
    return result(false, 'trust.json build refused (1 key)', ['tracked-out: trust.json build needs argv and out (a repo-relative folder) (see trust-kit docs/RULES.md#tracked-out)']);
  }
  const why = buildEnvProblem(trust);
  if (why) return result(false, 'trust.json build.env refused (1 key)', [`tracked-out: ${why} (see trust-kit docs/RULES.md#parity)`]);
  const out = b.out.replace(/\/+$/, '');
  const temp = mkdtempSync(join(tmpdir(), 'trust-tracked-out-'));
  try {
    // the tracked files with their working-tree text (a deleted file stays out)
    for (const rel of gitLs(root)) {
      const src = join(root, rel);
      let st;
      try {
        st = lstatSync(src);
      } catch {
        continue;
      }
      mkdirSync(dirname(join(temp, rel)), { recursive: true });
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), join(temp, rel));
      else if (st.isFile()) {
        copyFileSync(src, join(temp, rel));
        if (rel.startsWith(`${out}/`)) utimesSync(join(temp, rel), 0, 0); // a time that only a file the build leaves alone keeps
      }
    }
    // a build that needs its dependencies: the node_modules folders of the tree as links (as dist parity does)
    for (const d of ['.', b.cwd ?? '.']) {
      const nm = join(root, d, 'node_modules');
      if (existsSync(nm) && !existsSync(join(temp, d, 'node_modules'))) symlinkSync(nm, join(temp, d, 'node_modules'));
    }
    const r = await runGroup(b.argv, { cwd: join(temp, b.cwd ?? '.'), timeoutS: 900, env: buildEnv(trust) });
    if (r.timedOut || r.code !== 0) {
      return result(false, r.timedOut ? 'build timed out (1 run)' : `build exit ${r.code} (1 run)`, [...String(r.out).trim().split('\n').slice(-10).map((l) => `tracked-out: build: ${l}`), `tracked-out: the build of trust.json build failed in a copy of the working tree: fix it, then build and commit ${out} (see trust-kit docs/RULES.md#tracked-out)`]);
    }
    const built = new Set(files(join(temp, out)));
    const kept = [...built].filter((f) => lstatSync(join(temp, out, f)).mtimeMs === 0).sort();
    const tree = new Set(files(join(root, out)));
    const tracked = new Set(gitLs(root).filter((f) => f.startsWith(`${out}/`)).map((f) => f.slice(out.length + 1)));
    const diffs = [];
    for (const f of [...new Set([...built, ...tree])].sort()) {
      if (!tree.has(f)) diffs.push(`${out}/${f}: the build writes it, the tree does not hold it: build and commit ${out}`);
      else if (!built.has(f)) diffs.push(`${out}/${f}: ${tracked.has(f) ? 'tracked, but the build does not write it: remove it, or fix the build' : 'not tracked and not written by the build (a deploy uploads it): remove it'}`);
      else if (!same(join(temp, out, f), join(root, out, f))) diffs.push(`${out}/${f}: differs from the build of the working tree: a hand edit of a built file, or a source edit with no build: edit the source, build, and commit both`);
    }
    const notes = diffs.slice(0, 20).map((d) => `tracked-out: ${d} (see trust-kit docs/RULES.md#tracked-out)`);
    if (diffs.length > 20) notes.push(`tracked-out: ${diffs.length - 20} more differences`);
    for (const f of kept.slice(0, 10)) notes.push(`note  tracked-out: ${out}/${f} is tracked and the build does not write it: an old page of a deleted source (remove it), or a file kept by hand`);
    if (kept.length > 10) notes.push(`note  tracked-out: ${kept.length - 10} more tracked files that the build does not write`);
    return result(diffs.length === 0, `${diffs.length} differences, ${built.size - kept.length} files built in ${out}${kept.length ? `, ${kept.length} not written by the build` : ''}`, notes);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

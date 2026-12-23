#!/usr/bin/env node
// Build parity (Foundation v1 part 3), written by trust-kit. For tooling-only changes: the shipped output must
// not change. It builds from the COMMITTED tree (git archive HEAD into a temp dir, with trust.json build.argv),
// hashes every output file with the trust.json parity.blank regexes applied (cache stamps ?v=<sha>, Astro island
// uid="...", build dates), and compares with the baseline. A site with no build hashes the archived tree minus
// parity.strip. Not a fast verify step: batch lanes and the orchestrator run it.
//
//   node tools/trust/parity.mjs            compare: "PARITY OK (<n> files)" or "PARITY FAILED" + the diff, exit 1
//   node tools/trust/parity.mjs --record   write the baseline (orchestrator only)
// Baseline: <parity dir>/<repo>/<name>.sha (<parity dir>: env TRUST_PARITY_DIR, else the host file key parity_dir;
// without one parity refuses: BRIEF-K6 item 1).
// The build runs in a temp dir, so the repo (and a tracked .astro/) is not touched. Node built-ins only.
// trust.json build.env (optional, string values) is added to the build env; ${KIT_REPO_ROOT} is the repo's main tree.
// The build dir is always /tmp/trust-parity-<repo> (mode 700), never under $TMPDIR: a build that writes a path
// relative to a symlinked node_modules (source maps) must hash the same for every caller (BRIEF-K2 item 8). BRIEF-K11
// item 13 (B8 3): ONE fixed folder per repo (not a random name), so a build whose output depends on the absolute build
// folder (webpack module ids of Next.js 15) hashes the same in every run; a lock file next to it (the pid inside) keeps
// two parity runs of one repo apart, and a lock of a process that is gone is taken over.
// trust.json parity.node_modules: "symlink" (default) links each unit's node_modules into the temp dir (an Astro unit:
// one link per package, with no content store, so the order of a clean build is what counts, K9 review); "hardlink"
// copies it with `cp -al` from its real folder (Turbopack, Next.js 16, refuses a node_modules symlink that points out
// of the build folder) and removes the copy after the build. It refuses a source on another file system than /tmp.
// A Next.js static export (dist mode, one _next/static/<id>/_buildManifest.js, an id of 16 or more characters): the
// build id in paths and contents becomes @build-id@ before the hash (BRIEF-K5 item 5).
// trust.json parity.units [{ dir, argv, out, name? }] (BRIEF-K5 item 6, a mixed repo with no root build): each unit is
// built from the archive in its dir, and its out is hashed and compared with its own baseline <repo>/unit-<name>.sha.
// Without parity.units nothing changes.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { buildEnv, buildEnvProblem, HostError, hostPath, isMain, readTrust, repoRoot, ROOT, run, writeAtomic } from './lib.mjs';

// The build env helpers live in lib.mjs (verify --full uses the same env, BRIEF-K4 item 1); kept as exports here.
export { buildEnv, buildEnvProblem, repoRoot };

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p, base));
    else if (st.isFile()) out.push(p.slice(base.length + 1));
  }
  return out;
}

// The line that `trust-kit init` adds to the root package.json, and a scripts object left empty without it
// (init writes a new scripts object when there is none). Tree mode removes both before hashing, so the first kit
// commit keeps the tree hash (BRIEF-K2 item 1); every other package.json byte is still hashed.
const KIT_VERIFY_LINE = /^[ \t]*"verify": "node tools\/trust\/verify\.mjs",?\r?\n/m;
const EMPTY_SCRIPTS = /^[ \t]*"scripts": \{\r?\n[ \t]*\},?\r?\n/m;

// BRIEF-K8 item 7a: in a one-line package.json init adds the compact text at the end of the object or of scripts.
const KIT_ONE_LINE = [',"scripts":{"verify":"node tools/trust/verify.mjs"}', ',"verify":"node tools/trust/verify.mjs"'];

export function withoutKitLines(text) {
  if (!text.replace(/\s+$/, '').includes('\n')) {
    for (const k of KIT_ONE_LINE) if (text.includes(k)) return text.replace(k, '');
    return text;
  }
  if (!KIT_VERIFY_LINE.test(text) && !EMPTY_SCRIPTS.test(text)) return text;
  return text.replace(KIT_VERIFY_LINE, '').replace(EMPTY_SCRIPTS, '');
}

// The deploy guard line that `trust-kit init --wire-deploy` writes into a deploy script, and the older lines that it
// replaces. The kit test checks that these texts equal GUARD_LINE and OLD_GUARD_LINES in the kit's lib/init.mjs
// (this file runs inside a repo, so it cannot import them). Tree mode removes each such WHOLE line (any leading
// whitespace, its line end) from every file before hashing, so wiring a deploy script keeps the tree hash
// (BRIEF-K3 item A1); every other byte of the script is still hashed.
export const KIT_GUARD_LINE = 'bash "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)/tools/trust/deploy-guard.sh" || exit 1';
export const KIT_OLD_GUARD_LINES = ['bash "$(git rev-parse --show-toplevel)/tools/trust/deploy-guard.sh" || exit 1'];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// BRIEF-K11 item 7: init --wire-deploy writes `--target <name>` on the line when a repo has two or more wired scripts.
const TARGET_FORM = escapeRe(KIT_GUARD_LINE).replace(escapeRe(' || exit 1'), '(?: --target [A-Za-z0-9._-]+)? \\|\\| exit 1');
const GUARD_LINES = new RegExp(`^[ \\t]*(?:${[TARGET_FORM, ...KIT_OLD_GUARD_LINES.map(escapeRe)].join('|')})(?:\\r?\\n|$)`, 'gm');

export function withoutGuardLines(text) {
  if (!text.includes('tools/trust/deploy-guard.sh')) return text;
  return text.replace(GUARD_LINES, '');
}

export const BUILD_ID_MARK = '@build-id@';
const DOCTYPE = '<!DOCTYPE html>';
const MANIFEST = /^_next\/static\/([^/]+)\/_buildManifest\.js$/;

/**
 * BRIEF-K5 item 5: the Next.js build id of a static export (random per build): the one folder name <id> of
 * `_next/static/<id>/_buildManifest.js`, when it has 16 or more characters. Two or more ids, or a shorter id: no id,
 * and a note says why. No manifest: { id: null, note: null }.
 */
export function nextBuildId(dir, files = walk(dir)) {
  const ids = [...new Set(files.map((f) => MANIFEST.exec(f)?.[1]).filter(Boolean))].sort();
  if (!ids.length) return { id: null, note: null };
  if (ids.length > 1) return { id: null, note: `parity: ${ids.length} Next.js build ids (_next/static/<id>/_buildManifest.js): ${ids.join(', ')}; the ids are hashed as they are (expected exactly one)` };
  if (ids[0].length < 16) return { id: null, note: `parity: the Next.js build id "${ids[0]}" has ${ids[0].length} characters (fewer than 16), so it is hashed as it is (a short text can occur by chance)` };
  return { id: ids[0], note: null };
}

/**
 * kitLines (tree mode): the root package.json kit lines and the guard lines. distKitLines (dist mode, BRIEF-K4 item 7):
 * the kit verify line (and a scripts object left empty without it) in every package.json of the build output, for a
 * build that copies package.json (n8n-node build). nextBuildId (dist mode, BRIEF-K5 item 5): each literal occurrence of
 * the one Next.js build id in a file path and in file contents becomes @build-id@ before the hash. The rows are
 * sorted by the (new) path; `rows.notes` holds the note lines.
 */
export function hashTree(dir, { blank = [], strip = [], kitLines = false, distKitLines = false, nextBuildId: useBuildId = false, tmpNames = [] } = {}) {
  const blanks = blank.map((b) => new RegExp(b, 'g'));
  const strips = strip.map((s) => new RegExp(s));
  const files = walk(dir).sort();
  const notes = [];
  let id = null;
  if (useBuildId) {
    const found = nextBuildId(dir, files);
    id = found.id;
    if (found.note) notes.push(found.note);
  }
  // Next.js (output: export) also writes the id as a comment after the doctype of each .html file, with "-" changed to
  // "_" and cut at 24 characters (next/dist/shared/lib/segment-cache/output-export-prefetch-encoding.js
  // insertBuildIdComment). When that form differs from the id, only this exact comment at the file start is replaced.
  const escaped = id ? id.slice(0, 24).replace(/-/g, '_') : null;
  const commentHead = id && escaped !== id ? `${DOCTYPE}<!--${escaped}-->` : null;
  const rows = [];
  for (const rel of files) {
    if (strips.some((s) => s.test(rel))) continue;
    let data = readFileSync(join(dir, rel)).toString('latin1');
    if (kitLines && rel === 'package.json') data = withoutKitLines(data);
    if (distKitLines && (rel === 'package.json' || rel.endsWith('/package.json'))) data = withoutKitLines(data);
    if (kitLines) data = withoutGuardLines(data);
    const shown = id ? rel.replaceAll(id, BUILD_ID_MARK) : rel;
    if (id && commentHead && rel.endsWith('.html') && data.startsWith(commentHead)) data = `${DOCTYPE}<!--${BUILD_ID_MARK}-->${data.slice(commentHead.length)}`;
    if (id) data = data.replaceAll(id, BUILD_ID_MARK);
    for (const t of tmpNames) data = data.replaceAll(t, TMP_MARK); // BRIEF-K7 item 10b: the temp folder of this run
    for (const b of blanks) data = data.replace(b, (m) => m.replace(/=.*$/s, '=@').replace(/^[^=]*$/, '@'));
    rows.push([shown, `${createHash('sha256').update(Buffer.from(data, 'latin1')).digest('hex')}  ${shown}`]);
  }
  if (id) rows.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  return Object.assign(rows.map((r) => r[1]), { notes });
}

export const PARITY_BASE = '/tmp/trust-parity-';
// BRIEF-K7 item 10b: a build that writes its absolute build folder into the output (the Cloudflare adapter writes
// dist/client/wrangler.json with configPath) hashes the same in every run: the temp folder name becomes this mark.
// It is "@", the text that the hand-set parity.blank "/tmp/trust-parity-[A-Za-z0-9]+" of B6 gave, so a baseline
// recorded with that blank stays valid.
export const TMP_MARK = '@';
// BRIEF-K7 item 10c: trust.json parity.offline true: the build runs with no network (unshare -n, loopback up), so a
// build that reads live data falls back to its fixed offline data in every run.
const OFFLINE_WRAP = ['unshare', '-n', '/bin/sh', '-c', '/usr/bin/ip link set lo up && exec "$0" "$@"'];

/** Why trust.json parity.offline is not true or false, or null (absent is false). */
export function offlineProblem(trust) {
  const o = trust.parity?.offline;
  return o === undefined || o === null || typeof o === 'boolean' ? null : `trust.json parity.offline is ${JSON.stringify(o)}: use true (build with no network) or false`;
}

export const NODE_MODULES_MODES = ['symlink', 'hardlink'];

/** Why trust.json parity.node_modules is not a known mode, or null (BRIEF-K4 item 3). */
export function nodeModulesProblem(trust) {
  const m = trust.parity?.node_modules;
  if (m === undefined || m === null || NODE_MODULES_MODES.includes(m)) return null;
  return `trust.json parity.node_modules is ${JSON.stringify(m)}: use "symlink" (the default) or "hardlink"`;
}

// K9 review: Astro keeps its content store (data-store.json) in node_modules/.astro, and a build lists entries in the
// order of that store. With the store of the checkout, two builds of one commit agreed although a clean build gave
// another order (articles of one date, no second sort key). So a parity build starts with no store, and it never
// writes into the checkout. The pictures in the cache (assets/) stay: a build with no network needs them.
const ASTRO_STORE = /^data-store\.json/;

/** node_modules of the checkout as one link per entry, with an own .astro folder that has no content store. */
function linkWithoutStore(nm, dest) {
  mkdirSync(join(dest, '.astro'), { recursive: true });
  for (const name of readdirSync(nm)) if (name !== '.astro') symlinkSync(join(nm, name), join(dest, name));
  const cache = join(nm, '.astro');
  if (existsSync(cache)) for (const name of readdirSync(cache)) if (!ASTRO_STORE.test(name)) symlinkSync(join(cache, name), join(dest, '.astro', name));
}

/** Put each unit's node_modules into the temp dir (links, or a cp -al copy); each copy goes into `copies`. */
function linkNodeModules(trust, tmp, copies, build = trust.build) {
  const mode = trust.parity?.node_modules ?? 'symlink';
  const astro = new Set((trust.units ?? []).filter((x) => x.stack === 'astro').map((x) => x.dir));
  for (const u of new Set(['.', build?.cwd ?? '.', ...(trust.units ?? []).map((x) => x.dir)])) {
    const nm = join(ROOT, u, 'node_modules');
    const dest = join(tmp, u, 'node_modules');
    if (!existsSync(nm) || existsSync(dest)) continue;
    if (mode === 'symlink') {
      if (astro.has(u) || existsSync(join(nm, '.astro'))) linkWithoutStore(realpathSync(nm), dest);
      else symlinkSync(nm, dest);
      continue;
    }
    const src = realpathSync(nm);
    if (statSync(src).dev !== statSync(tmp).dev) {
      throw new Error(`trust.json parity.node_modules is "hardlink", but ${src} and /tmp are on different file systems, so cp -al cannot hard-link it: use "symlink", or keep node_modules on the /tmp file system`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copies.push(dest);
    const c = run('cp', ['-al', src, dest], { timeoutS: 900 });
    const cache = join(dest, '.astro');
    if (existsSync(cache)) for (const name of readdirSync(cache)) if (ASTRO_STORE.test(name)) rmSync(join(cache, name), { force: true });
    if (c.code !== 0) throw new Error(`cp -al ${src} ${dest} failed (exit ${c.code}): ${c.stderr.trim().split('\n').slice(-2).join(' | ')}`);
  }
}

/**
 * BRIEF-K5 item 6: why trust.json parity.units is not a list of { dir, argv, out, name? }, or null (absent is fine).
 * dir and out are repo-relative folders (no absolute path, no ".."); argv is a non-empty list of strings; names
 * (name, else dir) are unique.
 */
export function unitsProblem(trust) {
  const units = trust.parity?.units;
  if (units === undefined || units === null) return null;
  if (!Array.isArray(units) || !units.length) return 'trust.json parity.units must be a non-empty list of { "dir", "argv", "out" }';
  const rel = (v) => typeof v === 'string' && v !== '' && !v.startsWith('/') && !v.split('/').includes('..');
  const names = new Set();
  for (const [i, u] of units.entries()) {
    const at = `trust.json parity.units[${i}]`;
    if (!u || typeof u !== 'object') return `${at} must be an object { "dir", "argv", "out" }`;
    if (!rel(u.dir)) return `${at}: dir must be a repo-relative folder`;
    if (!Array.isArray(u.argv) || !u.argv.length || !u.argv.every((a) => typeof a === 'string')) return `${at}: argv must be a non-empty list of strings`;
    if (!rel(u.out)) return `${at}: out must be a repo-relative folder (the build output)`;
    if (u.name !== undefined && (typeof u.name !== 'string' || !u.name)) return `${at}: name must be a string`;
    const n = unitName(u);
    if (names.has(n)) return `${at}: the unit name "${n}" is used twice (set "name")`;
    names.add(n);
  }
  return null;
}

export const unitName = (u) => u.name ?? u.dir;

/** Build `build` ({ argv, cwd, out }; default trust.build) from git archive HEAD and hash its output (tree mode: no argv). */
export function buildRows(trust, build = trust.build) {
  const why = buildEnvProblem(trust) ?? nodeModulesProblem(trust) ?? unitsProblem(trust) ?? offlineProblem(trust);
  if (why) throw new Error(why);
  let argv = build?.argv ?? [];
  if (trust.parity?.offline === true && argv.length) {
    const probe = run(OFFLINE_WRAP[0], [...OFFLINE_WRAP.slice(1), 'true'], { timeoutS: 30 });
    if (probe.code !== 0) throw new Error(`trust.json parity.offline is true, but unshare -n does not work here (exit ${probe.code ?? 'none'}: ${`${probe.stderr}`.trim().split('\n')[0]}): run parity where it works (the orchestrator's namespace wrapper), or set parity.offline to false`);
    argv = [...OFFLINE_WRAP, ...argv];
  }
  const tmp = `${PARITY_BASE}${String(trust.repo?.name ?? 'repo').replace(/[^A-Za-z0-9]/g, '')}`;
  const unlock = lockFolder(tmp);
  try {
    // a folder that a stopped run left behind goes first (never through a link)
    if (existsSync(tmp) || isLink(tmp)) rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { mode: 0o700 });
    chmodSync(tmp, 0o700);
    const a = run('sh', ['-c', 'git archive --format=tar HEAD | tar -x -C "$0"', tmp], { timeoutS: 300 });
    if (a.code !== 0) throw new Error(`git archive failed: ${a.stderr.trim()}`);
    const p = trust.parity ?? {};
    if (!build?.argv?.length) return hashTree(tmp, { blank: p.blank ?? [], strip: p.strip ?? [], kitLines: true });
    const env = buildEnv(trust);
    const copies = [];
    let b;
    try {
      linkNodeModules(trust, tmp, copies, build);
      b = run(argv[0], argv.slice(1), { cwd: join(tmp, build.cwd ?? '.'), timeoutS: 1800, env });
    } finally {
      for (const c of copies) rmSync(c, { recursive: true, force: true }); // the hardlink copies go right after the build
    }
    if (b.code !== 0) throw new Error(`build failed (exit ${b.code}): ${`${b.stdout}${b.stderr}`.trim().split('\n').slice(-5).join(' | ')}`);
    const out = join(tmp, build.out ?? 'dist');
    if (!existsSync(out)) throw new Error(`build wrote no ${build.out ?? 'dist'}`);
    return hashTree(out, { blank: p.blank ?? [], distKitLines: true, nextBuildId: true, tmpNames: [...new Set([tmp, realpathSync(tmp)])] });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    unlock();
  }
}

const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * BRIEF-K11 item 13: the lock of the fixed build folder: `<folder>.lock` holds the pid of the run. This run waits while
 * another live run holds it (up to `waitS` seconds, then it stops with one line); a lock of a process that is gone is
 * taken over. Returns the release function.
 */
export function lockFolder(dir, { waitS = Number(process.env.TRUST_PARITY_LOCK_WAIT_S ?? 1800) } = {}) {
  const lock = `${dir}.lock`;
  const until = Date.now() + waitS * 1000;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let pid = NaN;
      try {
        const text = readFileSync(lock, 'utf8');
        if (!text && Date.now() < until) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // the other run writes its pid now
          continue;
        }
        pid = Number.parseInt(text, 10);
      } catch {
        continue; // the other run released it just now
      }
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
        if (Date.now() >= until) throw new Error(`another parity run (pid ${pid}) builds in ${dir} (lock ${lock}): it did not end within ${waitS} s`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
        continue;
      }
      rmSync(lock, { force: true }); // the run that held it is gone
    }
  }
}

const repoDir = (trust) => join(hostPath('parity_dir'), String(trust.repo?.name ?? 'repo').replace(/[^\w.-]/g, '_'));

export function baselineFile(trust) {
  return join(repoDir(trust), `${trust.parity?.name ?? (trust.build ? 'dist' : 'tree')}.sha`);
}

/** The baseline of one parity unit (BRIEF-K5 item 6): <repo>/unit-<name>.sha. */
export function unitBaselineFile(trust, unit) {
  return join(repoDir(trust), `unit-${unitName(unit).replace(/[^\w.-]/g, '_')}.sha`);
}

/** Compare rows with a baseline file: { ok, missing, gone, added }. */
function compare(rows, file) {
  if (!existsSync(file)) return { ok: false, missing: true, gone: [], added: [] };
  const base = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const now = new Set(rows);
  const was = new Set(base);
  const gone = base.filter((r) => !now.has(r));
  const added = rows.filter((r) => !was.has(r));
  return { ok: !gone.length && !added.length, missing: false, gone, added };
}

const RULE_LINE = 'A tooling-only change must not change the shipped output (trust-kit docs/RULES.md#parity). If the change is meant to change the output, the orchestrator re-records the baseline.';

/** parity.units: each unit is built, recorded and compared on its own. */
function mainUnits(trust, argv) {
  const sha = run('git', ['rev-parse', '--short', 'HEAD']).stdout.trim();
  let failed = 0;
  let total = 0;
  for (const u of trust.parity.units) {
    const name = unitName(u);
    const file = unitBaselineFile(trust, u);
    const rows = buildRows(trust, { argv: u.argv, cwd: u.dir, out: u.out });
    for (const n of rows.notes ?? []) console.log(`note  unit ${name}: ${n}`);
    total += rows.length;
    if (argv.includes('--record')) {
      writeAtomic(file, `${rows.join('\n')}\n`);
      console.log(`PARITY RECORDED: unit ${name}: ${rows.length} files at ${sha} -> ${file}`);
      continue;
    }
    const c = compare(rows, file);
    if (c.ok) console.log(`PARITY OK (unit ${name}: ${rows.length} files)`);
    else if (c.missing) {
      failed += 1;
      console.log(`PARITY FAILED: unit ${name}: no baseline at ${file}: the orchestrator records it with node tools/trust/parity.mjs --record`);
    } else {
      failed += 1;
      console.log(`PARITY FAILED: unit ${name}: the output of ${sha} differs from the baseline ${file}:`);
      for (const r of c.gone.slice(0, 40)) console.log(`- ${r}`);
      for (const r of c.added.slice(0, 40)) console.log(`+ ${r}`);
    }
  }
  if (argv.includes('--record')) return 0;
  if (failed) {
    console.log(`PARITY FAILED: ${failed} of ${trust.parity.units.length} units. ${RULE_LINE}`);
    return 1;
  }
  console.log(`PARITY OK (${total} files, ${trust.parity.units.length} units)`);
  return 0;
}

function main(argv) {
  const trust = readTrust();
  repoDir(trust); // the host file first: no parity dir, no build (BRIEF-K6 item 1)
  const unitsWhy = unitsProblem(trust);
  if (unitsWhy) throw new Error(unitsWhy);
  if (trust.parity?.units) return mainUnits(trust, argv);
  const file = baselineFile(trust);
  const rows = buildRows(trust);
  for (const n of rows.notes ?? []) console.log(`note  ${n}`);
  const sha = run('git', ['rev-parse', '--short', 'HEAD']).stdout.trim();
  if (argv.includes('--record')) {
    writeAtomic(file, `${rows.join('\n')}\n`);
    console.log(`PARITY RECORDED: ${rows.length} files at ${sha} -> ${file}`);
    return 0;
  }
  if (!existsSync(file)) {
    console.log(`PARITY FAILED: no baseline at ${file}: the orchestrator records it with node tools/trust/parity.mjs --record`);
    return 1;
  }
  const base = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const now = new Set(rows);
  const was = new Set(base);
  const gone = base.filter((r) => !now.has(r));
  const added = rows.filter((r) => !was.has(r));
  if (!gone.length && !added.length) {
    console.log(`PARITY OK (${rows.length} files)`);
    return 0;
  }
  console.log(`PARITY FAILED: the output of ${sha} differs from the baseline ${file}:`);
  for (const r of gone.slice(0, 40)) console.log(`- ${r}`);
  for (const r of added.slice(0, 40)) console.log(`+ ${r}`);
  console.log('A tooling-only change must not change the shipped output (trust-kit docs/RULES.md#parity). If the change is meant to change the output, the orchestrator re-records the baseline.');
  return 1;
}

if (isMain(import.meta)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.log(error instanceof HostError ? `PARITY REFUSED: ${error.message}` : `PARITY FAILED: ${error.message}`);
    process.exitCode = 2;
  }
}

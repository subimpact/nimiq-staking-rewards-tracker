#!/usr/bin/env node
// One verify command (Foundation v1 part 1), written by trust-kit. Run from anywhere. Node built-ins only.
//
//   node tools/trust/verify.mjs               fast mode: the fast steps of tools/trust/trust.json
//   node tools/trust/verify.mjs --full        every step (adds build, output-scan, site-check after build, slow tests)
//   node tools/trust/verify.mjs --step <name> one step, no report file
//
// Every step runs in order, even after a failure, in its own process group with its own timeout. One line
// per step: ok / FAIL, name, seconds, a short count summary (the hub summary rule). Fast mode writes
// .artifacts/verify-fast-report.json, --full writes .artifacts/verify-report.json (schema verify-report/v1,
// atomic write). Exit 1 when any step failed.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildEnv, buildEnvProblem, cleanEnv, gitHead, hubSafe, kitFilesNotCommitted, parseTestCounts, readTrust, ROOT, runGroup, writeAtomic } from './lib.mjs';

const USAGE = 'usage: node tools/trust/verify.mjs [--full] [--step <name>]\n';
// trust-kit init runs the fast verify before the owner commits the kit files: only init passes this flag.
const INIT_FLAG = '--kit-init-run';
const FULL_ONLY = new Set(['build', 'output-scan']);
const DEFAULT_TIMEOUT = { eslint: 900, typecheck: 900, tests: 1800, build: 1800, staticcheck: 900, 'go-vet': 600, ruff: 300 };
const WRAP = ['unshare', '-n', '/bin/sh', '-c', '/usr/bin/ip link set lo up && exec "$0" "$@"'];

export function whenOf(name, step, trust) {
  if (step.when) return step.when;
  if (FULL_ONLY.has(step.kind)) return 'full';
  if (step.kind === 'tests') return trust.tests?.fast === false ? 'full' : 'fast';
  return 'fast';
}

let offlineProbe = null;
async function offlineAllowed() {
  if (offlineProbe === null) {
    const r = await runGroup([...WRAP, 'true'], { timeoutS: 30 });
    offlineProbe = r.code === 0 ? true : `exit ${r.code ?? 'none'} ${String(r.out).trim().split('\n')[0] ?? ''}`.trim();
  }
  return offlineProbe;
}

/** The environment of every step: the caller's, without its interpreter settings (lib.mjs cleanEnv, BRIEF-K7 item 4). */
function stepEnv() {
  return { ...cleanEnv(process.env), PYTHONDONTWRITEBYTECODE: '1' };
}

async function stepTests(trust, step, notes, timeoutS) {
  const t = trust.tests;
  if (!t?.argv?.length) return { ok: false, summary: 'no tests.argv in trust.json (0 runs)' };
  // BRIEF-K5 item 4: trust.json build.env reaches the tests too (one function in lib.mjs; the caller's CI is kept).
  const why = buildEnvProblem(trust);
  if (why) {
    notes.push(`tests: ${why} (see trust-kit docs/RULES.md#parity)`);
    return { ok: false, summary: 'trust.json build.env refused (1 key)' };
  }
  const env = buildEnv(trust, stepEnv(), { ci: false });
  const runs = [{ cwd: t.cwd ?? '.', argv: t.argv }, ...(t.more ?? [])];
  let passed = 0;
  let failed = 0;
  let counted = false;
  let ok = true;
  let last = '';
  for (const r0 of runs) {
    let argv = r0.argv;
    if (t.offline !== false) {
      const allowed = await offlineAllowed();
      if (allowed === true) argv = [...WRAP, ...r0.argv];
      else notes.push(`WARNING tests: unshare -n is not allowed here (${allowed}); running ${r0.argv.join(' ')} WITH network`);
    }
    const r = await runGroup(argv, { cwd: join(ROOT, r0.cwd), timeoutS, env });
    if (r.timedOut) return { ok: false, summary: `timed out after ${timeoutS}s` };
    const c = parseTestCounts(r.out);
    if (c) {
      counted = true;
      passed += c.passed;
      failed += c.failed;
    }
    if (r.code !== 0) {
      ok = false;
      last = r.error ? `error ${r.error.code ?? ''}` : `exit ${r.code}`;
      const tail = String(r.out).trim().split('\n').slice(-15);
      for (const l of tail) notes.push(`tests (${r0.cwd}): ${l}`);
    }
  }
  if (counted) return { ok: ok && failed === 0, summary: `${passed} passed, ${failed} failed` };
  return { ok, summary: ok ? `exit 0, ${runs.length} runs` : last };
}

async function stepCommand(step, notes, timeoutS, cwd = '.') {
  const r = await runGroup(step.argv, { cwd: join(ROOT, cwd), timeoutS, env: stepEnv() });
  if (r.timedOut) return { ok: false, summary: `timed out after ${timeoutS}s` };
  if (r.error) return { ok: false, summary: `cannot start ${step.argv[0]} (1 error)` };
  const c = parseTestCounts(r.out);
  if (r.code !== 0) for (const l of String(r.out).trim().split('\n').slice(-15)) notes.push(`${l}`);
  if (c) return { ok: r.code === 0 && c.failed === 0, summary: `${c.passed} passed, ${c.failed} failed` };
  return { ok: r.code === 0, summary: `exit ${r.code}` };
}

async function stepBuild(trust, notes, timeoutS) {
  const b = trust.build;
  if (!b?.argv?.length) return { ok: false, summary: 'no build.argv in trust.json (0 runs)' };
  const why = buildEnvProblem(trust);
  if (why) {
    notes.push(`build: ${why} (see trust-kit docs/RULES.md#parity)`);
    return { ok: false, summary: 'trust.json build.env refused (1 key)' };
  }
  // The same env as parity.mjs (BRIEF-K4 item 1): trust.json build.env with ${KIT_REPO_ROOT}, CI=1, no NODE_TEST_CONTEXT.
  const started = Math.floor(Date.now() / 1000) * 1000 - 1000; // whole seconds: some file systems keep no ms
  const r = await runGroup(b.argv, { cwd: join(ROOT, b.cwd ?? '.'), timeoutS, env: buildEnv(trust, stepEnv()) });
  if (r.timedOut) return { ok: false, summary: `timed out after ${timeoutS}s` };
  if (r.code !== 0) {
    for (const l of String(r.out).trim().split('\n').slice(-15)) notes.push(`build: ${l}`);
    return { ok: false, summary: `exit ${r.code}` };
  }
  // BRIEF-K4 item 15: the build must write into build.out (a wrong out folder made output-scan and site-check read
  // old files, or nothing). A file counts when it was written (mtime or ctime) after the build started.
  const out = b.out ?? 'dist';
  const files = walkFiles(join(ROOT, out));
  const fresh = files.filter((st) => Math.max(st.mtimeMs, st.ctimeMs) >= started).length;
  if (fresh === 0) {
    notes.push(`build: the build wrote 0 files to ${out}: set trust.json build.out to the folder that the build writes (for example "out" for a Next.js static export)`);
    return { ok: false, summary: `exit 0, but 0 files written to ${out} (${files.length} older files)` };
  }
  return { ok: true, summary: `exit 0, ${files.length} files in ${out}` };
}

/** lstat of every file under dir ([] when dir is missing). */
function walkFiles(dir) {
  const out = [];
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...walkFiles(p));
    else if (st.isFile()) out.push(st);
  }
  return out;
}

/** Built-in kinds run as `node tools/trust/step.mjs <name>` in their own process group. */
async function stepModule(name, notes, timeoutS, full) {
  const r = await runGroup([process.execPath, join(ROOT, 'tools/trust/step.mjs'), name, ...(full ? ['--full'] : [])], { timeoutS, env: stepEnv() });
  if (r.timedOut) return { ok: false, summary: `timed out after ${timeoutS}s` };
  const lines = String(r.out).trim().split('\n');
  const jsonAt = lines.findLastIndex((l) => l.startsWith('{"ok":'));
  if (jsonAt < 0) {
    for (const l of lines.slice(-10)) notes.push(l);
    return { ok: false, summary: `step gave no result, exit ${r.code}` };
  }
  for (const l of lines.slice(0, jsonAt)) if (l.trim()) notes.push(l);
  return JSON.parse(lines[jsonAt]);
}

export async function runStep(trust, name, step, full) {
  const notes = [];
  const timeoutS = step.timeout_s ?? DEFAULT_TIMEOUT[step.kind] ?? 300;
  let res;
  try {
    if (step.kind === 'tests') res = await stepTests(trust, step, notes, timeoutS);
    else if (step.kind === 'command') res = await stepCommand(step, notes, timeoutS, step.cwd);
    else if (step.kind === 'build') res = await stepBuild(trust, notes, timeoutS);
    else res = await stepModule(name, notes, timeoutS, full);
  } catch (error) {
    res = { ok: false, summary: `error: ${String(error.message).split('\n')[0]}` };
  }
  // Every check message links its section of the kit rules doc.
  const anchor = ['tests', 'build', 'command'].includes(step.kind) ? null : step.kind;
  notes.push(...(res.notes ?? []).map((n) => (anchor && !n.startsWith('note ') && !n.startsWith('host: ') && !n.includes('RULES.md#') ? `${n} (see trust-kit docs/RULES.md#${anchor})` : n)));
  let { ok } = res;
  let summary = res.summary;
  if (step.mode === 'report' && !ok && !res.host) {
    notes.push(`note  ${name}: report mode (trust.json steps.${name}.mode), so these findings do not fail verify yet`);
    ok = true;
    summary = `${summary} (report mode)`;
  }
  return { ok, summary: hubSafe(summary), notes, counts: res.counts, host: Boolean(res.host) };
}

async function main(argv) {
  const opts = { full: false, step: null, initRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--full') opts.full = true;
    else if (a === INIT_FLAG) opts.initRun = true;
    else if (a === '--step' && argv[i + 1]) {
      opts.step = argv[i + 1];
      i += 1;
    } else if (a === '--help' || a === '-h') {
      process.stdout.write(USAGE);
      return 0;
    } else {
      process.stderr.write(`verify: unknown option ${a}\n${USAGE}`);
      return 2;
    }
  }
  const trust = readTrust();
  const all = Object.entries(trust.steps ?? {});
  let chosen;
  if (opts.step) {
    chosen = all.filter(([n]) => n === opts.step);
    if (!chosen.length) {
      process.stderr.write(`verify: no step "${opts.step}" in tools/trust/trust.json (steps: ${all.map(([n]) => n).join(', ')})\n`);
      return 2;
    }
  } else chosen = all.filter(([n, s]) => opts.full || whenOf(n, s, trust) === 'fast');
  const startedAt = new Date().toISOString();
  const results = [];
  let counts = {};
  const shown = new Set(); // a host file line is printed once, not once per step (BRIEF-K6 item 1)
  for (const [name, step] of chosen) {
    const t0 = Date.now();
    const res = await runStep(trust, name, step, opts.full || Boolean(opts.step));
    const seconds = Math.round((Date.now() - t0) / 100) / 10;
    for (const n of res.notes.slice(0, 60)) {
      if (n.startsWith('host: ') && shown.has(n)) continue;
      shown.add(n);
      process.stdout.write(`  ${n}\n`);
    }
    if (res.notes.length > 60) process.stdout.write(`  ... and ${res.notes.length - 60} more\n`);
    process.stdout.write(`${res.ok ? 'ok  ' : 'FAIL'}  ${name}  ${seconds} s  ${res.summary}\n`);
    results.push({ name, ok: res.ok, seconds, summary: res.summary, noteCount: res.notes.length }); // the full count (K5 item 8c)
    if (res.counts) counts = { ...counts, ...res.counts };
  }
  // BRIEF-K7 item 9: a kit file that is not committed fails verify (a green run must prove the committed repo).
  if (!opts.step) {
    const t0 = Date.now();
    const nc = kitFilesNotCommitted();
    const ok = nc.length === 0 || opts.initRun;
    for (const f of nc.slice(0, 10)) process.stdout.write(`  ${opts.initRun ? 'note  ' : ''}kit-files: ${f} is not committed: commit the kit files (git add tools/trust tools/lint ops/jobs.json, then git commit)\n`);
    if (nc.length > 10) process.stdout.write(`  ... and ${nc.length - 10} more\n`);
    const summary = hubSafe(nc.length ? `${nc.length} kit files not committed${opts.initRun ? ' (init run)' : ''}` : '0 kit files not committed');
    const seconds = Math.round((Date.now() - t0) / 100) / 10;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'}  kit-files  ${seconds} s  ${summary}\n`);
    results.push({ name: 'kit-files', ok, seconds, summary, noteCount: Math.min(nc.length, 10) });
  }
  // BRIEF-K8 item 7a: the package.json of the root and of each unit must parse (B7: an init wrote an invalid one, and
  // no fast step read it). No package.json: no row.
  if (!opts.step) {
    const t0 = Date.now();
    const rels = [...new Set(['.', ...(trust.units ?? []).map((u) => u.dir)])].map((d) => (d === '.' ? 'package.json' : `${d}/package.json`)).filter((f) => existsSync(join(ROOT, f)));
    if (rels.length) {
      const bad = [];
      for (const f of rels) {
        try {
          JSON.parse(readFileSync(join(ROOT, f), 'utf8'));
        } catch (error) {
          bad.push(f);
          process.stdout.write(`  package-json: ${f} does not parse (${String(error.message).split('\n')[0]}): fix it (an npm or node run of this repo fails on it)\n`);
        }
      }
      const summary = hubSafe(`${bad.length} package.json files do not parse`);
      const seconds = Math.round((Date.now() - t0) / 100) / 10;
      process.stdout.write(`${bad.length ? 'FAIL' : 'ok  '}  package-json  ${seconds} s  ${summary}\n`);
      results.push({ name: 'package-json', ok: !bad.length, seconds, summary, noteCount: bad.length });
    }
  }
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  if (!opts.step) {
    const report = {
      schema: 'verify-report/v1',
      commit: gitHead(),
      startedAt,
      mode: opts.full ? 'full' : 'fast',
      steps: results,
      counts,
    };
    const rel = opts.full ? '.artifacts/verify-report.json' : '.artifacts/verify-fast-report.json';
    writeAtomic(join(ROOT, rel), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`report: ${rel}\n`);
  }
  process.stdout.write(failed.length ? `verify: FAILED (${failed.join(', ')})\n` : 'verify: ok\n');
  return failed.length ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`verify: ${error.stack || error.message}\n`);
  process.exitCode = 1;
}

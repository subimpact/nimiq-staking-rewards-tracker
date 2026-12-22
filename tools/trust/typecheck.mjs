#!/usr/bin/env node
// TypeScript layer (written by trust-kit): `tsc --noEmit -p <tsconfig>` per TypeScript unit, with the REPO's own
// typescript when it is installed, else the kit toolchain's. Old errors live in tools/lint/typecheck-baseline.json,
// keyed by file, TS code and message (no line numbers); shrink-only.
//
//   node tools/trust/typecheck.mjs --record   create (first time) or shrink the baseline
// Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

import { baselineNotes, compareKeyed, entriesFromFindings, shrinkKeyed, total } from './baseline.mjs';
import { hostPath, isMain, parseJsonc, readJsonOr, readTrust, result, ROOT, run, writeAtomic } from './lib.mjs';

export const BASELINE_REL = 'tools/lint/typecheck-baseline.json';
const DOC = 'tsc --noEmit errors that existed when trust-kit recorded this file. Keyed by file, TS code and message (no line numbers). Written only by trust-kit (init / record); never edit it by hand. It can only shrink.';

function tscFor(trust, unitDir) {
  for (const d of [unitDir, '.']) {
    const p = join(ROOT, d, 'node_modules/typescript/bin/tsc');
    if (existsSync(p)) return { bin: p, from: 'repo' };
  }
  const dir = hostPath('toolchain_node'); // only when the repo has no typescript; env TRUST_NODE_TOOLCHAIN wins
  return { bin: join(dir, 'node_modules/typescript/bin/tsc'), from: 'toolchain', dir };
}

/**
 * The projects to check for one tsconfig (BRIEF-K4 item 10). A solution file (`"files": []`, `references`, no
 * `include`) checks no source file itself (`tsc -p` exits 0), so each referenced project is checked too, with its
 * name in the finding key. A solution in a reference is expanded the same way. `tsc -b` is not used: it writes
 * .tsbuildinfo files into the repo. Returns [{ tsconfig, project }] (project null for the unit's own tsconfig).
 */
const readCfg = (rel) => {
  try {
    return parseJsonc(readFileSync(join(ROOT, rel), 'utf8'));
  } catch {
    return null; // tsc reports the config error
  }
};

/** compilerOptions.composite of a tsconfig, through relative `extends` (a package extends is not followed). */
function isComposite(rel, depth = 0) {
  const cfg = readCfg(rel);
  if (!cfg || depth > 8) return false;
  if (cfg.compilerOptions?.composite !== undefined) return cfg.compilerOptions.composite === true;
  const ext = Array.isArray(cfg.extends) ? cfg.extends : cfg.extends ? [cfg.extends] : [];
  return ext.reverse().some((e) => typeof e === 'string' && e.startsWith('.') && isComposite(posix.normalize(posix.join(posix.dirname(rel), e.endsWith('.json') ? e : `${e}.json`)), depth + 1));
}

export function projectsOf(tsconfig, seen = new Set(), skipped = []) {
  if (seen.has(tsconfig)) return [];
  seen.add(tsconfig);
  const out = [{ tsconfig, project: seen.size === 1 ? null : tsconfig }];
  const cfg = readCfg(tsconfig);
  if (!cfg) return out;
  const solution = Array.isArray(cfg.files) && cfg.files.length === 0 && cfg.include === undefined && Array.isArray(cfg.references) && cfg.references.length > 0;
  if (!solution) return out;
  for (const r of cfg.references) {
    if (typeof r?.path !== 'string') continue;
    let p = posix.normalize(posix.join(posix.dirname(tsconfig), r.path));
    if (!p.endsWith('.json')) p = posix.join(p, 'tsconfig.json');
    if (!existsSync(join(ROOT, p))) continue;
    // A composite project needs the built .d.ts files of its references (tsc -p gives TS6305 without them), and
    // only `tsc --build` builds them (it writes into the repo). The kit leaves it to the repo's own build check.
    if (isComposite(p)) {
      skipped.push(p);
      continue;
    }
    out.push(...projectsOf(p, seen, skipped).map((x) => ({ ...x, project: x.tsconfig })));
  }
  return out;
}

/**
 * BRIEF-K7 item 10e: an Astro unit's types depend on the git-ignored .astro/ folder (content collections, astro:env),
 * so the count was not the same in a fresh worktree and after a build. The repo's own `astro sync` writes .astro/
 * before each tsc run (telemetry off), so both give the same count. With no astro binary in node_modules: a note.
 * A sync that changes a file outside .astro/ is named in a note (the kit changes no product file itself).
 */
function astroSync(u, notes) {
  const bin = [u.dir, '.'].map((d) => join(ROOT, d, 'node_modules/.bin/astro')).find((p) => existsSync(p));
  if (!bin) {
    notes.push(`note  typecheck: ${u.dir}: no node_modules/.bin/astro, so astro sync did not run: the count can differ with and without .astro/ (install the dependencies)`);
    return;
  }
  const status = () => new Set(run('git', ['status', '--porcelain', '--untracked-files=all'], { timeoutS: 60 }).stdout.split('\n').filter(Boolean));
  const before = status();
  const r = run(bin, ['sync'], { cwd: join(ROOT, u.dir), timeoutS: 300, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' } });
  if (r.code !== 0) notes.push(`note  typecheck: ${u.dir}: astro sync failed (exit ${r.code ?? 'none'}): ${`${r.stdout}${r.stderr}`.trim().split('\n').slice(-1)[0] ?? ''}`);
  const changed = [...status()].filter((l) => !before.has(l) && !/(^|\/)\.astro\//.test(l.slice(3)));
  if (changed.length) notes.push(`note  typecheck: ${u.dir}: astro sync changed ${changed.map((l) => l.slice(3)).join(', ')}: commit the file or git-ignore it`);
}

/** Run tsc for every unit. Returns { findings, problems }. */
export function runTsc(trust) {
  const findings = [];
  const problems = [];
  const notes = [];
  for (const u of trust.units.filter((x) => x.tsconfig)) {
    const tsc = tscFor(trust, u.dir);
    if (!existsSync(tsc.bin)) {
      problems.push(`typecheck: toolchain missing: ${tsc.dir}; run: ask the orchestrator to install the kit toolchains (host file toolchain_node)`);
      continue;
    }
    if (u.stack === 'astro') astroSync(u, notes);
    const skipped = [];
    for (const p of projectsOf(u.tsconfig, new Set(), skipped)) tscOne(tsc, p, findings, problems);
    if (skipped.length) notes.push(`note  typecheck: ${u.tsconfig} references ${skipped.length} composite projects (${skipped.join(', ')}): tsc -p cannot check them without their built references, so the kit does not check them (the repo's own tsc --build does)`);
  }
  return { findings, problems, notes };
}

/** One tsc run (one tsconfig); findings of a referenced project carry its name. */
function tscOne(tsc, { tsconfig, project }, findings, problems) {
  const cfg = readFileSync(join(ROOT, tsconfig), 'utf8');
  const args = [tsc.bin, '--noEmit', '-p', tsconfig, '--pretty', 'false'];
  if (!/"composite"\s*:\s*true/.test(cfg) && !/"incremental"\s*:\s*true/.test(cfg)) args.push('--incremental', 'false');
  const r = run(process.execPath, args, { timeoutS: 900 });
  if (r.timedOut) {
    problems.push(`typecheck: tsc timed out on ${tsconfig}`);
    return;
  }
  let parsed = 0;
  const other = [];
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (m) {
      parsed += 1;
      const file = posix.normalize(m[1].replace(`${ROOT}/`, ''));
      findings.push({ ...(project ? { project } : {}), file, line: Number(m[2]), code: m[4], message: m[5].trim() });
    } else if (/^error TS\d+/.test(line) || /^.+: error TS\d+/.test(line)) other.push(line.trim());
  }
  if (other.length) problems.push(`typecheck: ${tsconfig}: config error: ${other[0]} (fix the tsconfig; see trust-kit docs/RULES.md#typecheck)`);
  else if (r.code !== 0 && parsed === 0) problems.push(`typecheck: tsc exit ${r.code} on ${tsconfig} with no parsed errors: ${`${r.stdout}${r.stderr}`.trim().split('\n')[0] ?? ''}`);
}

export async function runStep({ trust }) {
  const { findings, problems, notes: skipNotes } = runTsc(trust);
  if (problems.length) return result(false, `${problems.length} problems`, [...problems, ...skipNotes]);
  const base = readJsonOr(join(ROOT, BASELINE_REL), null);
  if (!base) return result(false, 'baseline missing (1 file)', [`typecheck: ${BASELINE_REL} is missing: run trust-kit record ${trust.repo?.name} typecheck`]);
  const cmp = compareKeyed(findings, base.entries ?? []);
  const notes = [...baselineNotes('typecheck', trust.repo?.name ?? '<repo>', cmp), ...skipNotes];
  const ok = cmp.fresh.length === 0 && cmp.stale.length === 0;
  return result(ok, `${findings.length} errors, baseline ${total(base.entries ?? [])}, ${cmp.fresh.length} new, ${cmp.stale.length} stale`, notes, { counts: { typecheckBaseline: total(base.entries ?? []) } });
}

export function record(trust = readTrust()) {
  const { findings, problems } = runTsc(trust);
  if (problems.length) return { ok: false, message: problems.join('; ') };
  const file = join(ROOT, BASELINE_REL);
  const base = readJsonOr(file, null);
  const entries = base && !base.pending ? shrinkKeyed(findings, base.entries ?? []) : entriesFromFindings(findings);
  writeAtomic(file, `${JSON.stringify({ _doc: DOC, total: total(entries), entries }, null, 2)}\n`);
  return { ok: true, message: `typecheck: ${base ? 'shrunk to' : 'recorded'} ${total(entries)} errors in ${BASELINE_REL}` };
}

if (isMain(import.meta)) {
  if (process.argv.includes('--record')) {
    const r = record();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
  } else {
    const r = await runStep({ trust: readTrust() });
    for (const n of r.notes) console.log(n);
    console.log(`typecheck: ${r.summary}`);
    process.exitCode = r.ok ? 0 : 1;
  }
}

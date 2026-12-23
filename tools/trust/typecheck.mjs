#!/usr/bin/env node
// TypeScript layer (written by trust-kit): `tsc --noEmit -p <tsconfig>` per TypeScript unit, with the REPO's own
// typescript when it is installed, else the kit toolchain's. Old errors live in tools/lint/typecheck-baseline.json,
// keyed by file, TS code and message (no line numbers); shrink-only.
//
//   node tools/trust/typecheck.mjs --record   create (first time) or shrink the baseline
// Node built-ins only.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';

import { baselineNotes, compareWithPaths, entriesFromFindings, pathRekeys, shrinkKeyed, total } from './baseline.mjs';
import { hostPath, isMain, parseJsonc, readJsonOr, readTrust, relFile, result, ROOT, rootForms, run, withRootToken, writeAtomic } from './lib.mjs';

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

/** Does the tsconfig, through relative `extends`, extend a package (`@tsconfig/x`, `astro/tsconfigs/strict`)? */
function extendsPackage(rel, depth = 0) {
  const cfg = readCfg(rel);
  if (!cfg || depth > 8) return false;
  const ext = Array.isArray(cfg.extends) ? cfg.extends : cfg.extends ? [cfg.extends] : [];
  return ext.some((e) => typeof e === 'string' && (!e.startsWith('.') || extendsPackage(posix.normalize(posix.join(posix.dirname(rel), e.endsWith('.json') ? e : `${e}.json`)), depth + 1)));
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
function astroSync(u, notes, writes = []) {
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
  writes.push(...changed.map((l) => l.slice(3))); // repo code: verify names it in a note, not as a kit write (K9 item 2)
  if (changed.length) notes.push(`note  typecheck: ${u.dir}: astro sync changed ${changed.map((l) => l.slice(3)).join(', ')}: commit the file or git-ignore it`);
}

/** Run tsc for every unit. Returns { findings, problems }. */
export function runTsc(trust) {
  const findings = [];
  const problems = [];
  const notes = [];
  const repoWrites = [];
  for (const u of trust.units.filter((x) => x.tsconfig)) {
    const tsc = tscFor(trust, u.dir);
    if (!existsSync(tsc.bin)) {
      problems.push(`typecheck: toolchain missing: ${tsc.dir}; run: ask the orchestrator to install the kit toolchains (host file toolchain_node)`);
      continue;
    }
    if (u.stack === 'astro') astroSync(u, notes, repoWrites);
    const skipped = [];
    for (const p of projectsOf(u.tsconfig, new Set(), skipped)) tscOne(tsc, p, findings, problems, notes);
    if (skipped.length) notes.push(`note  typecheck: ${u.tsconfig} references ${skipped.length} composite projects (${skipped.join(', ')}): tsc -p cannot check them without their built references, so the kit does not check them (the repo's own tsc --build does)`);
  }
  return { findings, problems, notes, repoWrites };
}

/**
 * BRIEF-K9 item 2: a check never writes into the repo. `tsc --noEmit` writes a .tsbuildinfo file next to the tsconfig (or
 * at its tsBuildInfoFile) when incremental or composite is on, also through `extends`. Measured with typescript 5.9:
 * `--incremental false` stops it for incremental; a composite project refuses that (TS6379) and still writes, so a
 * composite project gets `--tsBuildInfoFile` in a temp folder (the same check, the file outside the repo). A composite
 * key in the extends of a package is read with `tsc --showConfig` first.
 */
const COMPOSITE_REFUSED = /error TS6379\b/;
function tscRun(tsc, tsconfig) {
  const base = [tsc.bin, '--noEmit', '-p', tsconfig, '--pretty', 'false'];
  const inTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-tsc-'));
    try {
      return run(process.execPath, [...base, '--tsBuildInfoFile', join(dir, 'tsbuildinfo')], { timeoutS: 900 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  if (isComposite(tsconfig)) return inTemp();
  // composite through the extends of a package, which the kit does not read: tsc --showConfig resolves it (a composite
  // project refuses --incremental false with TS6379 AND still writes the file, so this must be known before the run).
  if (extendsPackage(tsconfig)) {
    const shown = run(process.execPath, [tsc.bin, '--showConfig', '-p', tsconfig], { timeoutS: 300 });
    try {
      if (JSON.parse(shown.stdout).compilerOptions?.composite === true) return inTemp();
    } catch {
      // no config shown: tsc reports the config error in the run below
    }
  }
  const r = run(process.execPath, [...base, '--incremental', 'false'], { timeoutS: 900 });
  return COMPOSITE_REFUSED.test(`${r.stdout}\n${r.stderr}`) ? inTemp() : r;
}

/**
 * BRIEF-K11 item 2: a type check that cannot run is never a baseline. `tsc` (executeCommandLine,
 * emitFilesAndReportErrors) reports the config file diagnostics, then the syntactic diagnostics; only when there are
 * none, the option and the global diagnostics; and only when those are none too, the semantic diagnostics. So one
 * syntactic, option or global diagnostic hides every type error of the project. The same flow, run through the
 * typescript API of the same tsc, names these stoppers (kind, file, line, code). Returns { list } or { error }.
 */
const FLOW = String.raw`
const ts = require(process.argv[1]);
const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} };
const cfg = ts.getParsedCommandLineOfConfigFile(process.argv[2], { noEmit: true }, host);
if (!cfg) { console.log('[]'); process.exit(0); }
const program = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, projectReferences: cfg.projectReferences, configFileParsingDiagnostics: ts.getConfigFileParsingDiagnostics(cfg) });
const out = [];
const add = (kind, list) => { for (const d of list) out.push({ kind, file: d.file ? d.file.fileName : null, line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0, code: 'TS' + d.code, message: ts.flattenDiagnosticMessageText(d.messageText, ' | ').split(' | ')[0] }); };
const syn = program.getSyntacticDiagnostics();
add('syntactic', syn);
if (!syn.length) { add('option', program.getOptionsDiagnostics()); add('global', program.getGlobalDiagnostics()); }
console.log(JSON.stringify(out));
`;
export function stoppers(tsc, tsconfig) {
  const lib = join(dirname(dirname(tsc.bin)), 'lib/typescript.js');
  if (!existsSync(lib)) return { error: `no ${lib}` };
  const r = run(process.execPath, ['-e', FLOW, lib, join(ROOT, tsconfig)], { timeoutS: 900 });
  try {
    const roots = rootForms();
    return { list: JSON.parse(r.stdout.trim().split('\n').pop()).map((d) => ({ ...d, file: d.file ? posix.normalize(relFile(d.file, roots)) : null })) };
  } catch {
    return { error: `the typescript API did not answer (exit ${r.code ?? 'none'}): ${`${r.stderr}`.trim().split('\n')[0] ?? ''}` };
  }
}

/** The repair for a diagnostic that stops tsc before the semantic check (BRIEF-K11 item 2). */
export function stopRepair(d, tsconfig) {
  if (/Option 'baseUrl' is deprecated/.test(d.message)) return `remove baseUrl from ${d.file ?? tsconfig} and write each paths entry relative to the tsconfig ("@x/*": ["./src/x/*"]); ignoreDeprecations only hides the error until TypeScript 7`;
  if (/is deprecated|has been removed/.test(d.message)) return `replace or remove the deprecated option in ${d.file ?? tsconfig}; ignoreDeprecations only hides the error until the next major version`;
  if (d.kind === 'syntactic') return `fix the syntax error in ${d.file}`;
  if (d.kind === 'global') return `fix lib, types or noLib in ${tsconfig} so that tsc finds the global types`;
  return `fix the compiler option in ${d.file ?? tsconfig}`;
}

/** A solution file (`"files": []`, references, no include) checks no source file itself (projectsOf). */
const isSolution = (tsconfig) => {
  const cfg = readCfg(tsconfig);
  return Boolean(cfg) && Array.isArray(cfg.files) && cfg.files.length === 0 && cfg.include === undefined && Array.isArray(cfg.references) && cfg.references.length > 0;
};

/** One tsc run (one tsconfig); findings of a referenced project carry its name. */
function tscOne(tsc, { tsconfig, project }, findings, problems, notes = []) {
  const r = tscRun(tsc, tsconfig);
  if (r.timedOut) {
    problems.push(`typecheck: tsc timed out on ${tsconfig}`);
    return;
  }
  let parsed = 0;
  const other = [];
  const roots = rootForms();
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (m) {
      parsed += 1;
      // BRIEF-K9 item 1: the repo root in a file name or a message (`typeof import("/x/repo/src/a")`) is one token.
      const file = posix.normalize(relFile(m[1], roots));
      findings.push({ ...(project ? { project } : {}), file, line: Number(m[2]), code: m[4], message: withRootToken(m[5].trim(), roots) });
    } else if (/^error TS\d+/.test(line) || /^.+: error TS\d+/.test(line)) other.push(line.trim());
  }
  if (other.length) problems.push(`typecheck: ${tsconfig}: config error: ${other[0]} (fix the tsconfig; see trust-kit docs/RULES.md#typecheck)`);
  else if (r.code !== 0 && parsed === 0) problems.push(`typecheck: tsc exit ${r.code} on ${tsconfig} with no parsed errors: ${`${r.stdout}${r.stderr}`.trim().split('\n')[0] ?? ''}`);
  if (!parsed) return; // no finding: nothing stopped tsc (a stopper is itself an error), or the config error above
  // BRIEF-K11 item 2: a finding in a tsconfig file, and each diagnostic that stops tsc before the semantic check, is
  // never a finding to record: it is a problem (init, record and the step refuse it), with the repair.
  const mine = findings.filter((f) => (f.project ?? null) === project);
  const stop = stoppers(tsc, tsconfig);
  const list = [...(stop.list ?? [])];
  for (const f of mine) if (/\.json$/.test(f.file) && !list.some((d) => d.file === f.file && d.code === f.code)) list.push({ kind: 'tsconfig', file: f.file, line: f.line, code: f.code, message: f.message });
  if (stop.error) notes.push(`note  typecheck: ${tsconfig}: the kit could not tell which errors stop tsc (${stop.error}); only a finding in a tsconfig file is refused`);
  if (!list.length) return;
  // A solution file checks no source file, so its stopper hides no type error: its references are checked on their own.
  if (isSolution(tsconfig)) {
    for (const d of list) notes.push(`note  typecheck: ${d.file ?? tsconfig}${d.line ? `:${d.line}` : ''} ${d.code} stops tsc in the solution file ${tsconfig}, which checks no source file (its references are checked on their own), so it hides no type error and may stay in the baseline; repair: ${stopRepair(d, tsconfig)}`);
    return;
  }
  const hides = (d) => (d.kind === 'tsconfig' ? 'is a finding in a tsconfig file' : `is a ${d.kind} diagnostic: tsc stops before the semantic check, so it reports no type error of this project`);
  for (const d of list) problems.push(`typecheck: ${tsconfig}: ${d.file ?? '(no file)'}${d.line ? `:${d.line}` : ''} ${d.code} ${hides(d)}; it is never a baseline entry: ${stopRepair(d, tsconfig)} (${d.message}; see trust-kit docs/RULES.md#typecheck)`);
}

export async function runStep({ trust }) {
  const { findings, problems, notes: skipNotes, repoWrites } = runTsc(trust);
  if (problems.length) return result(false, `${problems.length} problems`, [...problems, ...skipNotes], { repoWrites });
  const base = readJsonOr(join(ROOT, BASELINE_REL), null);
  if (!base) return result(false, 'baseline missing (1 file)', [`typecheck: ${BASELINE_REL} is missing: run trust-kit record ${trust.repo?.name} typecheck`]);
  const cmp = compareWithPaths(findings, base.entries ?? []);
  const notes = [...baselineNotes('typecheck', trust.repo?.name ?? '<repo>', cmp), ...skipNotes];
  const ok = cmp.fresh.length === 0 && cmp.stale.length === 0 && cmp.paths.length === 0;
  return result(ok, `${findings.length} errors, baseline ${total(base.entries ?? [])}, ${cmp.fresh.length} new, ${cmp.stale.length} stale${cmp.paths.length ? `, ${cmp.paths.length} with a folder` : ''}`, notes, { counts: { typecheckBaseline: total(base.entries ?? []) }, repoWrites });
}

export function record(trust = readTrust()) {
  const { findings, problems } = runTsc(trust);
  if (problems.length) return { ok: false, message: problems.join('; ') };
  const file = join(ROOT, BASELINE_REL);
  const base = readJsonOr(file, null);
  // BRIEF-K11 item 2: a baseline that holds an entry of a tsconfig file that is no solution file was recorded while tsc
  // stopped before the semantic check (a blind baseline, such as tsconfig.json TS5101): it is no baseline, so the first
  // record after the repair records from zero.
  const blind = base && !base.pending ? (base.entries ?? []).filter((e) => /\.json$/.test(e.file ?? '') && !isSolution(e.project ?? e.file)) : [];
  const fresh = !base || base.pending || blind.length > 0;
  const rekeyed = !fresh ? pathRekeys(findings, base.entries ?? []).length : 0;
  const entries = !fresh ? shrinkKeyed(findings, base.entries ?? []) : entriesFromFindings(findings);
  writeAtomic(file, `${JSON.stringify({ _doc: DOC, total: total(entries), entries }, null, 2)}\n`);
  const paths = rekeyed ? `; ${rekeyed} entries now use the token <repo-root> instead of a checkout folder` : '';
  if (blind.length) return { ok: true, message: `typecheck: the old baseline held ${blind.map((e) => `${e.file} ${e.code}`).join(', ')}, recorded while tsc stopped before the semantic check: recorded again from zero: ${total(entries)} errors in ${BASELINE_REL}` };
  return { ok: true, message: `typecheck: ${base ? 'shrunk to' : 'recorded'} ${total(entries)} errors in ${BASELINE_REL}${paths}` };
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

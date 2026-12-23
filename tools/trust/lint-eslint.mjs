#!/usr/bin/env node
// ESLint layer (written by trust-kit). ESLint comes from the kit's pinned toolchain (host file toolchain_node);
// old findings are bulk suppressions in tools/lint/eslint-suppressions.json (shrink-only).
//
//   node tools/trust/lint-eslint.mjs --record   create the suppressions (first time) or prune them (shrink only)
// As a verify step: through tools/trust/step.mjs. Node built-ins only.
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { globEscape, hostPath, isMain, lintFiles, readJsonOr, readTrust, relTo, result, ROOT, run, writeAtomic } from './lib.mjs';

export const SUPPRESSIONS_REL = 'tools/lint/eslint-suppressions.json';
const CONFIG_REL = 'tools/lint/eslint.config.mjs';
const JS_STACKS = new Set(['node-ts', 'node-js', 'astro', 'static']);

export function eslintBin(trust) {
  const dir = hostPath('toolchain_node'); // env TRUST_NODE_TOOLCHAIN wins (BRIEF-K6 item 1)
  return { dir, bin: join(dir, 'node_modules/eslint/bin/eslint.js') };
}

export function suppressionTotal(root = ROOT) {
  const s = readJsonOr(join(root, SUPPRESSIONS_REL), {});
  let n = 0;
  for (const rules of Object.values(s)) for (const r of Object.values(rules)) n += r.count ?? 0;
  return n;
}

function targets(trust) {
  return [...new Set(trust.units.filter((u) => JS_STACKS.has(u.stack)).map((u) => u.dir))];
}

const LINTED = /\.(js|mjs|cjs|jsx|ts|tsx|mts|cts)$/;

/** The untracked paths that `git ls-files --others --exclude-standard <flags>` lists ([] when git fails). */
function gitOthers(root, flags) {
  const r = run('git', ['ls-files', '-z', '--others', '--exclude-standard', ...flags], { cwd: root, timeoutS: 120 });
  if (r.code !== 0) return [];
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * ESLint ignore patterns for the untracked paths. ESLint walks the unit folders and does not read .gitignore.
 * - ignored true (BRIEF-K4 item 4): the files and folders that git ignores (.next/, out/, mcp/dist-test/, ...).
 * - ignored false (BRIEF-R1 A1): the untracked files and folders that git does not ignore, so that only the git index
 *   (committed and staged files) is linted. Untracked scripts in a main tree (a media/ folder of helper scripts) are not project code.
 * git lists a wholly untracked folder once (--directory), and a folder that holds a tracked file is never listed
 * whole, so the set of tracked files does not change. The paths are literal: their glob characters are escaped.
 */
export function untrackedPatterns(root = ROOT, { ignored = false } = {}) {
  return gitOthers(root, [...(ignored ? ['--ignored'] : []), '--directory']).filter((p) => p && (p.endsWith('/') || LINTED.test(p))).map(globEscape);
}

export const gitIgnoredPatterns = (root = ROOT) => untrackedPatterns(root, { ignored: true });

function eslint(trust, extra, { timeoutS = 900, suppressions = true } = {}) {
  const { bin } = eslintBin(trust);
  const ignored = [...gitIgnoredPatterns(), ...untrackedPatterns()].flatMap((p) => ['--ignore-pattern', p]);
  return run(process.execPath, [bin, '-c', CONFIG_REL, ...(suppressions ? ['--suppressions-location', SUPPRESSIONS_REL] : []),
    '--no-error-on-unmatched-pattern', '--no-warn-ignored', ...ignored, ...extra, ...targets(trust)], { timeoutS });
}

/**
 * BRIEF-R1 A1: the untracked files (not ignored by git) that ESLint would lint if they were in the index: JS and TS
 * files inside the unit folders that the kit config does not ignore (trust-kit/ignores, lint.ignore). The config
 * decides through ESLint's own isPathIgnored. Sorted. When the ESLint API cannot load, the kit ignore rules are not
 * applied to the list (the note can then count too many files; the lint run itself is not changed).
 */
export async function untrackedLintable(trust, root = ROOT) {
  const dirs = targets(trust);
  const inUnit = (p) => dirs.some((d) => d === '.' || p.startsWith(`${d}/`));
  const found = gitOthers(root, []).filter((p) => LINTED.test(p) && inUnit(p)).sort();
  if (!found.length) return [];
  let api;
  try {
    const { ESLint } = createRequire(join(eslintBin(trust).dir, 'package.json'))('eslint');
    api = new ESLint({ cwd: root, overrideConfigFile: join(root, CONFIG_REL) });
  } catch {
    return found;
  }
  const out = [];
  for (const p of found) {
    try {
      if (!(await api.isPathIgnored(join(root, p)))) out.push(p);
    } catch {
      out.push(p);
    }
  }
  return out;
}

/** The one note line for untracked files that are not linted, or null when there are none. */
export function untrackedNote(paths) {
  if (!paths.length) return null;
  return `note  eslint: ${paths.length} untracked files are not linted (only the git index is linted): ${paths.slice(0, 3).join(', ')}; git add a file to lint it`;
}

const UNUSED_DIRECTIVE = new RegExp(`^Unused ${['eslint', 'disable'].join('-')} directive \\(no problems were reported from ((?:'[^']+'(?:,? (?:or )?)?)+)\\)`);

/** The rule names of an unused-disable-directive message, or null when the directive names no rule. */
export function unusedDirectiveRules(m) {
  if (m.ruleId || m.fatal) return null;
  const x = UNUSED_DIRECTIVE.exec(m.message);
  return x ? [...x[1].matchAll(/'([^']+)'/g)].map((y) => y[1]) : null;
}

const enabled = (v) => {
  const sev = Array.isArray(v) ? v[0] : v;
  return sev === 1 || sev === 2 || sev === 'warn' || sev === 'error';
};

/**
 * BRIEF-K2 item 3: an unused disable directive is reported only when one of its rules is enabled by the kit
 * config for that file. A directive for a rule the kit does not enable (an owner's old `no-new-func` comment) is
 * none of the kit's business. The enabled rules come from `eslint --print-config <file>` (one run per such file).
 */
function kitRulesFor(trust, file) {
  const { bin } = eslintBin(trust);
  const r = run(process.execPath, [bin, '-c', CONFIG_REL, '--print-config', file], { timeoutS: 300 });
  try {
    const rules = JSON.parse(r.stdout).rules ?? {};
    return new Set(Object.entries(rules).filter(([, v]) => enabled(v)).map(([k]) => k));
  } catch {
    return null; // unknown: keep the finding
  }
}

export async function runStep({ trust }) {
  const { dir, bin } = eslintBin(trust);
  if (!existsSync(bin)) return result(false, 'toolchain missing (1 path)', [`eslint: toolchain missing: ${dir}; run: ask the orchestrator to install the kit toolchains (host file toolchain_node) (verify needs eslint at ${bin})`]);
  if (!targets(trust).length) return result(true, '0 errors, 0 files (no JS units)');
  if (!existsSync(join(ROOT, SUPPRESSIONS_REL))) return result(false, 'baseline missing (1 file)', [`eslint: ${SUPPRESSIONS_REL} is missing: run trust-kit init again (it records today's findings)`]);
  const r = eslint(trust, ['--pass-on-unpruned-suppressions', '--format', 'json']);
  if (r.timedOut) return result(false, 'timed out (1 run)', ['eslint: timed out; raise steps.eslint.timeout_s in trust.json only with a reason']);
  let results;
  try {
    results = JSON.parse(r.stdout);
  } catch {
    const why = `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(0, 8);
    return result(false, `eslint gave no JSON, exit ${r.code}`, why.map((l) => `eslint: ${l}`));
  }
  const notes = [];
  let errors = 0;
  let ignoredDirectives = 0;
  const suppressed = new Map(); // file \0 rule -> count of bulk-suppressed messages
  for (const res of results) {
    const file = relTo(ROOT, res.filePath);
    let kitRules;
    for (const m of res.messages) {
      const named = unusedDirectiveRules(m);
      if (named) {
        kitRules ??= kitRulesFor(trust, file);
        if (kitRules && !named.some((n) => kitRules.has(n))) {
          ignoredDirectives += 1;
          continue;
        }
      }
      if (m.severity === 2 || m.fatal) {
        errors += 1;
        const rule = m.ruleId ?? (m.fatal ? 'parse-error' : 'unused-disable-directive');
        notes.push(`eslint: ${file}:${m.line ?? 0} ${rule} ${m.message.split('\n')[0]}: fix it in this change (new code must be clean; see trust-kit docs/RULES.md#eslint)`);
      }
    }
    for (const m of res.suppressedMessages ?? []) {
      if (!m.suppressions?.some((x) => x.kind === 'file')) continue;
      const k = `${file}\u0000${m.ruleId}`;
      suppressed.set(k, (suppressed.get(k) ?? 0) + 1);
    }
  }
  const sup = readJsonOr(join(ROOT, SUPPRESSIONS_REL), {});
  let stale = 0;
  let total = 0;
  const outside = outsideLint(trust, sup);
  if (outside.files.length) {
    stale += outside.entries;
    notes.push(`eslint: ${outside.entries} baseline entries of ${outside.files.length} files that the lint file list leaves out (trust.json lint.ignore, or not in git): ${outside.files.slice(0, 3).join(', ')}${outside.files.length > 3 ? ', ...' : ''}: run trust-kit record ${trust.repo?.name ?? '<repo>'} eslint (it removes them), and commit it (see trust-kit docs/RULES.md#baselines)`);
  }
  for (const [file, rules] of Object.entries(sup)) {
    if (outside.files.includes(file)) {
      for (const r of Object.values(rules)) total += r.count;
      continue;
    }
    for (const [rule, { count }] of Object.entries(rules)) {
      total += count;
      const n = suppressed.get(`${file}\u0000${rule}`) ?? 0;
      if (n === 0) {
        stale += 1;
        notes.push(`eslint: stale baseline entry ${file} ${rule} no longer occurs (good): run trust-kit record ${trust.repo?.name ?? '<repo>'} eslint to shrink ${SUPPRESSIONS_REL}, and commit it (see trust-kit docs/RULES.md#baselines)`);
      } else if (n < count) {
        notes.push(`note  eslint: ${file} ${rule} dropped from ${count} to ${n}: run trust-kit record ${trust.repo?.name ?? '<repo>'} eslint to shrink the baseline`);
      }
    }
  }
  const supCount = [...suppressed.values()].reduce((a, b) => a + b, 0);
  const ok = errors === 0 && stale === 0 && (r.code === 0 || r.code === 1);
  if (ignoredDirectives) notes.push(`note  eslint: ${ignoredDirectives} unused disable directives name rules that the kit does not enable (not checked)`);
  const untracked = untrackedNote(await untrackedLintable(trust));
  if (untracked) notes.push(untracked);
  return result(ok, `${errors} errors, ${supCount} suppressed, ${stale} stale, ${results.length} files`, notes, { counts: { eslintSuppressions: total } });
}

/**
 * BRIEF-K9 item 3: the suppression entries of files that the lint file list (lib.mjs lintFiles) does not hold: a file
 * of trust.json lint.ignore, or a file that git no longer tracks. ESLint never lints them, so its prune keeps them.
 */
export function outsideLint(trust, sup, root = ROOT) {
  const keep = new Set(lintFiles(trust, root).files);
  const files = Object.keys(sup).filter((f) => !keep.has(f)).sort();
  const entries = files.reduce((n, f) => n + Object.keys(sup[f] ?? {}).length, 0);
  return { files, entries };
}

const UNTYPED = /was not found by the project service|not included in .*tsconfig|parserOptions\.project/;

/** TypeScript files that no tsconfig includes (the typed parser cannot load them), from ESLint JSON results. */
function untypedFrom(results) {
  return results.filter((res) => res.messages.some((m) => m.fatal && UNTYPED.test(m.message))).map((res) => relTo(ROOT, res.filePath)).sort();
}

/**
 * Create the suppressions file (first time) or prune it (only lowers). On the first record, TypeScript files that
 * are in no tsconfig go into trust.json lint.untyped (linted without type information), then the record runs again.
 * Returns { ok, message }.
 */
export function record(trust = readTrust()) {
  const { dir, bin } = eslintBin(trust);
  if (!existsSync(bin)) return { ok: false, message: `toolchain missing: ${dir}; run: ask the orchestrator to install the kit toolchains (host file toolchain_node)` };
  if (!targets(trust).length) return { ok: true, message: 'eslint: no JS units, nothing to record' };
  const file = join(ROOT, SUPPRESSIONS_REL);
  const first = !existsSync(file);
  let r = eslint(trust, [first ? '--suppress-all' : '--prune-suppressions', '--format', 'json'], {});
  let note = '';
  if (first) {
    let results = [];
    try {
      results = JSON.parse(r.stdout);
    } catch {
      results = [];
    }
    // File names go into lint.untyped as escaped globs: ESLint reads `functions/s/[slug].ts` as a glob with a
    // character class, which matches no file (BRIEF-K4 item 6).
    const untyped = untypedFrom(results).map(globEscape).filter((f) => !(trust.lint?.untyped ?? []).includes(f));
    if (untyped.length) {
      const t = readTrust();
      t.lint = { ...t.lint, untyped: [...new Set([...(t.lint?.untyped ?? []), ...untyped])].sort() };
      writeAtomic(join(ROOT, 'tools/trust/trust.json'), `${JSON.stringify(t, null, 2)}\n`);
      if (existsSync(file)) rmSync(file);
      r = eslint(t, ['--suppress-all', '--format', 'json']);
      note = `; ${untyped.length} TypeScript files are in no tsconfig, linted without type information (trust.json lint.untyped)`;
    }
  }
  if (r.timedOut) return { ok: false, message: 'eslint timed out while recording' };
  if (!existsSync(file)) {
    // ESLint writes no file when there is nothing to suppress.
    writeAtomic(file, '{}\n');
  }
  try {
    JSON.parse(r.stdout);
  } catch {
    return { ok: false, message: `eslint failed while recording (exit ${r.code}): ${`${r.stderr}${r.stdout}`.trim().split('\n').slice(0, 3).join(' | ')}` };
  }
  // BRIEF-K9 item 3: the entries of files outside the lint file list go (ESLint's prune keeps them); never one more.
  const sup = readJsonOr(file, {});
  const outside = outsideLint(readTrust(), sup);
  if (outside.files.length) {
    const before = suppressionTotal();
    for (const f of outside.files) delete sup[f];
    writeAtomic(file, `${JSON.stringify(sup, null, 2)}\n`);
    note += `; removed ${outside.entries} entries (${before - suppressionTotal()} findings) of ${outside.files.length} files that the lint file list leaves out (trust.json lint.ignore, or not in git)`;
  }
  const n = suppressionTotal();
  return { ok: true, message: `eslint: ${first ? 'recorded' : 'shrunk to'} ${n} suppressed findings in ${SUPPRESSIONS_REL}${note}` };
}

if (isMain(import.meta)) {
  if (process.argv.includes('--record')) {
    const r = record();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
  } else {
    const r = await runStep({ trust: readTrust() });
    for (const n of r.notes) console.log(n);
    console.log(`eslint: ${r.summary}`);
    process.exitCode = r.ok ? 0 : 1;
  }
}


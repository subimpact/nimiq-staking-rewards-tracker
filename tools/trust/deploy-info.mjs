#!/usr/bin/env node
// Helper of deploy-guard.sh (written by trust-kit): prints "<repo name>\t<target>" for the ledger.
// The target comes from the arguments of the deploy script that runs the guard (its process is the guard's
// parent): TRUST_DEPLOY_TARGET wins; then trust.json deploy.targets ({"<regex>": "<target>"}); then
// "production" when an argument matches /prod/i; else "default". Node built-ins only.
//
//   node deploy-info.mjs --dirty   (BRIEF-K5 item 3) the clean-tree check with trust.json deploy.dirty_ok: prints
//   "NOTE <path>" for each dirty file that dirty_ok lists, "DIRTY <status line>" for each other dirty tracked file,
//   "ERROR <reason>" for a config error. Exit 0: go on; 3: other dirty files; 4: config error (fail closed). The
//   guard refuses on every other exit code too (a crash is exit 1).
//   (BRIEF-K8 item 2) It also counts the files that git neither tracks nor ignores, minus trust.json
//   deploy.untracked_ok, and prints "UNOTE <line>" (deploy.untracked "note", the default) or "UBLOCK <line>" ("block")
//   when there is one. A bad deploy.untracked or untracked_ok, and a git status that fails, are config errors (exit 4).
//   (BRIEF-K8 item 3) With trust.json deploy.dry_run_env { name, values } and the caller's variable equal to one of the
//   values, it prints "DRYRUN <name>=<value>": the guard does every check and writes no ledger line. A bad key: exit 4.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { hostPath, KIT_PATHS, readTrust, ROOT, run, shownPath, TRUST_REL, untrackedFiles } from './lib.mjs';

export function deployArgs(cmdline) {
  const parts = cmdline.split('\0').filter((x) => x !== '');
  let i = 1; // parts[0] is the interpreter
  while (i < parts.length && parts[i].startsWith('-')) i += 1; // interpreter options (bash -e ...)
  return parts.slice(i + 1); // parts[i] is the script itself
}

export function targetOf(args, targets = {}, env = process.env) {
  if (env.TRUST_DEPLOY_TARGET) return env.TRUST_DEPLOY_TARGET.replace(/[^\w.-]/g, '_');
  for (const [re, name] of Object.entries(targets)) {
    if (args.some((a) => new RegExp(re, 'i').test(a))) return String(name).replace(/[^\w.-]/g, '_');
  }
  return args.some((a) => /prod/i.test(a)) ? 'production' : 'default';
}

const GLOB = /[*?[\]{}]/;
const KIT_FILE = /^tools\/(trust|lint)\//;

/**
 * Check trust.json deploy.dirty_ok (exact repo-relative paths of tracked files; no globs, no folders, no absolute
 * path, no "..", no file of the kit itself: tools/trust/, tools/lint/). Returns a list of config errors ([] when it is fine or absent).
 */
export function dirtyOkErrors(dirtyOk, tracked) {
  if (dirtyOk === undefined || dirtyOk === null) return [];
  if (!Array.isArray(dirtyOk) || !dirtyOk.every((p) => typeof p === 'string')) return ['trust.json deploy.dirty_ok must be a list of exact repo-relative file paths (strings)'];
  const files = new Set(tracked);
  const errors = [];
  for (const p of dirtyOk) {
    if (KIT_FILE.test(p)) {
      // Else an uncommitted trust.json could list itself, and then any other changed file.
      errors.push(`trust.json deploy.dirty_ok "${p}" is a trust-kit file: a change to the guard or its settings must be committed`);
      continue;
    }
    if (files.has(p)) continue;
    let why = 'is not a tracked file (an exact repo-relative path, as git ls-files prints it)';
    if (p.startsWith('/')) why = 'is an absolute path: use the exact repo-relative path';
    else if (p.split('/').includes('..')) why = 'holds "..": use the exact repo-relative path';
    else if (GLOB.test(p)) why = 'is a glob: list each file by its exact path';
    else if (p.endsWith('/') || tracked.some((f) => f.startsWith(`${p}/`))) why = 'is a folder: list each file by its exact path';
    errors.push(`trust.json deploy.dirty_ok "${p}" ${why}`);
  }
  return errors;
}

/**
 * BRIEF-K8 item 2: check trust.json deploy.untracked_ok (exact repo-relative files, or folders with a "/" at the end;
 * no globs, no "..", no absolute path, not "/", "./" or an empty text, no kit file and no folder that holds one).
 * Returns a list of config errors ([] when it is fine or absent).
 */
export function untrackedOkErrors(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) return ['trust.json deploy.untracked_ok must be a list of repo-relative files or folders with a "/" at the end (strings)'];
  const errors = [];
  for (const p of list) {
    let why = null;
    const segs = (p.endsWith('/') ? p.slice(0, -1) : p).split('/');
    if (p === '' || p.trim() === '') why = 'is an empty text';
    else if (p.startsWith('/')) why = 'is an absolute path (or "/"): use a repo-relative path';
    else if (segs.includes('..')) why = 'holds "..": use a repo-relative path';
    else if (segs.includes('.') || segs.includes('')) why = 'holds "./" or "//": write the path as git status prints it';
    else if (GLOB.test(p)) why = 'is a glob: list each file, or a folder with a "/" at the end';
    else {
      const dir = p.endsWith('/') ? p : null;
      const kit = KIT_PATHS.find((k) => (dir ? `${k}/`.startsWith(dir) || dir.startsWith(`${k}/`) : p === k || p.startsWith(`${k}/`)));
      if (kit) why = `is a trust-kit file or a folder that holds one (${kit}): kit files must be committed`;
    }
    if (why) errors.push(`trust.json deploy.untracked_ok "${p}" ${why}`);
  }
  return errors;
}

/** BRIEF-K8 item 2: is an untracked path listed in deploy.untracked_ok (an exact file, or under a folder entry)? */
export const untrackedOk = (path, list) => (list ?? []).some((e) => (e.endsWith('/') ? path === e || path.startsWith(e) : path === e));

const UNTRACKED_MODES = ['note', 'block'];

/** BRIEF-K8 item 2: the untracked check. Returns { errors } or { line, mode } (line null when nothing to say). */
export function untrackedCheck(trust, root = ROOT) {
  const mode = trust.deploy?.untracked ?? 'note';
  const list = trust.deploy?.untracked_ok;
  const errors = [];
  if (!UNTRACKED_MODES.includes(mode)) errors.push(`trust.json deploy.untracked is ${JSON.stringify(mode)}: use "note" or "block"`);
  errors.push(...untrackedOkErrors(list));
  if (errors.length) return { errors };
  const u = untrackedFiles(root);
  if (!u.ok) return { errors: [`${u.error}: the untracked files cannot be counted`] };
  const listed = u.files.filter((f) => untrackedOk(f, list));
  const left = u.files.filter((f) => !untrackedOk(f, list));
  if (!left.length) return { mode, line: null, count: 0 };
  const quote = (p) => (/[\s,]/.test(p) ? JSON.stringify(p) : shownPath(p));
  const first = left.slice(0, 5).map(quote).join(', ');
  const more = left.length > 5 ? `, and ${left.length - 5} more` : '';
  const okNote = listed.length ? ` (${listed.length} more listed in trust.json deploy.untracked_ok)` : '';
  const line = `${left.length} untracked ${left.length === 1 ? 'file' : 'files'} that git does not ignore (a COPY . . or a page build ships them; trust.json deploy.untracked is ${mode})${okNote}: ${first}${more}`;
  return { mode, line, count: left.length };
}

/**
 * BRIEF-K8 item 3: trust.json deploy.dry_run_env { "name": "DRY_RUN", "values": ["1"] }. Returns { errors } for a bad
 * key, else { dry: "<name>=<value>" } when the variable (in `env`) is exactly one of the values, else { dry: null }.
 */
export function dryRunOf(cfg, env = process.env) {
  if (cfg === undefined || cfg === null) return { dry: null };
  const errors = [];
  if (typeof cfg !== 'object' || Array.isArray(cfg)) return { errors: ['trust.json deploy.dry_run_env must be an object { "name": "DRY_RUN", "values": ["1"] }'] };
  if (typeof cfg.name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(cfg.name)) errors.push(`trust.json deploy.dry_run_env name ${JSON.stringify(cfg.name ?? null)} must match [A-Z][A-Z0-9_]*`);
  else if (cfg.name.startsWith('TRUST_')) errors.push(`trust.json deploy.dry_run_env name "${cfg.name}" must not start with TRUST_ (the kit's own variables)`);
  if (!Array.isArray(cfg.values) || !cfg.values.length || !cfg.values.every((v) => typeof v === 'string' && v !== '')) errors.push('trust.json deploy.dry_run_env values must be a list of one or more non-empty texts');
  if (errors.length) return { errors };
  const v = env[cfg.name];
  return { dry: v !== undefined && cfg.values.includes(v) ? `${cfg.name}=${v}` : null };
}

/** Dirty tracked files from `git status --porcelain -z --untracked-files=no`: [{ line, path }] (a rename: the new path). */
export function dirtyFiles(text) {
  const parts = text.split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const e = parts[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    const path = e.slice(3);
    out.push({ line: `${xy} ${path}`, path });
    if (/[RC]/.test(xy)) i += 1; // the next field is the old path
  }
  return out;
}

function dirtyCheck() {
  let trust;
  try {
    trust = JSON.parse(readFileSync(join(ROOT, TRUST_REL), 'utf8'));
  } catch (error) {
    process.stdout.write(`ERROR ${TRUST_REL} does not parse (${String(error.message).split('\n')[0]}): fix it before a deploy\n`);
    return 4;
  }
  // BRIEF-K6 item 1: the ledger folder comes from the host file (env TRUST_DEPLOY_LEDGER_DIR wins). No ledger folder,
  // no release-ancestry check: refuse (fail closed; TRUST_DEPLOY_OVERRIDE does not skip a config error).
  try {
    hostPath('ledger_dir');
  } catch (error) {
    process.stdout.write(`ERROR ${String(error.message).split('\n')[0]}\n`);
    return 4;
  }
  const ls = run('git', ['ls-files', '-z'], { timeoutS: 120 });
  const st = run('git', ['status', '--porcelain', '-z', '--untracked-files=no'], { timeoutS: 120 });
  if (ls.code !== 0 || st.code !== 0) {
    process.stdout.write(`ERROR git ls-files or git status failed: ${`${ls.stderr}${st.stderr}`.trim().split('\n')[0]}\n`);
    return 4;
  }
  const dirtyOk = trust.deploy?.dirty_ok;
  const errors = dirtyOkErrors(dirtyOk, ls.stdout.split('\0').filter(Boolean));
  if (errors.length) {
    for (const e of errors) process.stdout.write(`ERROR ${e}\n`);
    return 4;
  }
  const dr = dryRunOf(trust.deploy?.dry_run_env);
  if (dr.errors) {
    for (const e of dr.errors) process.stdout.write(`ERROR ${e}\n`);
    return 4;
  }
  if (dr.dry) process.stdout.write(`DRYRUN ${dr.dry}\n`);
  const unt = untrackedCheck(trust);
  if (unt.errors) {
    for (const e of unt.errors) process.stdout.write(`ERROR ${e}\n`);
    return 4;
  }
  if (unt.line) process.stdout.write(`${unt.mode === 'block' ? 'UBLOCK' : 'UNOTE'} ${unt.line}\n`);
  const ok = new Set(dirtyOk ?? []);
  let refused = 0;
  for (const d of dirtyFiles(st.stdout)) {
    if (ok.has(d.path)) process.stdout.write(`NOTE ${d.path}\n`);
    else {
      process.stdout.write(`DIRTY ${d.line}\n`);
      refused += 1;
    }
  }
  return refused ? 3 : 0;
}

function target() {
  const trust = readTrust();
  let cmdline = '';
  try {
    cmdline = readFileSync(`/proc/${process.argv[2]}/cmdline`, 'utf8');
  } catch {
    cmdline = '';
  }
  const name = String(trust.repo?.name ?? 'repo').replace(/[^\w.-]/g, '_');
  process.stdout.write(`${name}\t${targetOf(deployArgs(cmdline), trust.deploy?.targets ?? {})}`);
  return 0;
}

/** The ledger folder (host file ledger_dir, env TRUST_DEPLOY_LEDGER_DIR wins); exit 4 with an ERROR line when unknown. */
function ledgerDir() {
  try {
    process.stdout.write(hostPath('ledger_dir'));
    return 0;
  } catch (error) {
    process.stdout.write(`ERROR ${String(error.message).split('\n')[0]}\n`);
    return 4;
  }
}

if (process.argv[1] && process.argv[1].endsWith('deploy-info.mjs')) {
  const mode = process.argv[2];
  process.exitCode = mode === '--dirty' ? dirtyCheck() : mode === '--ledger' ? ledgerDir() : target();
}

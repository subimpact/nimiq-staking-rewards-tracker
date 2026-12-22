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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { hostPath, readTrust, ROOT, run, TRUST_REL } from './lib.mjs';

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

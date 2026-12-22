#!/usr/bin/env node
// jobs step (written by trust-kit): checks ops/jobs.json (schema trust-jobs/v1) against the job contract and
// the live job sources. Per entry: the script exists; it is pinned; Python imports only the standard library
// (or a pinned interpreter with == requirements); network calls have a time limit; it exits non-zero on
// failure. Completeness: every live job that names the repo is listed, and a crontab one-shot is flagged.
// One owner per job (BRIEF-K5 item 1): a live job that another repo's ops/jobs.json lists is a note ("listed by
// <repo>"), not a finding; a key that this list AND another list hold is a finding. Another list that does not
// parse is a note here (BRIEF-K6 item 3: its owner repo fails on it); it can hide no job: its keys count as listed
// nowhere, so a live job of this repo that no readable list holds is still a finding.
// A dirty tracked file that no entry lists in "writes" is reported (it fails only under CI=1 in block mode).
// Mode (trust.json jobs.mode): "report" prints the findings and passes; "block" fails on them.
//
//   node tools/trust/jobs-check.mjs
// Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { checkEntry, listedBy, OPS_OWNER, otherLists, repoPaths, scanLive, scanOps, validateJobsFile } from './jobs-lib.mjs';
import { HostError, isMain, readTrust, result, ROOT, run } from './lib.mjs';

export const JOBS_REL = 'ops/jobs.json';

export function findings(trust, root = ROOT) {
  try {
    return findingsOf(trust, root);
  } catch (error) {
    // BRIEF-K6 item 1: no host file, no live sources: one fatal line that names the file (never "0 findings").
    if (error instanceof HostError) return { fatal: [error.message], out: [], host: error };
    throw error;
  }
}

function findingsOf(trust, root) {
  const out = [];
  const file = join(root, JOBS_REL);
  if (!existsSync(file)) return { fatal: [`${JOBS_REL} is missing: run trust-kit jobs scan <repo> and commit the draft (trust-kit init writes it)`], out };
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { fatal: [`${JOBS_REL} is not valid JSON: ${error.message}`], out };
  }
  const shape = validateJobsFile(data);
  if (shape.length) return { fatal: shape, out };
  const name = trust.repo?.name;
  const paths = repoPaths(root, name);
  const liveRoot = trust.jobs?.live_root ?? null; // BRIEF-K7 item 7: read the scripts of this tree
  const entryNotes = new Set(); // BRIEF-K7 item 8: one note per module folder that is not in a git repo
  for (const e of data.jobs) {
    const fs = checkEntry(e, root, { paths, liveRoot });
    for (const f of fs) out.push(`${f.file}${f.line ? `:${f.line}` : ''} ${f.message}${f.message.startsWith(f.key) ? '' : ` [${f.key}]`}`);
    for (const n of fs.notes ?? []) entryNotes.add(`note  jobs: ${n.replace(/ \[[^\]]*\]$/, '')}`);
  }
  const listed = new Set(data.jobs.map((j) => j.key));
  const others = otherLists(root, name);
  const info = [...entryNotes];
  for (const b of others.broken) info.push(`note  jobs: ${b.file} (the job list of ${b.repo}) does not parse (${b.error}): its owner repo fails on it; until it is fixed no job counts as listed there`);
  for (const j of data.jobs) {
    const by = listedBy(others, j.key);
    if (by.length) out.push(`${JOBS_REL}:0 ${j.key} is also listed by ${by.join(', ')}: one owner per job: remove it from one of the two lists`);
  }
  const live = data.owner === OPS_OWNER ? scanOps(root) : scanLive(root, name);
  const liveJobs = data.owner === OPS_OWNER ? live.map((j) => ({ key: j.key, name: j.name, ...(j.legacy ? { legacy: j.legacy } : {}) })) : live.live;
  const legacyUsed = new Set(); // an old shared crontab key (before K2 item 5) stands for ONE of its lines
  for (const l of liveJobs) {
    if (!listed.has(l.key) && l.legacy && listed.has(l.legacy) && !legacyUsed.has(l.legacy)) {
      legacyUsed.add(l.legacy);
      continue;
    }
    if (listed.has(l.key)) continue;
    const by = listedBy(others, l.key, l.legacy);
    if (by.length) info.push(`note  jobs: live job ${l.key} (${l.name}) names this repo and is listed by ${by.join(', ')}: no finding (one owner per job)`);
    else out.push(`${JOBS_REL}:0 live job ${l.key} (${l.name}) names this repo but is not in ${JOBS_REL}: add it (trust-kit jobs scan <repo> drafts the entry)`);
  }
  for (const o of live.oneShots ?? []) out.push(`${JOBS_REL}:0 ${o.key}: crontab line "${o.cadence}" has a fixed day and month: it fires again every year: remove the line or add a year guard`);
  const writes = new Set(data.jobs.flatMap((j) => j.writes ?? []));
  const dirty = run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, timeoutS: 60 }).stdout.split('\n').filter(Boolean).map((l) => l.slice(3));
  const soft = [];
  for (const d of dirty) {
    if (!writes.has(d)) soft.push(`${d}:0 ${d} is a dirty tracked file and no ${JOBS_REL} entry lists it in writes: commit it, or add it to the writes of the job that rewrites it (then hub-entry puts it in dirty_ok)`);
  }
  return { fatal: [], out, soft, info };
}

export async function runStep({ trust }) {
  const { fatal, out, soft = [], info = [], host } = findings(trust);
  if (host) throw host; // step.mjs prints the one host line (verify prints it once for all steps)
  if (fatal.length) return result(false, `${fatal.length} problems in ${JOBS_REL}`, fatal.map((f) => `jobs: ${f} (see trust-kit docs/RULES.md#jobs)`));
  const mode = trust.jobs?.mode ?? 'report';
  const softFails = mode === 'block' && process.env.CI && process.env.TRUST_LOCAL !== '1';
  const failing = out.length + (softFails ? soft.length : 0);
  const notes = [...out.map((f) => `jobs: ${f}`), ...soft.map((f) => `${softFails ? 'jobs' : 'note  jobs'}: ${f}`), ...info];
  if (mode === 'report') {
    if (failing) notes.push(`note  jobs: report mode until ${trust.jobs?.report_until ?? '(no date)'}: these findings do not fail verify yet; fix them, then set trust.json jobs.mode to "block"`);
    return result(true, `${failing} findings (report mode)`, notes);
  }
  return result(failing === 0, `${failing} findings`, notes);
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust() });
  for (const n of r.notes) console.log(n);
  console.log(`jobs: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}

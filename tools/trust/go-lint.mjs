#!/usr/bin/env node
// Go layer (written by trust-kit): `go vet ./...` as it is, and staticcheck with named checks compared with
// tools/lint/staticcheck-baseline.json (keyed by file, check code and message; no line numbers; shrink-only).
// The staticcheck binary is built per Go version: <host file toolchain_go>/go<version>/staticcheck (env
// TRUST_STATICCHECK names the binary directly; BRIEF-K6 item 1: no host path in trust.json).
//
//   node tools/trust/go-lint.mjs --record   create (first time) or shrink the staticcheck baseline
// Node built-ins only.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';

import { baselineNotes, compareWithPaths, entriesFromFindings, pathRekeys, shrinkKeyed, total } from './baseline.mjs';
import { hostPath, isMain, readJsonOr, readTrust, relFile, result, ROOT, rootForms, run, withRootToken, writeAtomic } from './lib.mjs';

export const BASELINE_REL = 'tools/lint/staticcheck-baseline.json';
export const CHECKS = 'SA*,U1000,ST1005,ST1016';
export const STATICCHECK_VERSION = '2026.2.1';

/** The staticcheck binary and the command that builds it, for the Go version of the first Go unit. */
// BRIEF-K8 item 10: staticcheck 2026.2.1 builds only with go1.26 or newer. For a module below Go 1.26 the binary is
// built with go1.26.0 and copied to go<version>/ (it still checks the module with the module's own Go).
export const STATICCHECK_BUILD_GO = '1.26.0';
const below = (v, min) => {
  const a = String(v).split('.').map(Number);
  const b = min.split('.').map(Number);
  if (a.some((x) => Number.isNaN(x))) return false;
  for (let i = 0; i < 3; i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
};

export function staticcheckTool(trust) {
  const v = trust.units.find((u) => u.stack === 'go')?.go ?? 'unknown';
  const root = process.env.TRUST_STATICCHECK ? '<host file toolchain_go>' : hostPath('toolchain_go');
  const install = (gov, dir) => `GOTOOLCHAIN=go${gov} GOBIN=${dir} go install honnef.co/go/tools/cmd/staticcheck@${STATICCHECK_VERSION}`;
  const dir = `${root}/go${v}`;
  const build = below(v, STATICCHECK_BUILD_GO)
    ? `${install(STATICCHECK_BUILD_GO, `${root}/go${STATICCHECK_BUILD_GO}`)} && mkdir -p ${dir} && cp ${root}/go${STATICCHECK_BUILD_GO}/staticcheck ${dir}/staticcheck`
    : install(v, dir);
  if (process.env.TRUST_STATICCHECK) return { bin: process.env.TRUST_STATICCHECK, build };
  return { bin: join(hostPath('toolchain_go'), `go${v}`, 'staticcheck'), build };
}
const DOC = `staticcheck findings (checks ${CHECKS}, tests included) that existed when trust-kit recorded this file. Keyed by file, code and message (no line numbers). Written only by trust-kit (init / record); never edit it by hand. It can only shrink.`;

/** go vet and staticcheck run offline: modules and the go toolchain come from the local module cache only. */
function goEnv() {
  const env = { ...process.env };
  if (!env.HOME) env.HOME = homedir();
  if (process.env.TRUST_GO_ONLINE !== '1') env.GOPROXY = 'off';
  return env;
}

const goDirs = (trust, step) => step?.dirs ?? [...new Set(trust.units.filter((u) => u.stack === 'go').map((u) => u.dir))];

function stepVet(trust, step) {
  const notes = [];
  let failed = 0;
  for (const dir of goDirs(trust, step)) {
    const r = run(trust.toolchain?.go ?? 'go', ['vet', './...'], { cwd: join(ROOT, dir), timeoutS: 600, env: goEnv() });
    if (r.error && !r.timedOut) return result(false, 'go missing (1 tool)', [`go-vet: cannot run go (${r.error.code}): install Go or set trust.json toolchain.go`]);
    if (r.code !== 0 || r.timedOut) {
      failed += 1;
      for (const l of `${r.stderr}${r.stdout}`.trim().split('\n').slice(0, 30)) {
        const m = /^(?:vet: )?(\.?\/?[^:\s]+\.go):(\d+)(?::\d+)?: (.*)$/.exec(l);
        notes.push(m ? `go-vet: ${posix.join(dir, m[1].replace(/^\.\//, ''))}:${m[2]} ${m[3]}` : `go-vet: ${dir}: ${l}`);
      }
      notes.push('go-vet: fix the findings above (go vet has no baseline; a failure at init is recorded as a known failure in report mode). See trust-kit docs/RULES.md#go-vet');
    }
  }
  return result(failed === 0, `${failed} failed, ${goDirs(trust, step).length} modules`, notes);
}

export function staticcheckFindings(trust, step) {
  const { bin, build } = staticcheckTool(trust);
  if (!bin || (bin.includes('/') && !existsSync(bin))) {
    return { problem: `staticcheck: toolchain missing: ${bin}; build it with ${build}` };
  }
  const findings = [];
  for (const dir of goDirs(trust, step)) {
    const cwd = join(ROOT, dir);
    const r = run(bin, ['-checks', CHECKS, '-tests=true', '-f', 'json', './...'], { cwd, timeoutS: 900, env: goEnv() });
    if (r.error) return { problem: r.timedOut ? 'staticcheck: timed out' : `staticcheck: cannot run ${bin}: ${r.error.code}; build it with ${build}` };
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        return { problem: `staticcheck gave a line that is not JSON: ${line.slice(0, 160)}` };
      }
      const f = d.location?.file ?? '';
      // BRIEF-K9 item 1: the repo root in a file name or a message is one token (the same key in every folder).
      const roots = rootForms();
      const file = posix.normalize(isAbsolute(f) ? relFile(f, roots) : posix.join(dir, f));
      findings.push({ file, line: d.location?.line ?? 0, code: d.code, message: withRootToken(d.message ?? '', roots) });
    }
    const compile = findings.find((x) => x.code === 'compile');
    if (compile) return { problem: `staticcheck could not compile ${compile.file}:${compile.line}: ${compile.message} (a newer Go may be needed: ${build})` };
    if (r.code !== 0 && !findings.length) return { problem: `staticcheck exit ${r.code}: ${r.stderr.trim().split('\n').slice(-2).join(' | ')}` };
  }
  return { findings };
}

function stepStaticcheck(trust, step) {
  const { findings, problem } = staticcheckFindings(trust, step);
  if (problem) return result(false, 'staticcheck problem (1)', [problem]);
  const base = readJsonOr(join(ROOT, BASELINE_REL), null);
  if (!base || base.pending) return result(false, 'baseline missing (1 file)', [`staticcheck: ${BASELINE_REL} is ${base ? 'pending' : 'missing'}: run trust-kit record ${trust.repo?.name} staticcheck once the binary exists`]);
  const cmp = compareWithPaths(findings, base.entries ?? []);
  const notes = baselineNotes('staticcheck', trust.repo?.name ?? '<repo>', cmp);
  return result(cmp.fresh.length === 0 && cmp.stale.length === 0 && cmp.paths.length === 0, `${findings.length} findings, baseline ${total(base.entries ?? [])}, ${cmp.fresh.length} new, ${cmp.stale.length} stale${cmp.paths.length ? `, ${cmp.paths.length} with a folder` : ''}`, notes, { counts: { staticcheckBaseline: total(base.entries ?? []) } });
}

export async function runStep({ trust, step }) {
  return step.kind === 'go-vet' ? stepVet(trust, step) : stepStaticcheck(trust, step);
}

/** Record go vet's state (init) and the staticcheck baseline. */
export function record(trust = readTrust()) {
  const file = join(ROOT, BASELINE_REL);
  const base = readJsonOr(file, null);
  const { findings, problem } = staticcheckFindings(trust, trust.steps?.staticcheck);
  if (problem) {
    if (!base) writeAtomic(file, `${JSON.stringify({ _doc: DOC, pending: true, reason: problem, entries: [] }, null, 2)}\n`);
    return { ok: false, message: `${problem} (baseline left pending; record it once the binary exists)` };
  }
  const rekeyed = base && !base.pending ? pathRekeys(findings, base.entries ?? []).length : 0;
  const entries = base && !base.pending ? shrinkKeyed(findings, base.entries ?? []) : entriesFromFindings(findings).map(({ file: f, code, message, count }) => ({ file: f, code, message, count }));
  writeAtomic(file, `${JSON.stringify({ _doc: DOC, entries }, null, 2)}\n`);
  const paths = rekeyed ? `; ${rekeyed} entries now use the token <repo-root> instead of a checkout folder` : '';
  return { ok: true, message: `staticcheck: ${base && !base.pending ? 'shrunk to' : 'recorded'} ${total(entries)} findings in ${BASELINE_REL}${paths}` };
}

export function vetOnce(trust = readTrust()) {
  return stepVet(trust, trust.steps?.['go-vet']);
}

if (isMain(import.meta)) {
  if (process.argv.includes('--record')) {
    const r = record();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
  } else if (process.argv.includes('--vet-json')) {
    console.log(JSON.stringify(vetOnce()));
  } else {
    const trust = readTrust();
    const r = stepStaticcheck(trust, trust.steps?.staticcheck);
    for (const n of r.notes) console.log(n);
    console.log(`staticcheck: ${r.summary}`);
    process.exitCode = r.ok ? 0 : 1;
  }
}

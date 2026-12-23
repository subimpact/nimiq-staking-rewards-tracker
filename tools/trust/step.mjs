#!/usr/bin/env node
// Runs one built-in verify step of tools/trust/trust.json and prints its result as one JSON line
// ({"ok":..., "summary":..., "notes":[...], "counts":{...}}) after any free-text lines. Used by verify.mjs,
// which runs it in its own process group with the step timeout. Written by trust-kit; Node built-ins only.
//
//   node tools/trust/step.mjs <step name> [--full]
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { HostError, readTrust, ROOT } from './lib.mjs';

export const KIND_MODULE = {
  eslint: 'lint-eslint.mjs',
  ruff: 'lint-ruff.mjs',
  typecheck: 'typecheck.mjs',
  'go-vet': 'go-lint.mjs',
  staticcheck: 'go-lint.mjs',
  'site-check': 'site-check.mjs',
  ratchet: 'ratchet.mjs',
  pins: 'pins.mjs',
  'public-paths': 'public-paths.mjs',
  'deploy-wiring': 'deploy-wiring.mjs',
  'build-sources': 'build-sources.mjs',
  jobs: 'jobs-check.mjs',
  'output-scan': 'output-scan.mjs',
  'tracked-out': 'tracked-out.mjs', // BRIEF-K11 item 8
};

async function main(argv) {
  const name = argv[0];
  const full = argv.includes('--full');
  const trust = readTrust();
  const step = trust.steps?.[name];
  if (!step) return { ok: false, summary: 'unknown step (0 run)', notes: [`step.mjs: no step "${name}" in tools/trust/trust.json`] };
  const file = KIND_MODULE[step.kind];
  if (!file) return { ok: false, summary: `unknown kind (0 run)`, notes: [`tools/trust/trust.json steps.${name}: unknown kind "${step.kind}" (kinds: ${Object.keys(KIND_MODULE).join(', ')}, tests, build, command)`] };
  const path = join(ROOT, 'tools/trust', file);
  if (!existsSync(path)) return { ok: false, summary: 'step module missing (1 file)', notes: [`tools/trust/${file} is missing: re-run trust-kit init <repo> --stack ${trust.stack} to restore the kit files`] };
  const mod = await import(pathToFileURL(path).href);
  return mod.runStep({ root: ROOT, trust, step, name, full });
}

try {
  const res = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: Boolean(res.ok), summary: res.summary, notes: res.notes ?? [], counts: res.counts, repo_writes: res.repoWrites })}\n`);
} catch (error) {
  // BRIEF-K6 item 1: a missing or broken host file is one clear line that names the file, and the step fails
  // (also in report mode: verify never reads it as ok).
  if (error instanceof HostError) {
    process.stdout.write(`${JSON.stringify({ ok: false, summary: 'host file problem (1 file)', notes: [`host: ${error.message}`], host: true })}\n`);
  } else process.stdout.write(`${JSON.stringify({ ok: false, summary: 'step error (1)', notes: [`step.mjs ${process.argv[2]}: ${String(error.stack || error.message).split('\n').slice(0, 3).join(' | ')}`] })}\n`);
}

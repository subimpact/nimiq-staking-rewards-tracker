#!/usr/bin/env node
// deploy-wiring step (written by trust-kit): every deploy script in trust.json deploy.scripts must run
// tools/trust/deploy-guard.sh near its top. Report mode until `trust-kit init --wire-deploy` wires them,
// then blocking. Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isMain, readTrust, result, ROOT } from './lib.mjs';

const MARK = 'tools/trust/deploy-guard.sh';

export function unwired(trust, root = ROOT) {
  const out = [];
  for (const f of trust.deploy?.scripts ?? []) {
    const p = join(root, f);
    if (!existsSync(p)) {
      out.push(`${f}:1 deploy script listed in trust.json deploy.scripts is missing: remove it from the list or restore it`);
      continue;
    }
    const head = readFileSync(p, 'utf8').split('\n').slice(0, 12);
    if (!head.some((l) => l.includes(MARK) && !l.trim().startsWith('#'))) {
      out.push(`${f}:1 deploy script has no guard line: run trust-kit init <repo> --stack ${trust.stack} --wire-deploy (it refuses a dirty tree and a release that drops the live commit; see trust-kit docs/RULES.md#deploy-wiring)`);
    }
  }
  return out;
}

export async function runStep({ trust }) {
  const hits = unwired(trust);
  const n = (trust.deploy?.scripts ?? []).length;
  return result(hits.length === 0, `${n - hits.length} of ${n} deploy scripts wired`, hits.map((h) => `deploy-wiring: ${h}`));
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust() });
  for (const x of r.notes) console.log(x);
  console.log(`deploy-wiring: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}

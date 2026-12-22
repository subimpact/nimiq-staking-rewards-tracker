# AGENTS.md

<!-- trust-kit:begin v1 -->
## Trust rules (trust-kit, do not edit this block by hand)

- Run `node tools/trust/verify.mjs` (`--full` adds build and slow steps) before every commit. It must end with `verify: ok`.
- A correction that recurs becomes a check in the same change.
- Never raise a cap in `tools/trust/ratchet-caps.json` and never hand-edit a baseline or suppressions file in
  `tools/lint/`. Fix the finding; then shrink with `trust-kit record <repo> <baseline>`.
- Every disable comment needs a description (`-- <reason>`).
- Deploy only from a committed tree: `tools/trust/deploy-guard.sh` refuses a dirty one.
- A new scheduled job adds its entry to `ops/jobs.json` in the same commit.
- Rules and reasons: trust-kit `docs/RULES.md` (stack `python`).
<!-- trust-kit:end -->

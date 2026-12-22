#!/usr/bin/env bash
# Deploy guard (Foundation v1 part 3), written by trust-kit. A deploy script runs it as its first command:
#   bash "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)/tools/trust/deploy-guard.sh" || exit 1
# (the root comes from the deploy script's folder, so a deploy started from another directory checks this repo)
#
# 1. Clean tree: refuses (exit 1, names the files) when a TRACKED file has an uncommitted change, so the deploy
#    builds what is committed. Exception: the exact paths in trust.json deploy.dirty_ok (one note line each).
#    Untracked files that git does not ignore (K8 item 2): one note line (deploy.untracked "note", the default), or
#    a refusal ("block"); deploy.untracked_ok lists files and folders (with a "/" at the end) that may stay.
# 2. Release ancestry: the last deploy that passed the guard is kept per repo and target in
#    <ledger>/<repo>/<target>.last (<ledger>: env TRUST_DEPLOY_LEDGER_DIR, else the host file key ledger_dir; no
#    ledger folder refuses the deploy, also with TRUST_DEPLOY_OVERRIDE). The deploy is refused when
#    that commit is not an ancestor of HEAD (the release would remove something that is live).
#    Target: "production" when an argument of the deploy script matches /prod/i, else "default"
#    (trust.json deploy.targets maps other arguments; TRUST_DEPLOY_TARGET sets it directly).
# 3. Then it writes HEAD to the ledger (atomic) and prints "DEPLOY GUARD OK <full sha>". A dry run (K8 item 3:
#    trust.json deploy.dry_run_env, such as {"name": "DRY_RUN", "values": ["1"]}, and the caller's variable is exactly
#    one of the values) does every check and writes no ledger line.
# Emergency: TRUST_DEPLOY_OVERRIDE="<reason>" lets the deploy go on; the line "<UTC time> <sha> <reason>" is
# appended to .artifacts/deploy-overrides.log and printed.
#
#   deploy-guard.sh --scan <dir>   scan built output for credential names and token shapes (output-scan.mjs)
#   deploy-guard.sh --check        every check, no ledger line (K8 item 4; tools/trust/image-commit.sh label)
#   deploy-guard.sh --check|--record [--target <name>]   a poller that builds and deploys its own clean clone
#                                  (K8 item 5): --check before the deploy, --record after a good one (writes HEAD;
#                                  a ledger commit that HEAD does not hold is a note, as the deploy is done)
# Why: see trust-kit docs/RULES.md#deploy-guard and #release-ancestry.
set -euo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "$ROOT"
if [ "${1:-}" = "--scan" ]; then
  if [ -z "${2:-}" ]; then echo "usage: deploy-guard.sh --scan <dir>" >&2; exit 2; fi
  exec node "$ROOT/tools/trust/output-scan.mjs" "$2"
fi
# --check (K8 items 4 and 5): every check, no ledger line (image-commit.sh label; a poller before its deploy).
# --record (K8 item 5): after a good deploy from a clean clone, write HEAD to the ledger.
# --target <name>: the ledger target (as TRUST_DEPLOY_TARGET), for a poller whose own arguments do not name it.
usage() {
  echo "usage: deploy-guard.sh [--check | --record] [--target <name>] | --scan <dir>" >&2
  exit 2
}
MODE=deploy
while [ $# -gt 0 ]; do
  case "$1" in
    --check|--record)
      [ "$MODE" = "deploy" ] || usage
      MODE="${1#--}" ;;
    --target)
      { [ $# -ge 2 ] && [ -n "$2" ]; } || usage
      export TRUST_DEPLOY_TARGET="$2"
      shift ;;
    *) usage ;;
  esac
  shift
done
SHA="$(git rev-parse HEAD)"
OVERRIDE="$(printf '%s' "${TRUST_DEPLOY_OVERRIDE:-}" | tr '\n\r\t' '   ')"

override() {
  mkdir -p "$ROOT/.artifacts"
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $SHA $OVERRIDE"
  echo "$line" >> "$ROOT/.artifacts/deploy-overrides.log"
  echo "DEPLOY GUARD OVERRIDE: $line ($1)"
}

# Clean tree, with trust.json deploy.dirty_ok (BRIEF-K5 item 3): exact paths of tracked files that are written outside
# a commit by design (a build stamp, a job's data file). Each such dirty file gives one note line; any other dirty
# tracked file refuses. A bad dirty_ok entry or a trust.json that does not parse refuses (fail closed), also with
# TRUST_DEPLOY_OVERRIDE.
CODE=0
CHECK="$(node "$ROOT/tools/trust/deploy-info.mjs" --dirty)" || CODE=$?
if [ "$CODE" -ne 0 ] && [ "$CODE" -ne 3 ]; then
  FIRST="$(printf '%s\n' "$CHECK" | sed -n 's/^ERROR //p' | head -n 1)"
  echo "DEPLOY GUARD: refusing to deploy: ${FIRST:-deploy-info.mjs --dirty failed (exit $CODE), so the tree cannot be checked}" >&2
  printf '%s\n' "$CHECK" | sed -n 's/^ERROR /  /p' | tail -n +2 >&2
  echo "Fix it first (tools/trust/trust.json or the host file; trust-kit docs/RULES.md#deploy-guard). TRUST_DEPLOY_OVERRIDE does not skip this." >&2
  exit 1
fi
printf '%s\n' "$CHECK" | sed -n 's/^NOTE \(.*\)$/DEPLOY GUARD: note: \1 is dirty and listed in trust.json deploy.dirty_ok: going on/p'
DRY="$(printf '%s\n' "$CHECK" | sed -n 's/^DRYRUN //p' | head -n 1)"
# Untracked files (BRIEF-K8 item 2): files that git neither tracks nor ignores go into a COPY . . or a page build.
# trust.json deploy.untracked "note" (the default) prints one line; "block" refuses (TRUST_DEPLOY_OVERRIDE logs it).
printf '%s\n' "$CHECK" | sed -n 's/^UNOTE \(.*\)$/DEPLOY GUARD: note: \1/p'
UBLOCK="$(printf '%s\n' "$CHECK" | sed -n 's/^UBLOCK //p')"
if [ -n "$UBLOCK" ] && [ "$MODE" = "record" ]; then
  # The deploy is done: record what went live, and say what it held.
  echo "DEPLOY GUARD: note: $UBLOCK"
elif [ -n "$UBLOCK" ]; then
  if [ -z "$OVERRIDE" ]; then
    echo "DEPLOY GUARD: refusing to deploy: $UBLOCK" >&2
    echo "Commit them, add them to .gitignore, or list them in trust.json deploy.untracked_ok (trust-kit docs/RULES.md#deploy-guard)." >&2
    exit 1
  fi
  override "untracked files"
fi
DIRTY="$(printf '%s\n' "$CHECK" | sed -n 's/^DIRTY //p')"
if [ "$CODE" -eq 3 ] || [ -n "$DIRTY" ]; then
  if [ -z "$OVERRIDE" ]; then
    echo "DEPLOY GUARD: refusing to deploy: tracked files have uncommitted changes:" >&2
    printf '%s\n' "$DIRTY" | sed 's/^/  /' >&2
    echo "Commit (or stash) them first: a deploy must build from the committed tree (trust-kit docs/RULES.md#deploy-guard)." >&2
    echo "Emergency only: TRUST_DEPLOY_OVERRIDE=\"<reason>\" (the reason is logged in .artifacts/deploy-overrides.log)." >&2
    exit 1
  fi
  override "dirty tree"
fi

INFO="$(node "$ROOT/tools/trust/deploy-info.mjs" "$PPID")"
REPO_NAME="${INFO%%$'\t'*}"
TARGET="${INFO#*$'\t'}"
LCODE=0
LEDGER_ROOT="$(node "$ROOT/tools/trust/deploy-info.mjs" --ledger)" || LCODE=$?
if [ "$LCODE" -ne 0 ] || [ -z "$LEDGER_ROOT" ]; then
  echo "DEPLOY GUARD: refusing to deploy: $(printf '%s\n' "$LEDGER_ROOT" | sed -n 's/^ERROR //p' | head -n 1)" >&2
  echo "TRUST_DEPLOY_OVERRIDE does not skip this." >&2
  exit 1
fi
LEDGER="$LEDGER_ROOT/$REPO_NAME/$TARGET.last"
if [ -s "$LEDGER" ]; then
  LAST="$(tr -d ' \n\r\t' < "$LEDGER")"
  if ! git merge-base --is-ancestor "$LAST" HEAD 2>/dev/null; then
    if [ "$MODE" = "record" ]; then
      echo "DEPLOY GUARD: note: the ledger commit ${LAST:0:7} on $TARGET is not in HEAD: recording HEAD, the commit that this deploy made live"
    elif [ -z "$OVERRIDE" ]; then
      echo "DEPLOY GUARD: the commit live on $TARGET (${LAST:0:7}) is not in this release: merge it first, or set TRUST_DEPLOY_OVERRIDE with the reason." >&2
      echo "  ledger: $LEDGER; HEAD: $SHA (trust-kit docs/RULES.md#release-ancestry)" >&2
      exit 1
    else
      override "live commit ${LAST:0:7} not in this release"
    fi
  fi
fi
if [ "$MODE" = "check" ]; then
  echo "DEPLOY GUARD CHECK OK $SHA (no ledger entry)"
  exit 0
fi
# A dry run (trust.json deploy.dry_run_env, K8 item 3): every check above ran; no ledger line.
if [ -n "$DRY" ]; then
  echo "DEPLOY GUARD OK $SHA (dry run: $DRY, no ledger entry)"
  exit 0
fi
mkdir -p "$(dirname "$LEDGER")"
TMP="$(mktemp "$LEDGER.XXXXXX")"
echo "$SHA" > "$TMP"
mv -f "$TMP" "$LEDGER"
if [ "$MODE" = "record" ]; then
  echo "DEPLOY GUARD RECORDED $SHA on $TARGET"
  exit 0
fi
echo "DEPLOY GUARD OK $SHA"

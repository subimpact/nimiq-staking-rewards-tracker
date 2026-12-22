#!/usr/bin/env bash
# Image commit label (K8 item 4), written by trust-kit. An image that is built by hand before the deploy script can be
# older than HEAD, and then the ledger records a commit that is not in the image. The label ties the image to a commit.
#
#   image-commit.sh label          prints the docker build argument
#                                    --label org.opencontainers.image.revision=<full HEAD sha>
#                                  after the deploy guard checks (deploy-guard.sh --check: clean tree, untracked files,
#                                  release ancestry; no ledger line). A tree that the guard refuses: exit 1, no output.
#   image-commit.sh check <image>  reads the label with docker image inspect; exit 1 when it is missing, is not a
#                                  commit of this repo, or is not HEAD.
# Usage in a deploy script: trust-kit docs/RULES.md#deploy-guard.
set -euo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "$ROOT"
KEY=org.opencontainers.image.revision
usage() {
  echo "usage: image-commit.sh label | check <image>" >&2
  exit 2
}
case "${1:-}" in
  label)
    [ $# -eq 1 ] || usage
    # The target of the ledger comes from the arguments of the script that called us (as for the guard line).
    if [ -z "${TRUST_DEPLOY_TARGET:-}" ]; then
      INFO="$(node "$ROOT/tools/trust/deploy-info.mjs" "$PPID")"
      export TRUST_DEPLOY_TARGET="${INFO#*$'\t'}"
    fi
    if ! bash "$ROOT/tools/trust/deploy-guard.sh" --check >&2; then
      echo "IMAGE COMMIT: refusing to label: the deploy guard refuses this tree (see above)" >&2
      exit 1
    fi
    echo "--label $KEY=$(git rev-parse HEAD)"
    ;;
  check)
    [ $# -eq 2 ] || usage
    IMG="$2"
    if ! LABEL="$(docker image inspect --format "{{ index .Config.Labels \"$KEY\" }}" "$IMG" 2>&1)"; then
      echo "IMAGE COMMIT: docker image inspect $IMG failed: $(printf '%s\n' "$LABEL" | head -n 1)" >&2
      exit 1
    fi
    LABEL="$(printf '%s' "$LABEL" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    HEAD="$(git rev-parse HEAD)"
    if [ -z "$LABEL" ] || [ "$LABEL" = "<no value>" ]; then
      echo "IMAGE COMMIT: $IMG has no $KEY label: build it with \$(bash tools/trust/image-commit.sh label) (trust-kit docs/RULES.md#deploy-guard)" >&2
      exit 1
    fi
    if ! [[ "$LABEL" =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "$LABEL^{commit}" 2>/dev/null; then
      echo "IMAGE COMMIT: $IMG label $KEY=$(printf '%s' "$LABEL" | head -c 80) is not a commit of this repo: build the image from this repo at HEAD" >&2
      exit 1
    fi
    if [ "$LABEL" != "$HEAD" ]; then
      echo "IMAGE COMMIT: $IMG is ${LABEL:0:7}, not HEAD ${HEAD:0:7}: build the image again from HEAD (or check out ${LABEL:0:7} to deploy it)" >&2
      exit 1
    fi
    echo "IMAGE COMMIT OK $IMG $HEAD"
    ;;
  *) usage ;;
esac

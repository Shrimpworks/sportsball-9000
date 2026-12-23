#!/usr/bin/env bash
# Render the literal PBKDF2 alias in a fresh private workspace. Never copy state or local inputs.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
case "${1:-}" in staging|prod) target=$1 ;; *) echo 'Expected staging or prod' >&2; exit 1 ;; esac
if ! [[ ${STATE_METADATA_ALIAS:-} =~ ^[a-zA-Z0-9_.-]+$ ]]; then
  echo 'Missing or invalid STATE_METADATA_ALIAS' >&2
  exit 1
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/tofu.XXXXXXXX")
root="$work/environments/$target"
mkdir -p "$root" "$work/modules/custom-domain"
cp modules/custom-domain/*.tf "$work/modules/custom-domain/"
cp "environments/$target/"*.tf "environments/$target/.terraform.lock.hcl" "$root/"
sed "s/ALIAS_PLACEHOLDER/$STATE_METADATA_ALIAS/" "environments/$target/backend.tf.template" > "$root/backend.tf"
printf '%s\n' "$root"

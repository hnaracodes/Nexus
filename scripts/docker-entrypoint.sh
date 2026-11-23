#!/bin/sh
# Container entrypoint: keep deployment secrets out of the server's environment.
#
# Why: on Linux, /proc/<pid>/environ keeps a process's ORIGINAL environment, so
# deleting a variable from process.env inside Node hides nothing from a shell
# (an agent's run_command) that reads it. The only fix is for the secret never
# to be in the node process's environment at all.
#
# How: the platform (Fly) injects secrets as env vars into THIS process. We
# copy each one into a mode-0400 file in a private 0700 directory, then
# `exec env -u NAME ... "$@"`: exec keeps the pid but replaces the process image,
# so this shell's environ is gone and node starts without the secrets. Node
# (src/server/secrets.ts) reads the files once at boot and unlinks them.
#
# SYNCODE_SECRET_VARS (space separated) overrides which names are moved. The
# default is every secret the server reads today. Names must be [A-Z0-9_].
set -eu

VARS="${SYNCODE_SECRET_VARS:-GITHUB_APP_CLIENT_SECRET GITHUB_APP_PRIVATE_KEY_B64}"

# Prefer a memory-backed directory so the secret never touches a disk.
base=${SYNCODE_SECRETS_BASE:-}
if [ -z "$base" ]; then
  base=/tmp
  for d in /dev/shm /run; do
    if [ -d "$d" ] && [ -w "$d" ]; then base=$d; break; fi
  done
fi
umask 077
dir=$(mktemp -d "$base/syncode-secrets.XXXXXX")

unset_args=""
for name in $VARS; do
  case "$name" in
    *[!A-Z0-9_]*) echo "docker-entrypoint: refusing odd secret name '$name'" >&2; exit 64 ;;
  esac
  if eval "[ \"\${$name+set}\" = set ]"; then
    eval "printf '%s' \"\$$name\"" > "$dir/$name"
    chmod 0400 "$dir/$name"
    unset_args="$unset_args -u $name"
  fi
done

# Word-splitting of the -u list is intended.
# shellcheck disable=SC2086
exec env -u SYNCODE_SECRET_VARS -u SYNCODE_SECRETS_BASE $unset_args SYNCODE_SECRETS_DIR="$dir" "$@"

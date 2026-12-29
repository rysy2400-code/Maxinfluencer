#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
role=$1
sha=$(git rev-parse --verify "${2:-HEAD}^{commit}")
case "$role" in
  web) host=23.91.97.129; private=10.61.203.243; paths=(app public next.config.mjs) ;;
  worker) host=101.36.117.206; private=10.61.216.2; paths=('scripts/*.js' 'scripts/*.mjs' 'scripts/*.cjs') ;;
  *) exit 64 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
key=${DEPLOY_KEY_FILE:-$HOME/.ssh/maxin_web_vm}
if [[ -n ${GITHUB_ACTIONS:-} ]]; then
  [[ $GITHUB_REF == refs/heads/main && $sha == "$GITHUB_SHA" ]]
  key="$tmp/key"
  umask 077
  printf '%s\n' "${DEPLOY_SSH_KEY:?Missing DEPLOY_SSH_KEY}" |tr -d '\r' >"$key"
  unset DEPLOY_SSH_KEY
fi
ssh-keygen -y -P '' -f "$key" |ssh-keygen -lf - |grep -Fq 'SHA256:apvCB4UJCI+GgbsiTY0QxDqtsrZLXHytymrw6aB4CTo' || {
  echo 'Deployment key does not match the restricted server key' >&2; exit 1;
}
# Use the existing SSH relay without copying keys or forwarding an agent.
cat >"$tmp/config" <<CONFIG
Host relay
  HostName 152.32.192.65
  User administrator
Host target
  HostName $private
  HostKeyAlias $host
  User ubuntu
  ProxyJump relay
Host *
  BatchMode yes
  IdentitiesOnly yes
  IdentityFile "$key"
  StrictHostKeyChecking yes
  UserKnownHostsFile "$PWD/ops/known_hosts"
  ConnectTimeout 20
  ConnectionAttempts 3
  ServerAliveInterval 15
  ControlMaster auto
  ControlPath "$tmp/%n.sock"
  ControlPersist 30
CONFIG
remote() { ssh -F "$tmp/config" -T target "$@"; }
base=$(remote "base $role")
[[ $base =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$base" "$sha" || { echo "Stale release or missing history: $base"; exit 1; }
git diff --binary --no-renames "$base" "$sha" -- "${paths[@]}" lib package.json package-lock.json |gzip >"$tmp/patch.gz"
echo "$role $host $base -> $sha"
remote "publish $role $base $sha" <"$tmp/patch.gz"

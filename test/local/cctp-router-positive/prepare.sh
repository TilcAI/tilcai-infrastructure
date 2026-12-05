#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
mkdir -p -- "${1:?pass a disposable output directory}"
work=$(cd "$1" && pwd)
mkdir "$work/evm" "$work/evm/lib"
cp -R "$root/contracts/evm/src" "$root/contracts/evm/test" "$work/evm/"
cp "$root/contracts/evm/foundry.toml" "$root/contracts/evm/remappings.txt" "$work/evm/"

export GIT_TERMINAL_PROMPT=0
archive_source() {
  local url=$1 ref=$2 directory=$3 subtree=$4 repository
  repository=$(mktemp -d "$work/source.XXXXXX")
  git -C "$repository" init --quiet
  git -C "$repository" -c credential.helper= fetch --quiet --no-tags --depth 1 "$url" "$ref"
  test "$(git -C "$repository" rev-parse FETCH_HEAD)" = "$ref"
  test -z "$(git -C "$repository" ls-tree -r FETCH_HEAD -- "$subtree" | awk '$1 == "160000" { print $4 }')"
  mkdir "$directory"
  git -C "$repository" archive --format=tar FETCH_HEAD "$subtree" | tar -xf - -C "$directory"
}

# OpenZeppelin v5.7.0 is documented in the repository. Forge Std v1.9.7 pins the previously floating dependency.
archive_source https://github.com/OpenZeppelin/openzeppelin-contracts.git cab19933c33c2ad1d4c7a84864a3601dddfd16f3 "$work/evm/lib/openzeppelin-contracts" contracts
archive_source https://github.com/foundry-rs/forge-std.git 77041d2ce690e692d6e03cc812b57d1ddaa4d505 "$work/evm/lib/forge-std" src

curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  https://github.com/foundry-rs/foundry/releases/download/v1.2.3/foundry_v1.2.3_linux_amd64.tar.gz \
  --output "$work/foundry.tar.gz"
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  'https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.28+commit.7893614a' \
  --output "$work/solc"
(
  cd "$work"
  sha256sum -c <<'CHECKSUMS'
8202f38f1635c2793b2d1a4fe443ae6f7315190dc6eed219d7969a40ab78a286  foundry.tar.gz
9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25  solc
CHECKSUMS
  tar -xzf foundry.tar.gz forge
  chmod +x forge solc
)

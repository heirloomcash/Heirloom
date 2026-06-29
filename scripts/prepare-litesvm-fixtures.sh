#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

anchor build --ignore-keys --program-name transfer_hook
anchor build --ignore-keys --program-name closed_loop_amm

mkdir -p litesvm-harness/tests/fixtures
cp target/deploy/transfer_hook.so litesvm-harness/tests/fixtures/transfer_hook_counter.so
cp target/deploy/closed_loop_amm.so litesvm-harness/tests/fixtures/closed_loop_amm.so

(
  cd litesvm-harness/tests/cpi-swap-router
  cargo build-sbf --sbf-out-dir ../fixtures
)

(
  cd litesvm-harness/tests/jupiter-like-router
  cargo build-sbf --sbf-out-dir ../fixtures
)

test -f litesvm-harness/tests/fixtures/cpi_swap_router.so
test -f litesvm-harness/tests/fixtures/jupiter_like_router.so

printf 'LiteSVM fixtures prepared in %s\n' "$ROOT/litesvm-harness/tests/fixtures"


# Heirloom On-Chain Test Harness

This repository is retained as a LiteSVM and TypeScript harness workspace for the
current Heirloom on-chain programs:

- `transfer_hook`: `De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r`
- `closed_loop_amm`: `CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom`

The retained tests cover the current closed-loop AMM, Token-2022 transfer-hook
policy, sticky receipt rail, cohort reward accounting, fail-closed reward-state probes,
compute limits, and claim/reward-vault solvency.

Discarded legacy harnesses and abandoned experiment surfaces have been removed
from this workspace so release gates reflect only the intended Heirloom
architecture.

## Commands

Install dependencies:

```bash
npm install
```

Run the current Heirloom suite:

```bash
npm test
```

Run the mixed-mechanics fuzz tests with custom deterministic coverage:

```bash
EXP064_FUZZ_ROUNDS=128 EXP064_FUZZ_SEED_OFFSET=4096 npm run test:fuzz
```

Type-check the retained harness and scripts:

```bash
npm run typecheck
```

## Retained Test Surface

- `tests/exp_064_closed_loop_amm.tests.ts`
- `tests/exp_064_adversarial_probes.tests.ts`
- `tests/exp_065_cohort_invariants.tests.ts`
- `tests/exp_065_cohort_cu_audit.tests.ts`
- `tests/exp_066_adversarial_cohort_state.tests.ts`
- `tests/exp_066_adversarial_crossprogram.tests.ts`
- `tests/exp_066_adversarial_economic.tests.ts`
- `tests/exp_077a_reward_vault_solvency.tests.ts`
- `tests/exp_083_claim_reward.tests.ts`

The router subprograms under `tests/cpi-swap-router` and
`tests/jupiter-like-router` are retained only because current cross-program
transfer-intent tests load their fixture binaries.

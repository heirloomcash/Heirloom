# Heirloom On-Chain Programs

This repository contains the Solana programs and retained local test harnesses for the Heirloom Token-2022 system.

Heirloom is a closed-loop Token-2022 market for `$HEIR`. The `$HEIR` mint can only move through the audited AMM rails or through the receipt-backed listing/sale path enforced by the transfer hook. Rewards are funded by sell-side fees and accounted for entirely on-chain.

## Mainnet Addresses

| Item | Address |
|---|---|
| `transfer_hook` | `De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r` |
| `closed_loop_amm` | `CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom` |
| `$HEIR` Token-2022 mint | `BhqNXebe1Lgn4Kptwm6axSe7NDQg89SCgy8aA8MthEir` |
| Main pool | `E4PWXbbfqekDC3z5djMq3HTwF6sSYzuHjAGeS1AZSoV7` |
| Reward state | `8SaRx4Hi4neutdpTQJcD3aNNGmHRTNaVewUrmwoUBXaa` |

## Programs

| Program | Source | Purpose |
|---|---|---|
| `transfer_hook` | `programs/transfer-hook` | Token-2022 transfer hook for `$HEIR` transfer policy, receipt transfer policy, AMM-authored transfer intents, cohort reward accounting, position settlement, and receipt age carry. |
| `closed_loop_amm` | `programs/closed-loop-amm` | Closed-loop AMM with launch curve, post-graduation constant-product mode, buy and sell fees, receipt mint/burn, listings, fee buybacks, reward-vault funding, and permissionless reward claims. |

## System Overview

There is no required keeper, crank, server, database, or off-chain reward process. State changes happen through user-submitted transactions:

- AMM buys, sells, claims, listings, and listing fills.
- Token-2022 transfer-hook execution.
- Program CPIs that carry AMM-authored transfer intents.

Clients may bundle compute-budget instructions, ATA creation, wrapped SOL setup, swaps, and hook account tails in one transaction. That bundling is only transaction construction; it is not a protocol accounting dependency.

## Core Accounts and PDAs

The AMM stores pool state in `Pool`:

- `base_mint`, `quote_mint`
- `base_vault`, `quote_vault`, `reward_vault`
- launch/post-bonding mode
- internal base/quote reserves
- collected NFT sale fees
- last floor-lowering sell slot

The AMM authority is a PDA:

```text
["amm-authority", pool]
```

The transfer hook owns the reward and position PDAs:

```text
RewardState:     ["reward", base_mint]
VintagePosition: ["vintage", base_mint, owner]
TransferIntent:  ["transfer-intent", mint, source_token, destination_token]
```

Receipt/NFT sale state is owned by the AMM:

```text
NftReceipt:      ["receipt", base_mint, receipt_mint]
NftReceiptOwner: ["receipt-owner", base_mint, owner]
NftListing:      ["listing", pool, receipt_mint, seller]
TradeState:      ["trade-state", base_mint, owner]
```

## Transfer Policy

The `$HEIR` mint uses the `transfer_hook` program. Direct arbitrary `$HEIR` transfers are rejected.

Allowed `$HEIR` movement:

- AMM buy: pool base vault to buyer.
- AMM sell: user to pool base vault, authorized by a hook-owned `TransferIntent` PDA created by the AMM in the same transaction.
- Receipt-backed sale/listing rail: whole-position transfer with an active receipt and AMM instruction-sysvar validation.

The hook also protects the receipt NFT rail. Receipt mints are Token-2022 mints with the hook installed, and direct receipt transfers are rejected unless the current instruction is an AMM sale/listing instruction.

## Heirloom Positions

A wallet can hold an active Heirloom position once its canonical `$HEIR` Token-2022 ATA balance is above the fixed threshold:

```text
100,000 $HEIR with 6 decimals = 100,000_000000 raw units
```

The hook records that position in `VintagePosition`:

- owner
- mint
- origin slot
- reward debt
- cohort/maturity sentinel
- banked reward credit
- share amount
- NFT mode
- lifetime earned

The receipt NFT is the visible ownership rail for listing and sale flows. It is not the reward ledger itself; the hook position and live canonical `$HEIR` ATA are the accounting source of truth.

If a holder sells below threshold or burns/shrinks their `$HEIR` balance, the hook removes or rebases their reward share. A later remint starts fresh unless the transfer is a valid receipt-backed age-carry sale path.

## Reward Cohorts

Rewards are funded in quote units, currently wrapped SOL for the main pool. Sell fees move into the AMM reward vault and are distributed by the hook during the same transfer-hook path. Claims settle in the hook and the AMM transfers exactly the amount returned by hook return data.

Reward age uses conservative day cohorts:

```text
born_day = ceil(origin_slot / 216000)
reward_age_days = floor(current_slot / 216000) - born_day
```

Visible elapsed age can be ahead of reward weight by almost one protocol day. This intentional under-crediting bias prevents over-credit for entries just before a day boundary.

The reward curve is represented by a 366-entry `DAY_WEIGHT_X1E6` table. Weight ramps from 1x at entry to 50x at 365 days. Matured positions are folded into a matured pool with fold snapshots used to preserve exact settlement while bounding state.

Dust from integer division remains in `RewardState.vault` as over-collateralization and is included in later distributions.

## Fees and AMM Mechanics

Buy path:

- 2% total buy fee.
- 0.5% routed to the protocol fee account.
- 1.5% remains with the pool mechanics.
- Buys above the threshold can auto-create the receipt NFT and owner registry state.

Sell path:

- Sell tax starts from a 2% floor.
- A short-term cooldown component can add up to 5%.
- A depth/price-impact component can add up to 5%.
- Total sell tax is capped at 10%.
- The tax is split into `$HEIR` burn and quote-side reward funding according to the AMM sell accounting.
- Seller reward share is removed before reward distribution, so a seller does not receive their own sell fee.

Launch mode:

- The AMM starts on a launch curve with a fixed `$HEIR` reserve and tracked quote reserve.
- After the target sold allocation is reached, the pool graduates to post-bonding constant-product behavior.
- Oversized final buys can complete the launch allocation and continue into post-bonding accounting.

NFT/listing rail:

- Listings snapshot the seller's receipt, `$HEIR` amount, and origin slot.
- Fills re-check receipt ownership, live `$HEIR` balance, floor price, and buyer receipt occupancy.
- Listed purchases carry the Heirloom age to the buyer, reset buyer cooldown/trade state, and run the NFT sale fee buyback/burn path.

## Completed Migration

The mainnet cohort reward migration completed before this source release. The live reward state is cohort layout `phase=2`, and migration instructions have been removed from the hook program. The legacy fields at the end of `RewardState` are inert padding kept to preserve the live account length and layout.

## Build

```bash
pnpm install --frozen-lockfile
pnpm run build
```

Equivalent Anchor commands:

```bash
anchor build --ignore-keys --program-name transfer_hook
anchor build --ignore-keys --program-name closed_loop_amm
```

Program IDs are declared in `Anchor.toml` and each program's `declare_id!`.

## Local Verification

```bash
pnpm run check
cargo test -p transfer-hook -p closed-loop-amm
anchor test --skip-build
```

Anchor v1 uses Surfpool as the default local validator. Install Surfpool if `anchor test` reports that it cannot spawn `surfpool`.

## LiteSVM Harness

The retained adversarial and compute harness lives in `litesvm-harness/`.

Prepare fixture binaries from source:

```bash
bash scripts/prepare-litesvm-fixtures.sh
```

Then run:

```bash
cd litesvm-harness
npm install
npm run typecheck
npm test
```

The harness covers transfer policy, receipt flows, listings, cohort accounting, reward-vault solvency, claim rails, mixed-mechanics fuzz, and dense cohort compute limits.

## IDLs

Current generated IDLs are included in `idls/` for integrators. Regenerate them with `anchor build` after any source change and verify them against `target/idl`.

## Build Verification

See `VERIFICATION.md` for artifact hashes and instructions for comparing local builds to on-chain bytecode.

## Upgrade Authority

The programs may remain upgradeable depending on the current mainnet governance setup. Do not infer immutability from this repository. Verify ProgramData authority on-chain.

## License

Apache-2.0. See `LICENSE`.

## Repository Hygiene

This source release intentionally excludes:

- mainnet/devnet run artifacts
- buffer keypairs and deploy keypairs
- rollback binaries
- generated `target/` output
- local ledgers
- private RPC URLs and environment files
- internal operation notes and logs

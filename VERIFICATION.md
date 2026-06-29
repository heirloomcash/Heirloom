# Build Verification

This source builds bit-for-bit to the programs deployed on Solana mainnet. Anyone can reproduce
the artifacts and compare them to the on-chain bytecode.

## Deployed programs (mainnet)

| Program | Program ID |
|---|---|
| `transfer_hook` | `De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r` |
| `closed_loop_amm` | `CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom` |

## Toolchain

Reproducibility depends on the toolchain. The Solana platform-tools version is pinned in
`Anchor.toml` (`[toolchain] solana_version = "3.1.8"`), so the build is deterministic **regardless
of the `solana` CLI version installed** — Anchor uses the pinned tools.

- `anchor-cli` **1.0.2**
- `solana_version` (pinned in `Anchor.toml`) **3.1.8**
- `cargo` / `rustc` **1.93.0**
- `Cargo.lock` is committed and must be used as-is (do not `cargo update`).

## Build

```bash
anchor build --ignore-keys
# artifacts: target/deploy/transfer_hook.so, target/deploy/closed_loop_amm.so
```

## Expected artifact hashes

| Program | Size (bytes) | `sha256` of `.so` | Verified hash (trailing zeros stripped) |
|---|---|---|---|
| `transfer_hook` | 438744 | `b6771cf06af5d487281fa9d687c6f24127f55f0f42ac019c886aeff8542c7afe` | `352f460a69d7ca85366b3565464f49da0da4802f3b25f784568d8abb252019fb` |
| `closed_loop_amm` | 720744 | `0780351d2ebb78ec4836bbd68d8908661e65bd07f366906c32ecb57440a1bcc0` | `4348834886a0a127dad6bd341c8688d6c4f3ede0034c3dade74cd449036d39f5` |

```bash
sha256sum target/deploy/transfer_hook.so target/deploy/closed_loop_amm.so
```

## Compare against mainnet (no extra tooling)

The deployed program account is zero-padded to its allocated capacity, so compare the first
`<artifact-size>` bytes of the on-chain dump:

```bash
RPC=https://api.mainnet-beta.solana.com   # or any mainnet RPC

for pair in "transfer_hook:De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r" \
            "closed_loop_amm:CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom"; do
  name=${pair%%:*}; id=${pair##*:}
  solana program dump "$id" "/tmp/$name.onchain.so" --url "$RPC"
  size=$(stat -c%s "target/deploy/$name.so")
  echo "$name on-chain[:$size] = $(head -c "$size" "/tmp/$name.onchain.so" | sha256sum | awk '{print $1}')"
  echo "$name artifact      = $(sha256sum "target/deploy/$name.so" | awk '{print $1}')"
done
# the two hashes per program must match the table above
```

## solana-verify (Docker, reproducible build)

For a containerized reproducible build and on-chain comparison:

```bash
solana-verify build --library-name transfer_hook   --solana-version 3.1.8
solana-verify build --library-name closed_loop_amm --solana-version 3.1.8
solana-verify get-program-hash -u <mainnet-rpc> De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r
solana-verify get-program-hash -u <mainnet-rpc> CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom
```

`get-program-hash` reports the **Verified hash (trailing zeros stripped)** column above
(`352f460a…` and `4348834886a0…`).

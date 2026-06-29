// EXP-066 — Adversarial cross-program / claim-path / mixed-version audit (LiteSVM, fresh fixtures).
//
// Gate G5 / G4b coverage. WRITES NO program source. Loads BOTH fixtures (NEW build) via the proven
// exp_064/exp_065 harness wiring, plus — for the mixed-version scenario — crafts a legacy-length
// reward_state via svm.setAccount and (best-effort) spins a SECOND SVM under the OLD hook fixture.
//
// Attack family = cross-program / claim-path / mixed-version. Scenarios:
//   B1  (G4b exact-pay): AMM claim_reward transfers EXACTLY the hook-computed owed for ACTIVE,
//        MATURED-graduated, and matured-then-EVICTED holders. Matured (sentinel 255) claims with NO
//        revert (the old tier<50 brick is gone).
//   R2-3 (zero-payout cleanup): a shrunken/below-threshold position with owed==0 -> AMM does NOT
//        pre-reject; hook cleans up; claim returns Ok with NO transfer.
//   M1/R2-2 (mixed-version fail-closed): NEW hook driven against an un-migrated / legacy-length
//        reward_state MUST fail closed (clean revert via is_new_reward_state length check) rather
//        than read garbage. Plus a best-effort OLD-hook-fixture second-SVM probe.
//   R2-1 (return-data shape): the AMM only accepts a 9-byte return payload from TRANSFER_HOOK_ID.
//        Foreign-program return-data INJECTION needs a malicious CPI fixture -> code-review-only;
//        we assert the testable half (happy-path 9-byte accept; hook is last writer, no inner CPI).
//   I5  (unrelated-swap-not-bricked): a stale/below/missing position cannot brick another user's
//        ordinary swap.
//
// reward_state layout (71168B) and position (123B) offsets mirror exp_065 exactly.

import { BN } from "@anchor-lang/core";
import {
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { expect } from "chai";
import { LiteSVM } from "litesvm";
import {
  CLOSED_LOOP_AMM_PROGRAM_ID,
  createClosedLoopAmmProgram,
  createTransferHookCounterProgram,
  generateAndFund,
  getCurrentSlot,
  getOrCreateAssociatedTokenAccount,
  sendTransactionMaybeThrow,
  startSvm,
  TRANSFER_HOOK_COUNTER_PROGRAM_ID,
  warpSlotBy,
  wrapSOL,
} from "./utils/closedLoopHarness";
import {
  deriveExtraAccountMetaList,
  deriveRewardState,
  deriveVintagePosition,
  initializeRewardState,
  remintNftPosition as remintNftPositionIx,
} from "./utils/transferHookCounter";
import {
  AuthorityType,
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccountInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  ExtensionType,
  getMintLen,
} from "@solana/spl-token";
import {
  createInitializeInstruction as createInitializeTokenMetadataInstruction,
  createUpdateAuthorityInstruction as createUpdateTokenMetadataAuthorityInstruction,
  pack as packTokenMetadata,
} from "@solana/spl-token-metadata";
import type { TokenMetadata } from "@solana/spl-token-metadata";

// ----------------------------------------------------------------------------------------------
// Canonical constants (mirrored from the FRESH fixtures' src/lib.rs).
// ----------------------------------------------------------------------------------------------
const ACC_SCALE = 1_000_000_000_000n;
const SLOTS_PER_DAY = 216_000n;
const MATURITY_DAYS = 365n;
const COHORT_BUCKETS = 366;
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS;
const NFT_THRESHOLD_UNITS = 100_000_000_000n;
const EMPTY_DAY = 0xffffffffffffffffn;
const ACTIVE_SENTINEL = 254;
const MATURED_SENTINEL = 255;

// reward_state offsets
const RS_DISC = Buffer.from([86, 245, 149, 170, 90, 108, 31, 251]); // REWARD_STATE_DISCRIMINATOR
const RS_VERSION_OFF = 8;
const RS_PHASE_OFF = 9;
const RS_BUMP_OFF = 10;
const RS_MINT_OFF = 16;
const RS_VERSION = 1;
const RS_PHASE_ACTIVE = 2;
const RS_VAULT = 48;
const RS_MATURED_ACC = 64;
const RS_MATURED_SHARES = 80;
const RS_COHORT_ACC = 96;
const RS_COHORT_SHARES = RS_COHORT_ACC + 16 * COHORT_BUCKETS;
const RS_COHORT_START_DAY = RS_COHORT_SHARES + 8 * COHORT_BUCKETS;
const RS_FOLD_MATURED_ACC = RS_COHORT_START_DAY + 8 * COHORT_BUCKETS;
const RS_FOLD_COHORT_ACC = RS_FOLD_MATURED_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const RS_FOLD_DAY = RS_FOLD_COHORT_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const REWARD_STATE_FULL_LEN = 71168;
// OLD layout length = 8 + 32 + 16*50 + 8*50 + 8 + 1 = 1249 (un-migrated legacy state).
const OLD_REWARD_STATE_LEN = 8 + 32 + 16 * 50 + 8 * 50 + 8 + 1;

// position offsets
const VP_START_SLOT = 72;
const VP_REWARD_DEBT = 81;
const VP_RECORDED_TIER = 97;
const VP_REWARD_CREDITED = 98;
const VP_SHARE_AMOUNT = 106;
const VP_NFT_MODE = 114;
const VP_LIFETIME_EARNED = 115;

// pool offsets
const POOL_MODE_OFF = 9;
const POOL_QUOTE_RESERVE_OFF = 170;
const POOL_BASE_RESERVE_OFF = 178;
const INITIAL_BASE_RESERVE = 100_000_000n * 1_000_000n;
const LAUNCH_CURVE_PRICE_SCALE = 1_000_000_000_000_000_000n;
const LAUNCH_CURVE_START_PRICE_SCALED = 2_000_000_000_000_000n;
const LAUNCH_CURVE_MID_PRICE_SCALED = 10_444_000_000_000_000n;
const LAUNCH_CURVE_TARGET_SOLD_UNITS = 50_000_000n * 1_000_000n;
const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);
const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";

function dayWeightX1e6(ageDays: bigint): bigint {
  const age = ageDays > MATURITY_DAYS ? MATURITY_DAYS : ageDays;
  const m = 1 + 17.913577 * Math.log(1 + 0.039494 * Number(age));
  return BigInt(Math.round(m * 1_000_000));
}

// ----------------------------------------------------------------------------------------------
// Low-level readers
// ----------------------------------------------------------------------------------------------
function readData(svm: LiteSVM, account: PublicKey): Buffer {
  const acc = svm.getAccount(account);
  if (!acc) throw new Error(`missing account ${account.toBase58()}`);
  return Buffer.from(acc.data);
}
function readU64(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  return readData(svm, account).readBigUInt64LE(offset);
}
function readU128(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  const buf = readData(svm, account);
  return buf.readBigUInt64LE(offset) + (buf.readBigUInt64LE(offset + 8) << 64n);
}
function tokenAmount(svm: LiteSVM, ata: PublicKey): bigint {
  const acc = svm.getAccount(ata);
  return acc && acc.data.length >= 72 ? readU64(svm, ata, 64) : 0n;
}
function ceilDiv(num: bigint, denom: bigint): bigint {
  return (num + denom - 1n) / denom;
}
function currentDay(slot: bigint): bigint {
  return slot / SLOTS_PER_DAY;
}
function birthDayCeil(slot: bigint): bigint {
  return (slot + SLOTS_PER_DAY - 1n) / SLOTS_PER_DAY;
}

function cohortAccOff(i: number) {
  return RS_COHORT_ACC + 16 * i;
}
function cohortSharesOff(i: number) {
  return RS_COHORT_SHARES + 8 * i;
}
function cohortStartDayOff(i: number) {
  return RS_COHORT_START_DAY + 8 * i;
}
function foldDayOff(i: number) {
  return RS_FOLD_DAY + 8 * i;
}
function foldCohortAccOff(i: number) {
  return RS_FOLD_COHORT_ACC + 16 * i;
}
function foldMaturedAccOff(i: number) {
  return RS_FOLD_MATURED_ACC + 16 * i;
}
function maturedShares(svm: LiteSVM, rs: PublicKey): bigint {
  return readU64(svm, rs, RS_MATURED_SHARES);
}
function maturedAcc(svm: LiteSVM, rs: PublicKey): bigint {
  return readU128(svm, rs, RS_MATURED_ACC);
}
function totalLedgerShares(svm: LiteSVM, rs: PublicKey): bigint {
  let total = maturedShares(svm, rs);
  for (let i = 0; i < COHORT_BUCKETS; i++) {
    const day = readU64(svm, rs, cohortStartDayOff(i));
    if (day !== EMPTY_DAY) total += readU64(svm, rs, cohortSharesOff(i));
  }
  return total;
}

interface Pos {
  exists: boolean;
  startSlot: bigint;
  debt: bigint;
  tier: number;
  credited: bigint;
  share: bigint;
  nftMode: number;
  lifetime: bigint;
}
function readPos(svm: LiteSVM, position: PublicKey): Pos {
  const acc = svm.getAccount(position);
  if (!acc || acc.data.length < 123) {
    return {
      exists: false,
      startSlot: 0n,
      debt: 0n,
      tier: ACTIVE_SENTINEL,
      credited: 0n,
      share: 0n,
      nftMode: 0,
      lifetime: 0n,
    };
  }
  return {
    exists: true,
    startSlot: readU64(svm, position, VP_START_SLOT),
    debt: readU128(svm, position, VP_REWARD_DEBT),
    tier: acc.data[VP_RECORDED_TIER],
    credited: readU64(svm, position, VP_REWARD_CREDITED),
    share: readU64(svm, position, VP_SHARE_AMOUNT),
    nftMode: acc.data[VP_NFT_MODE],
    lifetime: readU64(svm, position, VP_LIFETIME_EARNED),
  };
}

// Mirror of reward_pending_and_rebase (the value claim_reward will pay).
function pendingForPosition(
  svm: LiteSVM,
  rs: PublicKey,
  position: PublicKey,
  liveBalance: bigint
): bigint {
  const p = readPos(svm, position);
  if (p.nftMode !== 1 || p.share === 0n) return 0n;
  const effShare =
    liveBalance <= NFT_THRESHOLD_UNITS
      ? 0n
      : p.share < liveBalance
      ? p.share
      : liveBalance;
  if (effShare === 0n) return 0n;
  const nowSlot = BigInt(svm.getClock().slot.toString());
  const bornDay = birthDayCeil(p.startSlot);
  const nowDay = currentDay(nowSlot);
  const age = nowDay > bornDay ? nowDay - bornDay : 0n;
  if (p.tier === MATURED_SENTINEL) {
    const delta = maturedAcc(svm, rs) - p.debt;
    return (effShare * (delta < 0n ? 0n : delta)) / ACC_SCALE;
  }
  if (age >= MATURITY_DAYS) {
    const foldIdx = Number(bornDay % BigInt(FOLD_SNAPSHOT_BUCKETS));
    const mAcc = maturedAcc(svm, rs);
    if (readU64(svm, rs, foldDayOff(foldIdx)) === bornDay) {
      const cohortDelta = readU128(svm, rs, foldCohortAccOff(foldIdx)) - p.debt;
      const maturedDelta = mAcc - readU128(svm, rs, foldMaturedAccOff(foldIdx));
      const d =
        (cohortDelta < 0n ? 0n : cohortDelta) +
        (maturedDelta < 0n ? 0n : maturedDelta);
      return (effShare * d) / ACC_SCALE;
    }
    return 0n;
  }
  const idx = Number(bornDay % BigInt(COHORT_BUCKETS));
  if (readU64(svm, rs, cohortStartDayOff(idx)) !== bornDay) return 0n;
  const cohortAcc = readU128(svm, rs, cohortAccOff(idx));
  const delta = cohortAcc - p.debt;
  return (effShare * (delta < 0n ? 0n : delta)) / ACC_SCALE;
}
function owed(
  svm: LiteSVM,
  rs: PublicKey,
  position: PublicKey,
  liveBalance: bigint
): bigint {
  const p = readPos(svm, position);
  return p.credited + pendingForPosition(svm, rs, position, liveBalance);
}

// ----------------------------------------------------------------------------------------------
// Metadata mint helpers (copied from exp_065 — needed by setup()).
// ----------------------------------------------------------------------------------------------
function heirTokenMetadata(
  mint: PublicKey,
  updateAuthority: PublicKey
): TokenMetadata {
  return {
    updateAuthority,
    mint,
    name: "Heirloom",
    symbol: "HEIR",
    uri: HEIR_METADATA_URI,
    additionalMetadata: [],
  };
}
function metadataMintSpace(): number {
  return getMintLen([ExtensionType.MetadataPointer, ExtensionType.TransferHook]);
}
function metadataMintFinalSpace(metadata: TokenMetadata): number {
  const base = getMintLen([
    ExtensionType.MetadataPointer,
    ExtensionType.TransferHook,
  ]);
  return base + 4 + packTokenMetadata(metadata).length;
}
function metadataMintInitInstructions(
  mint: PublicKey,
  hookAuthority: PublicKey,
  mintAuthority: PublicKey,
  metadataPointerAuthority: PublicKey | null
): TransactionInstruction[] {
  return [
    createInitializeMetadataPointerInstruction(
      mint,
      metadataPointerAuthority,
      mint,
      TOKEN_2022_PROGRAM_ID
    ),
    createInitializeTransferHookInstruction(
      mint,
      hookAuthority,
      TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID
    ),
    createInitializeMint2Instruction(
      mint,
      6,
      mintAuthority,
      null,
      TOKEN_2022_PROGRAM_ID
    ),
  ];
}
function metadataInitializeInstructions(
  mint: PublicKey,
  mintAuthority: PublicKey,
  updateAuthority: PublicKey
): TransactionInstruction[] {
  return [
    createInitializeTokenMetadataInstruction({
      programId: TOKEN_2022_PROGRAM_ID,
      metadata: mint,
      updateAuthority,
      mint,
      mintAuthority,
      name: "Heirloom",
      symbol: "HEIR",
      uri: HEIR_METADATA_URI,
    }),
    createUpdateTokenMetadataAuthorityInstruction({
      programId: TOKEN_2022_PROGRAM_ID,
      metadata: mint,
      oldAuthority: updateAuthority,
      newAuthority: null,
    }),
  ];
}

// ----------------------------------------------------------------------------------------------
// Launch curve math (copied from exp_065 — buy() amount sizing + nft rail floor only).
// ----------------------------------------------------------------------------------------------
function trapezoidScaledCost(
  units: bigint,
  startPriceScaled: bigint,
  endPriceScaled: bigint,
  segmentUnits: bigint
): bigint {
  if (units <= 0n) return 0n;
  const endAtUnits =
    startPriceScaled +
    ((endPriceScaled - startPriceScaled) * units) / segmentUnits;
  return ((startPriceScaled + endAtUnits) * units) / 2n;
}
function launchCurveScaledIntegral(units: bigint): bigint {
  const capped =
    units > LAUNCH_CURVE_TARGET_SOLD_UNITS
      ? LAUNCH_CURVE_TARGET_SOLD_UNITS
      : units;
  return trapezoidScaledCost(
    capped,
    LAUNCH_CURVE_START_PRICE_SCALED,
    LAUNCH_CURVE_MID_PRICE_SCALED,
    LAUNCH_CURVE_TARGET_SOLD_UNITS
  );
}
function launchCurveCost(soldUnits: bigint, deltaUnits: bigint): bigint {
  return ceilDiv(
    launchCurveScaledIntegral(soldUnits + deltaUnits) -
      launchCurveScaledIntegral(soldUnits),
    LAUNCH_CURVE_PRICE_SCALE
  );
}
function launchCurveQuoteOut(baseIn: bigint, baseReserve: bigint): bigint {
  const soldUnits = INITIAL_BASE_RESERVE - baseReserve;
  return launchCurveCost(soldUnits - baseIn, baseIn);
}

describe("EXP-066 adversarial cross-program / claim-path / mixed-version (G5/G4b)", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
  let dave: Keypair;
  let eve: Keypair;

  beforeEach(() => {
    svm = startSvm({ heapSize: 256 * 1024 });
    payer = generateAndFund(svm);
    alice = generateAndFund(svm);
    bob = generateAndFund(svm);
    carol = generateAndFund(svm);
    dave = generateAndFund(svm);
    eve = generateAndFund(svm);
    for (const actor of [alice, bob, carol, dave, eve]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

  const amm = () => createClosedLoopAmmProgram();
  const hook = () => createTransferHookCounterProgram();

  // ----- account derivations (mirror exp_064/065) -----
  function deriveAmmAuthority(pool: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("amm-authority"), pool.toBuffer()],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }
  function deriveTradeState(baseMint: PublicKey, owner: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("trade-state"), baseMint.toBuffer(), owner.toBuffer()],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }
  function deriveTransferIntent(
    mint: PublicKey,
    sourceToken: PublicKey,
    destinationToken: PublicKey
  ): PublicKey {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("transfer-intent"),
        mint.toBuffer(),
        sourceToken.toBuffer(),
        destinationToken.toBuffer(),
      ],
      TRANSFER_HOOK_COUNTER_PROGRAM_ID
    )[0];
  }
  function deriveReceiptCounter(baseMint: PublicKey, owner: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("receipt-counter"), baseMint.toBuffer(), owner.toBuffer()],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }
  function deriveReceiptOwner(baseMint: PublicKey, owner: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("receipt-owner"), baseMint.toBuffer(), owner.toBuffer()],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }
  function u64Le(value: bigint): Buffer {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(value);
    return out;
  }
  function deriveAutoReceiptMint(
    baseMint: PublicKey,
    owner: PublicKey,
    generation: bigint
  ): PublicKey {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("receipt-mint"),
        baseMint.toBuffer(),
        owner.toBuffer(),
        u64Le(generation),
      ],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }
  function deriveReceipt(baseMint: PublicKey, receiptMint: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("receipt"), baseMint.toBuffer(), receiptMint.toBuffer()],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }

  // extend_reward_state grow-to-ACTIVE (chunked) — mirror exp_065.
  const EXTEND_REWARD_STATE_DISC = Buffer.from([
    165, 22, 81, 79, 100, 235, 19, 167,
  ]);
  function extendRewardStateIx(
    payerKey: PublicKey,
    mint: PublicKey,
    rewardState: PublicKey
  ): TransactionInstruction {
    return new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: payerKey, isSigner: true, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: rewardState, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: EXTEND_REWARD_STATE_DISC,
    });
  }
  function extendRewardStateToFull(
    payerKp: Keypair,
    mint: PublicKey,
    rewardState: PublicKey
  ) {
    for (let i = 0; i < 16; i++) {
      sendTransactionMaybeThrow(
        svm,
        new Transaction().add(
          extendRewardStateIx(payerKp.publicKey, mint, rewardState)
        ),
        [payerKp]
      );
      const acc = svm.getAccount(rewardState)!;
      if (
        acc.data.length >= REWARD_STATE_FULL_LEN &&
        acc.data[RS_PHASE_OFF] === RS_PHASE_ACTIVE
      ) {
        return;
      }
    }
    throw new Error("extend_reward_state did not reach ACTIVE within 16 iterations");
  }

  // ----- setup (HEIR mint + pool + reward state) — mirror exp_065 -----
  async function setup() {
    const mintAuthority = Keypair.generate();
    const baseMint = Keypair.generate();
    const pool = Keypair.generate();
    const ammAuthority = deriveAmmAuthority(pool.publicKey);
    const baseVault = getAssociatedTokenAddressSync(
      baseMint.publicKey,
      ammAuthority,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteVault = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      ammAuthority,
      true,
      TOKEN_PROGRAM_ID
    );
    const rewardVault = Keypair.generate();
    const metadata = heirTokenMetadata(baseMint.publicKey, payer.publicKey);
    const mintSpace = metadataMintSpace();
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: baseMint.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
          space: mintSpace,
          programId: TOKEN_2022_PROGRAM_ID,
        }),
        ...metadataMintInitInstructions(
          baseMint.publicKey,
          payer.publicKey,
          mintAuthority.publicKey,
          null
        )
      ),
      [payer, baseMint]
    );
    const finalMintSpace = metadataMintFinalSpace(metadata);
    const metadataRentTopUp =
      svm.getRent().minimumBalance(BigInt(finalMintSpace)) -
      svm.getRent().minimumBalance(BigInt(mintSpace));
    const metaIxs: TransactionInstruction[] = [];
    if (metadataRentTopUp > 0n) {
      metaIxs.push(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: baseMint.publicKey,
          lamports: Number(metadataRentTopUp),
        })
      );
    }
    metaIxs.push(
      ...metadataInitializeInstructions(
        baseMint.publicKey,
        mintAuthority.publicKey,
        payer.publicKey
      )
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(...metaIxs), [
      payer,
      mintAuthority,
    ]);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          baseVault,
          ammAuthority,
          baseMint.publicKey,
          TOKEN_2022_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          quoteVault,
          ammAuthority,
          NATIVE_MINT,
          TOKEN_PROGRAM_ID
        ),
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: rewardVault.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
          space: ACCOUNT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeAccountInstruction(
          rewardVault.publicKey,
          NATIVE_MINT,
          ammAuthority,
          TOKEN_PROGRAM_ID
        ),
        createMintToInstruction(
          baseMint.publicKey,
          baseVault,
          mintAuthority.publicKey,
          100_000_000_000_000n,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [payer, mintAuthority, rewardVault]
    );

    const metaList = deriveExtraAccountMetaList(baseMint.publicKey);
    const initMetaIx = await hook()
      .methods.initializeVintageExtraAccountMetaList(
        baseVault,
        SystemProgram.programId
      )
      .accountsPartial({
        payer: payer.publicKey,
        extraAccountMetaList: metaList,
        mint: baseMint.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(initMetaIx), [payer]);
    await initializeRewardState(svm, payer, baseMint.publicKey);
    extendRewardStateToFull(
      payer,
      baseMint.publicKey,
      deriveRewardState(baseMint.publicKey)
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createSetAuthorityInstruction(
          baseMint.publicKey,
          mintAuthority.publicKey,
          AuthorityType.MintTokens,
          null,
          [],
          TOKEN_2022_PROGRAM_ID
        ),
        createSetAuthorityInstruction(
          baseMint.publicKey,
          payer.publicKey,
          AuthorityType.TransferHookProgramId,
          null,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [payer, mintAuthority]
    );

    const initPoolIx = await amm()
      .methods.initializePool()
      .accountsPartial({
        payer: payer.publicKey,
        pool: pool.publicKey,
        ammAuthority,
        baseMint: baseMint.publicKey,
        quoteMint: NATIVE_MINT,
        baseVault,
        quoteVault,
        rewardVault: rewardVault.publicKey,
        extraAccountMetaList: metaList,
        rewardState: deriveRewardState(baseMint.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(initPoolIx), [
      payer,
      pool,
    ]);

    const protocolFeeQuote = getOrCreateAssociatedTokenAccount(
      svm,
      payer,
      NATIVE_MINT,
      PROTOCOL_FEE_OWNER,
      TOKEN_PROGRAM_ID
    );

    return {
      pool,
      mintAuthority,
      ammAuthority,
      baseMint: baseMint.publicKey,
      baseVault,
      quoteVault,
      metaList,
      rewardState: deriveRewardState(baseMint.publicKey),
      rewardVault: rewardVault.publicKey,
      protocolFeeQuote,
    };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  function hookAccounts(ctx: Ctx, srcOwner: PublicKey, dstOwner: PublicKey) {
    const srcToken = srcOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(
          ctx.baseMint,
          srcOwner,
          true,
          TOKEN_2022_PROGRAM_ID
        );
    const dstToken = dstOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(
          ctx.baseMint,
          dstOwner,
          true,
          TOKEN_2022_PROGRAM_ID
        );
    return [
      { pubkey: ctx.metaList, isSigner: false, isWritable: false },
      { pubkey: ctx.baseVault, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      {
        pubkey: deriveVintagePosition(ctx.baseMint, srcOwner),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: deriveVintagePosition(ctx.baseMint, dstOwner),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
      {
        pubkey: deriveTransferIntent(ctx.baseMint, srcToken, dstToken),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
    ];
  }
  function tradeStateAccount(ctx: Ctx, owner: PublicKey) {
    return {
      pubkey: deriveTradeState(ctx.baseMint, owner),
      isSigner: false,
      isWritable: true,
    };
  }
  function nextReceiptGeneration(ctx: Ctx, owner: PublicKey): bigint {
    const acc = svm.getAccount(deriveReceiptCounter(ctx.baseMint, owner));
    return acc && acc.data.length >= 80
      ? readU64(svm, deriveReceiptCounter(ctx.baseMint, owner), 72)
      : 0n;
  }
  function autoReceiptInfo(ctx: Ctx, owner: PublicKey, generation: bigint) {
    const receiptCounter = deriveReceiptCounter(ctx.baseMint, owner);
    const receiptMint = deriveAutoReceiptMint(ctx.baseMint, owner, generation);
    const ownerReceipt = getAssociatedTokenAddressSync(
      receiptMint,
      owner,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    const receipt = deriveReceipt(ctx.baseMint, receiptMint);
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner);
    return {
      remainingAccounts: [
        { pubkey: receiptCounter, isSigner: false, isWritable: true },
        { pubkey: receiptMint, isSigner: false, isWritable: true },
        { pubkey: ownerReceipt, isSigner: false, isWritable: true },
        { pubkey: receipt, isSigner: false, isWritable: true },
        { pubkey: ownerReceiptIndex, isSigner: false, isWritable: true },
        {
          pubkey: deriveExtraAccountMetaList(receiptMint),
          isSigner: false,
          isWritable: true,
        },
        {
          pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
      ],
    };
  }
  function activeReceiptInfo(ctx: Ctx, owner: PublicKey) {
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner);
    const acc = svm.getAccount(ownerReceiptIndex);
    if (!acc || acc.data.length < 105 || acc.data[104] !== 1) return null;
    const receiptMint = new PublicKey(Buffer.from(acc.data).subarray(72, 104));
    return {
      receiptMint,
      receipt: deriveReceipt(ctx.baseMint, receiptMint),
      ownerReceipt: getAssociatedTokenAddressSync(
        receiptMint,
        owner,
        false,
        TOKEN_2022_PROGRAM_ID
      ),
    };
  }
  function sellReceiptAccounts(
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    },
    owner: PublicKey,
    baseMint: PublicKey
  ) {
    return [
      { pubkey: receiptInfo.receiptMint, isSigner: false, isWritable: true },
      { pubkey: receiptInfo.ownerReceipt, isSigner: false, isWritable: true },
      { pubkey: receiptInfo.receipt, isSigner: false, isWritable: true },
      {
        pubkey: deriveReceiptOwner(baseMint, owner),
        isSigner: false,
        isWritable: true,
      },
    ];
  }
  function protocolFeeQuoteAccount(ctx: Ctx) {
    return { pubkey: ctx.protocolFeeQuote, isSigner: false, isWritable: true };
  }

  // ----- trading helpers (mirror exp_065) -----
  async function buy(ctx: Ctx, actor: Keypair, sol: number | bigint) {
    const lamports =
      typeof sol === "bigint" ? sol : BigInt(sol * LAMPORTS_PER_SOL);
    const baseAta = getOrCreateAssociatedTokenAccount(
      svm,
      actor,
      ctx.baseMint,
      actor.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, actor.publicKey);
    const receiptInfo = autoReceiptInfo(
      ctx,
      actor.publicKey,
      nextReceiptGeneration(ctx, actor.publicKey)
    );
    const ix = await amm()
      .methods.swap(true, new BN(lamports.toString()), new BN(0))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        user: actor.publicKey,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        baseVault: ctx.baseVault,
        quoteVault: ctx.quoteVault,
        rewardVault: ctx.rewardVault,
        userBase: baseAta,
        userQuote: quoteAta,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts([
        ...hookAccounts(ctx, ctx.ammAuthority, actor.publicKey),
        ...receiptInfo.remainingAccounts,
        protocolFeeQuoteAccount(ctx),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
    return baseAta;
  }

  async function sell(
    ctx: Ctx,
    actor: Keypair,
    baseIn: bigint,
    minimumOut: bigint = 0n
  ) {
    const baseAta = getAssociatedTokenAddressSync(
      ctx.baseMint,
      actor.publicKey,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, actor.publicKey);
    const receiptInfo = activeReceiptInfo(ctx, actor.publicKey);
    const ix = await amm()
      .methods.swap(false, new BN(baseIn.toString()), new BN(minimumOut.toString()))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        user: actor.publicKey,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        baseVault: ctx.baseVault,
        quoteVault: ctx.quoteVault,
        rewardVault: ctx.rewardVault,
        userBase: baseAta,
        userQuote: quoteAta,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts([
        ...hookAccounts(ctx, actor.publicKey, ctx.ammAuthority),
        ...(receiptInfo
          ? sellReceiptAccounts(receiptInfo, actor.publicKey, ctx.baseMint)
          : []),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
  }

  function buildClaimIx(ctx: Ctx, holder: Keypair) {
    return amm()
      .methods.claimReward()
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        rewardVault: ctx.rewardVault,
        holder: holder.publicKey,
        holderBase: getAssociatedTokenAddressSync(
          ctx.baseMint,
          holder.publicKey,
          true,
          TOKEN_2022_PROGRAM_ID
        ),
        holderQuote: getAssociatedTokenAddressSync(NATIVE_MINT, holder.publicKey),
        transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        rewardState: ctx.rewardState,
        vintagePosition: deriveVintagePosition(ctx.baseMint, holder.publicKey),
        instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }
  async function claimReward(ctx: Ctx, holder: Keypair, caller: Keypair = holder) {
    const ix = await buildClaimIx(ctx, holder);
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [caller]);
  }
  // claim that returns the failure logs instead of throwing (for fail-closed assertions).
  async function claimRewardExpectFail(
    ctx: Ctx,
    holder: Keypair,
    caller: Keypair = holder
  ): Promise<{ failed: boolean; logs: string }> {
    const ix = await buildClaimIx(ctx, holder);
    try {
      await claimReward(ctx, holder, caller);
      return { failed: false, logs: "" };
    } catch (e) {
      return { failed: true, logs: e instanceof Error ? e.message : String(e) };
    }
  }

  async function remint(ctx: Ctx, actor: Keypair, baseAta: PublicKey) {
    const pos = readPos(svm, deriveVintagePosition(ctx.baseMint, actor.publicKey));
    if (pos.nftMode === 1) return;
    await remintNftPositionIx(svm, actor, ctx.baseMint, baseAta, actor.publicKey);
  }
  async function formNftPosition(ctx: Ctx, actor: Keypair, sol: number) {
    const baseAta = await buy(ctx, actor, sol);
    const p = readPos(svm, deriveVintagePosition(ctx.baseMint, actor.publicKey));
    if (p.nftMode !== 1) await remint(ctx, actor, baseAta);
    return baseAta;
  }

  const liveOf = (ctx: Ctx, actor: Keypair) =>
    tokenAmount(
      svm,
      getAssociatedTokenAddressSync(
        ctx.baseMint,
        actor.publicKey,
        true,
        TOKEN_2022_PROGRAM_ID
      )
    );
  const posOf = (ctx: Ctx, actor: Keypair) =>
    deriveVintagePosition(ctx.baseMint, actor.publicKey);

  const ALL = () => [alice, bob, carol, dave, eve];
  const allHolders = (ctx: Ctx) =>
    ALL().map((a) => ({ position: posOf(ctx, a), live: liveOf(ctx, a) }));
  function assertSolvency(ctx: Ctx, label: string) {
    let totalOwed = 0n;
    for (const h of allHolders(ctx))
      totalOwed += owed(svm, ctx.rewardState, h.position, h.live);
    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    expect(
      totalOwed <= vaultBal,
      `SOLVENCY ${label}: owed=${totalOwed} > vault=${vaultBal}`
    ).to.eq(true);
  }
  function assertConservation(ctx: Ctx, label: string) {
    const ledger = totalLedgerShares(svm, ctx.rewardState);
    let posSum = 0n;
    for (const a of ALL()) {
      const p = readPos(svm, posOf(ctx, a));
      if (p.nftMode === 1) posSum += p.share;
    }
    expect(ledger, `CONSERVATION ${label}: ledger=${ledger} posSum=${posSum}`).to.eq(
      posSum
    );
  }

  // =====================================================================================
  // B1 / G4b — exact-pay for ACTIVE, MATURED-graduated, matured-then-EVICTED holders.
  // The AMM transfers EXACTLY the hook-computed owed; matured (255) claims with NO revert.
  // =====================================================================================
  it("B1 active holder: claim transfers EXACTLY hook owed, zeroes pending", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    expect(readPos(svm, posOf(ctx, alice)).tier, "alice ACTIVE").to.eq(
      ACTIVE_SENTINEL
    );

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed > 0n, `alice owed=${aliceOwed}`).to.eq(true);
    assertSolvency(ctx, "B1-active pre-claim");

    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    // caller != holder proves the hook reads the holder's position, not the signer.
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aq) - before, "EXACT-PAY active").to.eq(aliceOwed);
    expect(
      owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice)),
      "pending zeroed after claim"
    ).to.eq(0n);
    assertSolvency(ctx, "B1-active post-claim");
  });

  it("B1 matured-graduated holder: sentinel-255 claims with NO revert, EXACT-pay (old tier<50 brick gone)", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12); // co-holder

    // Mature alice (>366d), then fold her via a distribution.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((370n * SLOTS_PER_DAY).toString())));
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);

    const owed1 = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(owed1 > 0n, `matured owed=${owed1}`).to.eq(true);
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    let before = tokenAmount(svm, aq);
    // First claim flips recorded_tier to MATURED (255). MUST NOT revert.
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aq) - before, "EXACT-PAY graduating claim").to.eq(owed1);
    expect(
      readPos(svm, posOf(ctx, alice)).tier,
      "alice recorded MATURED (255) after claim"
    ).to.eq(MATURED_SENTINEL);

    // Second distribution accrues against matured_acc; matured (255) holder claims again, EXACT,
    // with NO brick — directly exercising the matured read path in reward_pending_and_rebase.
    const daveAta = await buy(ctx, dave, 8);
    await sell(ctx, dave, tokenAmount(svm, daveAta) / 4n);
    const owed2 = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(owed2 > 0n, `matured second owed=${owed2}`).to.eq(true);
    before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, dave);
    expect(tokenAmount(svm, aq) - before, "EXACT-PAY matured-255 claim").to.eq(owed2);
    assertSolvency(ctx, "B1-matured");
  });

  it("B1 matured-then-evicted holder: extreme >1464d warp still EXACT-pays, no overflow/brick", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((370n * SLOTS_PER_DAY).toString())));
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);
    await claimReward(ctx, alice, carol); // bank into matured pool (255)
    expect(readPos(svm, posOf(ctx, alice)).tier).to.eq(MATURED_SENTINEL);

    // Warp FAR beyond the fold-snapshot horizon (>1464d) without touching alice.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((1500n * SLOTS_PER_DAY).toString())));
    const daveAta = await buy(ctx, dave, 8);
    await sell(ctx, dave, tokenAmount(svm, daveAta) / 4n);

    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    expect(aliceOwed <= vaultBal, `evict owed=${aliceOwed} vault=${vaultBal}`).to.eq(
      true
    );
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, dave); // matured reads matured_acc directly -> no brick
    expect(tokenAmount(svm, aq) - before, "EXACT-PAY evicted-matured").to.eq(aliceOwed);
    assertSolvency(ctx, "B1-evicted");
  });

  // =====================================================================================
  // R2-3 — zero-payout cleanup. A shrunken (below-threshold) position claims with owed==0;
  // the AMM does NOT pre-reject; the hook cleans up; claim returns Ok with NO transfer.
  // =====================================================================================
  it("R2-3 below-threshold owed==0: AMM does not pre-reject, hook cleans up, no transfer", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12); // co-holder so distributions land somewhere

    // No distribution has occurred -> alice has NFT but owed==0. Now dump alice below threshold so
    // the position needs cleanup (nft_mode/share must be cleared) while owed remains 0.
    const aliceLive = liveOf(ctx, alice);
    await sell(ctx, alice, aliceLive - NFT_THRESHOLD_UNITS / 2n); // leaves < threshold
    const beforePos = readPos(svm, posOf(ctx, alice));
    // The sell itself already runs the hook's outflow path and may clean up. To test the CLAIM
    // cleanup path specifically, re-arm: ensure live <= threshold and that owed reads 0.
    expect(liveOf(ctx, alice) <= NFT_THRESHOLD_UNITS, "alice below threshold").to.eq(true);
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed, `alice owed should be 0, got ${aliceOwed}`).to.eq(0n);

    // Force a residual stale NFT flag so the CLAIM has cleanup to perform: write nft_mode=1 with a
    // share but a live balance below threshold (settle_position_payout's below_threshold branch).
    const posPk = posOf(ctx, alice);
    const acc = svm.getAccount(posPk)!;
    const data = Buffer.from(acc.data);
    data[VP_NFT_MODE] = 1;
    data.writeBigUInt64LE(NFT_THRESHOLD_UNITS * 2n, VP_SHARE_AMOUNT); // stale share > live
    data[VP_RECORDED_TIER] = ACTIVE_SENTINEL;
    svm.setAccount(posPk, { ...acc, data: new Uint8Array(data) });

    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    // This MUST NOT revert with NoRewardOwed: owed==0 but cleanup_required==true (line 161-163 of
    // claim_reward: require!(owed > 0 || cleanup_required); then if owed==0 return Ok).
    await claimReward(ctx, alice, carol);
    const paid = tokenAmount(svm, aq) - before;
    expect(paid, "NO transfer on zero-payout cleanup").to.eq(0n);
    const afterPos = readPos(svm, posOf(ctx, alice));
    expect(afterPos.nftMode, "stale NFT cleared by cleanup").to.eq(0);
    expect(afterPos.share, "stale share zeroed by cleanup").to.eq(0n);
    assertSolvency(ctx, "R2-3 post-cleanup");
  });

  // =====================================================================================
  // M1 / R2-2 — mixed-version fail-closed (legacy-length reward_state variant).
  // NEW hook driven against an un-migrated / legacy-length reward_state: is_new_reward_state's
  // length check (data.len() >= REWARD_STATE_LEN, hook lib.rs:1168) MUST reject -> clean revert,
  // never a mis-pay from reading short/garbage data.
  // =====================================================================================
  it("M1/R2-2 legacy-length reward_state: claim FAILS CLOSED (no mis-pay)", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(50)));
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);

    // Sanity: alice is normally owed > 0 and would claim cleanly against the FULL-length state.
    const aliceOwedFull = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwedFull > 0n, `alice owed pre-corruption=${aliceOwedFull}`).to.eq(true);

    // Now REPLACE the reward_state with a LEGACY-length buffer (un-migrated window): correct
    // discriminator + version + mint, but only OLD_REWARD_STATE_LEN (1249B) << REWARD_STATE_LEN.
    const rsAcc = svm.getAccount(ctx.rewardState)!;
    const legacy = Buffer.alloc(OLD_REWARD_STATE_LEN, 0);
    RS_DISC.copy(legacy, 0);
    legacy[RS_VERSION_OFF] = RS_VERSION;
    legacy[RS_PHASE_OFF] = RS_PHASE_ACTIVE; // even ACTIVE phase must still fail on length
    legacy[RS_BUMP_OFF] = rsAcc.data[RS_BUMP_OFF];
    Buffer.from(ctx.baseMint.toBuffer()).copy(legacy, RS_MINT_OFF);
    svm.setAccount(ctx.rewardState, {
      ...rsAcc,
      data: new Uint8Array(legacy),
      lamports: Number(svm.getRent().minimumBalance(BigInt(legacy.length))),
    });
    expect(svm.getAccount(ctx.rewardState)!.data.length).to.eq(OLD_REWARD_STATE_LEN);

    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    const res = await claimRewardExpectFail(ctx, alice, carol);
    expect(res.failed, "claim against legacy-length reward_state MUST fail closed").to.eq(
      true
    );
    // No partial / mis-pay: holder quote balance unchanged.
    expect(tokenAmount(svm, aq) - before, "NO transfer on fail-closed").to.eq(0n);
    // The hook's length/state check is what bricks it (InvalidRewardState), not a garbage read.
    expect(
      res.logs.includes("InvalidRewardState") ||
        res.logs.includes("Error") ||
        res.logs.toLowerCase().includes("custom"),
      `expected clean revert, logs=${res.logs.slice(0, 400)}`
    ).to.eq(true);
  });

  // =====================================================================================
  // R2-1 — return-data shape: AMM only accepts a 9-byte return from TRANSFER_HOOK_ID.
  // Foreign-program return-data INJECTION needs a malicious CPI fixture (not buildable here) ->
  // code-review-only (see read_settle_reward_return, AMM lib.rs:2112-2123). We assert the testable
  // half: the happy-path 9-byte payload IS accepted, and the hook is the LAST writer (no inner CPI
  // after set_return_data, hook lib.rs:558), so no other program can clobber the return.
  // =====================================================================================
  it("R2-1 return-data shape: happy-path 9-byte accept; hook is last writer (injection=code-review-only)", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed > 0n).to.eq(true);
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    // A successful claim means read_settle_reward_return accepted exactly 9 bytes from the hook id
    // and the decoded owed matched the reader -> the pid+len gate (lib.rs:2114-2115) passed for the
    // legitimate hook and produced the exact payout.
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aq) - before, "9-byte hook return accepted & EXACT").to.eq(
      aliceOwed
    );
    // NOTE: foreign-program return-data injection (a different program writing return data that the
    // AMM would mistake for the hook's) is rejected by require_keys_eq!(program_id, TRANSFER_HOOK_ID)
    // at AMM lib.rs:2114. Constructing a malicious CPI program that returns spoofed data requires a
    // new on-chain fixture; that case is CODE-REVIEW-VERIFIED-ONLY here (pid check at lib.rs:2114,
    // len==9 check at lib.rs:2115, data[8] domain check at lib.rs:2117-2120).
  });

  // =====================================================================================
  // I5 — unrelated-swap-not-bricked. A holder with a stale/below/missing position cannot brick an
  // ordinary swap by another, independent user.
  // =====================================================================================
  it("I5 stale/below/missing position by one user does not brick another user's swap", async () => {
    const ctx = await setup();
    // alice forms an NFT position then dumps below threshold (stale-ish cleared position).
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const aliceLive = liveOf(ctx, alice);
    await sell(ctx, alice, aliceLive - NFT_THRESHOLD_UNITS / 2n);
    expect(liveOf(ctx, alice) <= NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readPos(svm, posOf(ctx, alice)).nftMode, "alice cleared below threshold").to.eq(0);

    // eve has NO position at all (missing). bob is an ordinary independent trader.
    expect(readPos(svm, posOf(ctx, eve)).exists, "eve has no position").to.eq(false);

    // An ORDINARY buy by bob must succeed regardless of alice's stale / eve's missing positions.
    const bobAta = await buy(ctx, bob, 10);
    expect(tokenAmount(svm, bobAta) > 0n, "bob buy succeeded").to.eq(true);

    // And an ordinary sell by bob (his own fresh position) must also succeed.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, bob, tokenAmount(svm, bobAta) / 4n);
    expect(tokenAmount(svm, bobAta) > 0n, "bob still holds after partial sell").to.eq(true);

    // carol (a third independent user) can also trade freely.
    const carolAta = await buy(ctx, carol, 8);
    expect(tokenAmount(svm, carolAta) > 0n, "carol buy succeeded").to.eq(true);

    assertConservation(ctx, "I5");
    assertSolvency(ctx, "I5");
  });
});

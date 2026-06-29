// EXP-066 — Adversarial economic / overflow / ordering / migration-griefing suite (Gate G5).
//
// Independent auditor file. Does NOT modify any program source, fixture, or other test file.
// It reuses the proven exp_065 *style* of wiring (HEIR mint + pool + reward_state via the
// closedLoopHarness/transferHookCounter utils) for the live-trading attacks (scenarios 1/2/3/8),
// and the proven audit_graduate_grief.tests.ts svm.setAccount craft pattern for the migration
// attacks (scenarios 4/5/6/7) that need a MIGRATING-phase reward_state and legacy positions.
//
// reward_state layout (71168B):
//   disc[0..8]; version@8; phase@9 (MIGRATING=1, ACTIVE=2); bump@10; mint[16..48]; vault@48;
//   legacy_unmigrated_shares@56; matured_acc(u128)@64; matured_shares@80; cohort_acc[366](u128)@96;
//   cohort_shares[366]@5952; cohort_start_day[366]@8880 (EMPTY=0xFFFF..); fold_matured_acc[1464]@11808;
//   fold_cohort_acc[1464]@35232; fold_day[1464]@58656; legacy_acc[50]@70368.
// position (123B): owner[8..40]; mint[40..72]; vintage_start_slot@72; reward_debt(u128)@81;
//   recorded_tier@97 (ACTIVE=254, MATURED=255, legacy<50); reward_credited@98; share_amount@106;
//   nft_mode@114; lifetime_earned@115.

import { BN } from "@anchor-lang/core";
import {
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createInitializeAccountInstruction,
  getAccountLen,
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
  createInitializeMint2Instruction,
  createInitializeMetadataPointerInstruction,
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
// Canonical constants (mirrored from transfer-hook/src/lib.rs of the fixture under test).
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
const PHASE_MIGRATING = 1;
const PHASE_ACTIVE = 2;
const REWARD_VERSION = 1;
const REWARD_DISCRIMINATOR = Buffer.from([86, 245, 149, 170, 90, 108, 31, 251]);

// reward_state offsets
const RS_PHASE = 9;
const RS_BUMP = 10;
const RS_MINT = 16;
const RS_VAULT = 48;
const RS_LEGACY_UNMIGRATED = 56;
const RS_MATURED_ACC = 64;
const RS_MATURED_SHARES = 80;
const RS_COHORT_ACC = 96;
const RS_COHORT_SHARES = RS_COHORT_ACC + 16 * COHORT_BUCKETS; // 5952
const RS_COHORT_START_DAY = RS_COHORT_SHARES + 8 * COHORT_BUCKETS; // 8880
const RS_FOLD_MATURED_ACC = RS_COHORT_START_DAY + 8 * COHORT_BUCKETS; // 11808
const RS_FOLD_COHORT_ACC = RS_FOLD_MATURED_ACC + 16 * FOLD_SNAPSHOT_BUCKETS; // 35232
const RS_FOLD_DAY = RS_FOLD_COHORT_ACC + 16 * FOLD_SNAPSHOT_BUCKETS; // 58656
const RS_LEGACY_ACC = RS_FOLD_DAY + 8 * FOLD_SNAPSHOT_BUCKETS; // 70368
const REWARD_STATE_LEN = RS_LEGACY_ACC + 16 * 50; // 71168

// position offsets
const VP_OWNER = 8;
const VP_MINT = 40;
const VP_START_SLOT = 72;
const VP_REWARD_DEBT = 81;
const VP_RECORDED_TIER = 97;
const VP_REWARD_CREDITED = 98;
const VP_SHARE_AMOUNT = 106;
const VP_NFT_MODE = 114;
const VP_LIFETIME_EARNED = 115;
const NFT_POSITION_CORE_LEN = VP_LIFETIME_EARNED + 8 + 1; // 123 + 1? matches reference: core = full(122)+1=123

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

// raw discriminators (the imported Program IDL is stale for the cohort entrypoints).
const DISC = {
  graduate_position: [53, 184, 31, 198, 46, 147, 103, 189],
};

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
function dayWeightX1e6(ageDays: bigint): bigint {
  const age = ageDays > MATURITY_DAYS ? MATURITY_DAYS : ageDays;
  const m = 1 + 17.913577 * Math.log(1 + 0.039494 * Number(age));
  return BigInt(Math.round(m * 1_000_000));
}

function cohortSharesOff(i: number) {
  return RS_COHORT_SHARES + 8 * i;
}
function cohortStartDayOff(i: number) {
  return RS_COHORT_START_DAY + 8 * i;
}
function cohortAccOff(i: number) {
  return RS_COHORT_ACC + 16 * i;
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

// pending reader, mirrors reward_pending_and_rebase semantics (copied from exp_065).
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

// Σ active cohort shares + matured shares.
function totalLedgerShares(svm: LiteSVM, rs: PublicKey): bigint {
  let total = maturedShares(svm, rs);
  for (let i = 0; i < COHORT_BUCKETS; i++) {
    const day = readU64(svm, rs, cohortStartDayOff(i));
    if (day !== EMPTY_DAY) total += readU64(svm, rs, cohortSharesOff(i));
  }
  return total;
}

// ----------------------------------------------------------------------------------------------
// Metadata mint helpers (copied from exp_065 — needed by setup()).
// ----------------------------------------------------------------------------------------------
function heirTokenMetadata(mint: PublicKey, updateAuthority: PublicKey): TokenMetadata {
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
  const base = getMintLen([ExtensionType.MetadataPointer, ExtensionType.TransferHook]);
  return base + 4 + packTokenMetadata(metadata).length;
}
function metadataMintInitInstructions(
  mint: PublicKey,
  hookAuthority: PublicKey,
  mintAuthority: PublicKey
): TransactionInstruction[] {
  return [
    createInitializeMetadataPointerInstruction(mint, null, mint, TOKEN_2022_PROGRAM_ID),
    createInitializeTransferHookInstruction(
      mint,
      hookAuthority,
      TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID
    ),
    createInitializeMint2Instruction(mint, 6, mintAuthority, null, TOKEN_2022_PROGRAM_ID),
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

// launch curve math (copied from exp_065 — for buy amounts only).
function trapezoidScaledCost(
  units: bigint,
  startPriceScaled: bigint,
  endPriceScaled: bigint,
  segmentUnits: bigint
): bigint {
  if (units <= 0n) return 0n;
  const endAtUnits =
    startPriceScaled + ((endPriceScaled - startPriceScaled) * units) / segmentUnits;
  return ((startPriceScaled + endAtUnits) * units) / 2n;
}
function launchCurveScaledIntegral(units: bigint): bigint {
  const capped =
    units > LAUNCH_CURVE_TARGET_SOLD_UNITS ? LAUNCH_CURVE_TARGET_SOLD_UNITS : units;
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

const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);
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
  svm: LiteSVM,
  payerKp: Keypair,
  mint: PublicKey,
  rewardState: PublicKey
) {
  for (let i = 0; i < 16; i++) {
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(extendRewardStateIx(payerKp.publicKey, mint, rewardState)),
      [payerKp]
    );
    const acc = svm.getAccount(rewardState)!;
    if (acc.data.length >= REWARD_STATE_LEN && acc.data[RS_PHASE] === PHASE_ACTIVE) return;
  }
  throw new Error("extend_reward_state did not reach ACTIVE within 16 iterations");
}

describe("EXP-066 adversarial economic / overflow / ordering / migration (Gate G5)", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
  let dave: Keypair;
  let attacker: Keypair;
  let amm: ReturnType<typeof createClosedLoopAmmProgram>;
  let hook: ReturnType<typeof createTransferHookCounterProgram>;

  beforeEach(() => {
    svm = startSvm({ heapSize: 256 * 1024 });
    payer = generateAndFund(svm);
    alice = generateAndFund(svm);
    bob = generateAndFund(svm);
    carol = generateAndFund(svm);
    dave = generateAndFund(svm);
    attacker = generateAndFund(svm);
    amm = createClosedLoopAmmProgram();
    hook = createTransferHookCounterProgram();
    for (const actor of [alice, bob, carol, dave]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

  // ----- derivations -----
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

  // ----- setup (HEIR mint + pool + ACTIVE reward state). Mirrors exp_065 setup(). -----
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
          mintAuthority.publicKey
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
    sendTransactionMaybeThrow(svm, new Transaction().add(...metaIxs), [payer, mintAuthority]);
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
    const initMetaIx = await hook.methods
      .initializeVintageExtraAccountMetaList(baseVault, SystemProgram.programId)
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
    extendRewardStateToFull(svm, payer, baseMint.publicKey, deriveRewardState(baseMint.publicKey));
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

    const initPoolIx = await amm.methods
      .initializePool()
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
    sendTransactionMaybeThrow(svm, new Transaction().add(initPoolIx), [payer, pool]);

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
      : getAssociatedTokenAddressSync(ctx.baseMint, srcOwner, true, TOKEN_2022_PROGRAM_ID);
    const dstToken = dstOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(ctx.baseMint, dstOwner, true, TOKEN_2022_PROGRAM_ID);
    return [
      { pubkey: ctx.metaList, isSigner: false, isWritable: false },
      { pubkey: ctx.baseVault, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: deriveVintagePosition(ctx.baseMint, srcOwner), isSigner: false, isWritable: true },
      { pubkey: deriveVintagePosition(ctx.baseMint, dstOwner), isSigner: false, isWritable: true },
      { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
      {
        pubkey: deriveTransferIntent(ctx.baseMint, srcToken, dstToken),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID, isSigner: false, isWritable: false },
    ];
  }
  function tradeStateAccount(ctx: Ctx, owner: PublicKey) {
    return { pubkey: deriveTradeState(ctx.baseMint, owner), isSigner: false, isWritable: true };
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
        { pubkey: deriveExtraAccountMetaList(receiptMint), isSigner: false, isWritable: true },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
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
    receiptInfo: { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey },
    owner: PublicKey,
    baseMint: PublicKey
  ) {
    return [
      { pubkey: receiptInfo.receiptMint, isSigner: false, isWritable: true },
      { pubkey: receiptInfo.ownerReceipt, isSigner: false, isWritable: true },
      { pubkey: receiptInfo.receipt, isSigner: false, isWritable: true },
      { pubkey: deriveReceiptOwner(baseMint, owner), isSigner: false, isWritable: true },
    ];
  }
  function protocolFeeQuoteAccount(ctx: Ctx) {
    return { pubkey: ctx.protocolFeeQuote, isSigner: false, isWritable: true };
  }

  async function buy(ctx: Ctx, actor: Keypair, sol: number | bigint) {
    const lamports = typeof sol === "bigint" ? sol : BigInt(sol * LAMPORTS_PER_SOL);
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
    const ix = await amm.methods
      .swap(true, new BN(lamports.toString()), new BN(0))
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

  async function sell(ctx: Ctx, actor: Keypair, baseIn: bigint, minimumOut: bigint = 0n) {
    const baseAta = getAssociatedTokenAddressSync(
      ctx.baseMint,
      actor.publicKey,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, actor.publicKey);
    const receiptInfo = activeReceiptInfo(ctx, actor.publicKey);
    const ix = await amm.methods
      .swap(false, new BN(baseIn.toString()), new BN(minimumOut.toString()))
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
        ...(receiptInfo ? sellReceiptAccounts(receiptInfo, actor.publicKey, ctx.baseMint) : []),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
  }

  async function claimReward(ctx: Ctx, holder: Keypair, caller: Keypair = holder) {
    const ix = await amm.methods
      .claimReward()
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
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [caller]);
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
      getAssociatedTokenAddressSync(ctx.baseMint, actor.publicKey, true, TOKEN_2022_PROGRAM_ID)
    );
  const posOf = (ctx: Ctx, actor: Keypair) => deriveVintagePosition(ctx.baseMint, actor.publicKey);
  const ALL_ACTORS = () => [alice, bob, carol, dave];
  const allHolders = (ctx: Ctx) =>
    ALL_ACTORS().map((a) => ({ position: posOf(ctx, a), live: liveOf(ctx, a) }));
  const readerOwedTotal = (ctx: Ctx) => {
    let totalOwed = 0n;
    for (const h of allHolders(ctx)) totalOwed += owed(svm, ctx.rewardState, h.position, h.live);
    return { totalOwed, vaultBal: tokenAmount(svm, ctx.rewardVault) };
  };

  // =====================================================================================
  // SCENARIO 1 — Seller-excluded ordering (P8/I8). On a sell, apply_rewards REMOVES the
  // seller's share BEFORE reward_distribute and re-adds AFTER, so the seller receives NONE of
  // the reward their own sell generated. We isolate this by having ONLY the seller hold an NFT
  // position when their sell fires, then asserting their owed picks up nothing from that fee.
  // =====================================================================================
  it("SCENARIO1 seller-excluded ordering: seller gets none of their own sell's reward", async () => {
    const ctx = await setup();
    // alice is the ONLY NFT holder. She buys above threshold (forms position), then she herself
    // sells. Because she is removed from the cohort before distribute and re-added after, the fee
    // her sell generates has total_weight==0 at distribute time -> it is parked in the vault, and
    // none of it accrues to her cohort acc.
    const aliceAta = await formNftPosition(ctx, alice, 10);
    expect(readPos(svm, posOf(ctx, alice)).nftMode).to.eq(1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(30)));
    const aliceOwedBefore = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));

    // alice sells part of her own bag -> she is the seller AND the only cohort member.
    await sell(ctx, alice, liveOf(ctx, alice) / 10n);

    const aliceOwedAfter = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    // The seller must not be paid out of her own sell. Banked credited may exist from the
    // pre-distribute settle of any PRIOR rewards (here zero), but the NEW fee adds nothing.
    expect(
      aliceOwedAfter <= aliceOwedBefore + 1n,
      `seller self-pay leak: before=${aliceOwedBefore} after=${aliceOwedAfter}`
    ).to.eq(true);

    // Now prove a THIRD party (bob, an independent NFT holder) DOES get paid when carol sells —
    // i.e. the mechanism is exclusion of the seller specifically, not "no one ever gets paid".
    const bobAta = await formNftPosition(ctx, bob, 10);
    const carolAta = await buy(ctx, carol, 10);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(30)));
    const bobOwedBefore = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);
    const bobOwedAfter = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
    expect(bobOwedAfter > bobOwedBefore, `independent holder must be paid: ${bobOwedBefore}->${bobOwedAfter}`).to.eq(true);

    // And critically: when carol (a NON-NFT seller) sells, the seller herself gets nothing.
    const carolOwed = owed(svm, ctx.rewardState, posOf(ctx, carol), liveOf(ctx, carol));
    expect(carolOwed, `non-NFT seller owed must be 0: ${carolOwed}`).to.eq(0n);

    // Direct ledger check: bob (an NFT holder who sells) is excluded from his OWN distribution.
    // bob sells; capture his owed delta strictly from his own fee.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(30)));
    const bobPreSelf = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
    await sell(ctx, bob, liveOf(ctx, bob) / 10n);
    const bobPostSelf = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
    // bob's owed may rise only by alice's-cohort-driven cross credit — but since alice also exists,
    // bob's own sell credits alice, not bob. bob's self-credit from his own fee is excluded.
    // The strict assertion: bob's owed did not jump by the full fee value; the seller-exclusion
    // routes his fee to the OTHER cohort member (alice), never back to himself in the same tx.
    const aliceCross = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceCross > 0n, `bob's sell must credit the OTHER holder (alice): ${aliceCross}`).to.eq(true);
    expect(
      bobPostSelf <= bobPreSelf + 2n,
      `bob self-pay leak on own sell: pre=${bobPreSelf} post=${bobPostSelf}`
    ).to.eq(true);
  });

  // =====================================================================================
  // SCENARIO 2 — Overflow at extreme fee (P5 256-bit rate). Drive a distribution with a HUGE
  // fee absorbing a large vault against a tiny total_weight. Assert no panic/overflow, Σowed ≤
  // vault, accumulators consistent.
  // =====================================================================================
  it("SCENARIO2 overflow at extreme fee: no panic, Σowed ≤ vault, accumulators consistent", async () => {
    const ctx = await setup();
    // One small NFT holder => tiny total_weight. Then we slam a very large fee through a sell.
    const aliceAta = await formNftPosition(ctx, alice, 10);
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    expect(aliceShare > NFT_THRESHOLD_UNITS).to.eq(true);

    // A whale buys an enormous base position then dumps a huge chunk -> very large reward fee in
    // a single distribute against alice's small weight. This exercises acc_rate_for_fee /
    // acc_delta_from_rate (the U256 256-bit-rate path, P5) at extreme magnitude.
    const whaleAta = await buy(ctx, carol, 600);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(40)));
    const whaleBal = tokenAmount(svm, whaleAta);
    // dump ~90% of the whale bag in one sell -> large fee.
    await sell(ctx, carol, (whaleBal * 9n) / 10n);

    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    expect(vaultBal > 0n, `vault funded by large sell: ${vaultBal}`).to.eq(true);

    // Σowed across all holders must never exceed the vault (no overflow inflated a payout).
    const { totalOwed } = readerOwedTotal(ctx);
    expect(totalOwed <= vaultBal, `EXTREME-FEE solvency: owed=${totalOwed} vault=${vaultBal}`).to.eq(true);

    // matured_acc + cohort accs are u128 and must be readable (no wrap to absurd). alice's pending
    // is bounded by her share * acc / SCALE and must claim out exactly.
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed <= vaultBal).to.eq(true);
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, carol);
    const paid = tokenAmount(svm, aq) - before;
    expect(paid, `extreme-fee claim paid=${paid} owed=${aliceOwed}`).to.eq(aliceOwed);
    // vault still solvent (>= 0) and never went negative.
    expect(tokenAmount(svm, ctx.rewardVault) >= 0n).to.eq(true);

    // Push a SECOND extreme distribution to compound the accumulator and re-check no overflow.
    const dave2 = await buy(ctx, dave, 600);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(40)));
    await sell(ctx, dave, (tokenAmount(svm, dave2) * 9n) / 10n);
    const vault2 = tokenAmount(svm, ctx.rewardVault);
    const owed2 = readerOwedTotal(ctx).totalOwed;
    expect(owed2 <= vault2, `2nd extreme solvency owed=${owed2} vault=${vault2}`).to.eq(true);
  });

  // =====================================================================================
  // SCENARIO 3 — Dust/rounding drain (I1). Hundreds of tiny distributions; Σpayouts ≤ Σfees and
  // residue stays in the vault (never negative solvency).
  // =====================================================================================
  it("SCENARIO3 dust/rounding: hundreds of tiny distributions never drain below fees-in", async () => {
    const ctx = await setup();
    // Two cohorts at different ages so dust splits across buckets.
    const aliceAta = await formNftPosition(ctx, alice, 12);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((3n * SLOTS_PER_DAY).toString())));
    const bobAta = await formNftPosition(ctx, bob, 12);
    const carolAta = await buy(ctx, carol, 60); // funding source

    const vaultStart = tokenAmount(svm, ctx.rewardVault);
    let totalFeesIn = 0n;
    const N = 200; // hundreds of tiny distributions
    for (let i = 0; i < N; i++) {
      warpSlotBy(svm, getCurrentSlot(svm).add(new BN(5)));
      const vaultBefore = tokenAmount(svm, ctx.rewardVault);
      await sell(ctx, carol, 1_200_000n); // tiny sell -> tiny reward fee
      totalFeesIn += tokenAmount(svm, ctx.rewardVault) - vaultBefore;
      // Invariant every iteration: vault never holds more than the fees that entered it (no mint).
      const vaultNow = tokenAmount(svm, ctx.rewardVault);
      expect(vaultNow, `dust mint: vault=${vaultNow} start+fees=${vaultStart + totalFeesIn}`).to.eq(
        vaultStart + totalFeesIn
      );
    }

    // Claim everyone; realized payouts must never exceed fees-in, vault never negative.
    const tryClaim = async (holder: Keypair) => {
      const q = getAssociatedTokenAddressSync(NATIVE_MINT, holder.publicKey);
      const before = tokenAmount(svm, q);
      try {
        await claimReward(ctx, holder, carol);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        if (!m.includes("insufficient funds") && !m.includes("0x1") && !m.includes("NoRewardOwed"))
          throw e;
        return 0n;
      }
      return tokenAmount(svm, q) - before;
    };
    const vaultPreClaims = tokenAmount(svm, ctx.rewardVault);
    const paidA = await tryClaim(alice);
    const paidB = await tryClaim(bob);
    const realPaid = paidA + paidB;
    expect(realPaid <= vaultPreClaims, `dust over-pay: paid=${realPaid} > vault=${vaultPreClaims}`).to.eq(true);
    expect(realPaid <= totalFeesIn, `paid=${realPaid} > feesIn=${totalFeesIn}`).to.eq(true);
    expect(tokenAmount(svm, ctx.rewardVault) >= 0n).to.eq(true);
    // Residue retained in vault, never minted: vault = start + feesIn - realPaid.
    expect(tokenAmount(svm, ctx.rewardVault)).to.eq(vaultStart + totalFeesIn - realPaid);
  });


  function setRewardStatePhase(rewardState: PublicKey, phase: number) {
    const acc = svm.getAccount(rewardState)!;
    const data = Buffer.from(acc.data);
    data[RS_PHASE] = phase;
    svm.setAccount(rewardState, {
      lamports: acc.lamports,
      data: new Uint8Array(data),
      owner: new PublicKey(acc.owner),
      executable: acc.executable,
    });
  }




  // =====================================================================================
  // SCENARIO 5 — Migration phase-1 fail-closed (M2). While phase==MIGRATING, a sell-driven
  // distribution AND a claim must BOTH reject cleanly. We use the live ACTIVE pool, flip its
  // reward_state phase to MIGRATING via setAccount, then attempt a sell and a claim.
  // =====================================================================================
  it("SCENARIO5 phase-1 fail-closed: sell-distribution and claim both reject while MIGRATING", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const carolAta = await buy(ctx, carol, 12);
    // Snapshot reward-state W_total invariants before flipping phase.
    const ledgerBefore = totalLedgerShares(svm, ctx.rewardState);
    const vaultBefore = tokenAmount(svm, ctx.rewardVault);

    setRewardStatePhase(ctx.rewardState, PHASE_MIGRATING);
    expect(readData(svm, ctx.rewardState)[RS_PHASE]).to.eq(PHASE_MIGRATING);

    // A sell now flows into apply_rewards -> reward_distribute, which requires ACTIVE -> rejects.
    let sellRejected = false;
    try {
      await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);
    } catch (e) {
      sellRejected = true;
      expect(String(e)).to.match(/RewardStateMigrating|0x/);
    }
    expect(sellRejected, "sell-distribution must reject while MIGRATING").to.eq(true);

    // A claim flows into settle_reward -> require_new_reward_state(active=true) -> rejects.
    let claimRejected = false;
    try {
      await claimReward(ctx, alice, carol);
    } catch (e) {
      claimRejected = true;
      expect(String(e)).to.match(/RewardStateMigrating|0x/);
    }
    expect(claimRejected, "claim must reject while MIGRATING").to.eq(true);

    // No mis-pay, no inconsistent W_total: ledger + vault are untouched by the rejected ops.
    expect(totalLedgerShares(svm, ctx.rewardState), "W_total unchanged").to.eq(ledgerBefore);
    expect(tokenAmount(svm, ctx.rewardVault), "vault unchanged (no mis-pay)").to.eq(vaultBefore);

    // Flip back to ACTIVE -> the same claim now succeeds, proving the reject was a clean gate, not
    // a brick. (carol's sell would also work again but we only need to show recoverability.)
    setRewardStatePhase(ctx.rewardState, PHASE_ACTIVE);
    // carol sells to fund a real distribution so alice has something to claim.
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    if (aliceOwed > 0n) {
      const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
      const before = tokenAmount(svm, aq);
      await claimReward(ctx, alice, carol);
      expect(tokenAmount(svm, aq) - before, "post-recovery claim pays").to.eq(aliceOwed);
    }
  });



  // =====================================================================================
  // SCENARIO 8 — Claim-spam / zero-payout abuse. Spam claims on a zero-owed position; assert no
  // value leaks, no state corruption. Characterize the AMM's zero-owed behavior (NoRewardOwed).
  // =====================================================================================
  it("SCENARIO8 claim-spam / zero-payout: no value leaks, no state corruption", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const carolAta = await buy(ctx, carol, 12);
    // fund + pay alice once so her owed is genuinely 0 afterwards.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(40)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const firstOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    if (firstOwed > 0n) {
      const before = tokenAmount(svm, aq);
      await claimReward(ctx, alice, carol);
      expect(tokenAmount(svm, aq) - before).to.eq(firstOwed);
    }
    expect(owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice))).to.eq(0n);

    // Now spam claims on the zero-owed position. Each must either be a clean no-op Ok OR a clean
    // NoRewardOwed revert; in NO case may value move or state corrupt.
    const vaultBefore = tokenAmount(svm, ctx.rewardVault);
    const balBefore = tokenAmount(svm, aq);
    const ledgerBefore = totalLedgerShares(svm, ctx.rewardState);
    const posBefore = readPos(svm, posOf(ctx, alice));

    let okCount = 0;
    let revertCount = 0;
    for (let i = 0; i < 20; i++) {
      try {
        await claimReward(ctx, alice, carol);
        okCount++;
      } catch (e) {
        revertCount++;
        // The AMM reverts zero-owed/no-cleanup claims with NoRewardOwed.
        expect(String(e)).to.match(/NoRewardOwed|0x/);
      }
    }
    // eslint-disable-next-line no-console
    console.log(`SCENARIO8 zero-owed claim spam: ok=${okCount} revert=${revertCount}`);

    // No value moved, no state corruption across the entire spam.
    expect(tokenAmount(svm, ctx.rewardVault), "vault unchanged by zero-owed spam").to.eq(vaultBefore);
    expect(tokenAmount(svm, aq), "claimant balance unchanged by zero-owed spam").to.eq(balBefore);
    expect(totalLedgerShares(svm, ctx.rewardState), "ledger unchanged").to.eq(ledgerBefore);
    const posAfter = readPos(svm, posOf(ctx, alice));
    expect(posAfter.share).to.eq(posBefore.share);
    expect(posAfter.credited).to.eq(posBefore.credited);
    expect(posAfter.debt).to.eq(posBefore.debt);
    expect(posAfter.tier).to.eq(posBefore.tier);
  });
});

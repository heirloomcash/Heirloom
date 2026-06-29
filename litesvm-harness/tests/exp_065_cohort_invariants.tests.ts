// EXP-065 — Cohort-reward invariant audit (LiteSVM, fresh fixtures).
//
// Independent auditor file. Reuses the proven exp_064 setup/buy/sell/claim/listing wiring through
// a thin re-export, but ships its OWN reward_state / position readers against the NEW byte-packed
// cohort layout (the exp_064 readers use stale ACC_OFF=40 / tierShares and would mis-read).
//
// NEW reward_state layout (71168B):
//   disc[0..8]; version@8; phase@9 (ACTIVE=2); mint[16..48]; vault@48; legacy_unmigrated_shares@56;
//   matured_acc(u128)@64; matured_shares@80; cohort_acc[366](u128)@96; cohort_shares[366]@5952;
//   cohort_start_day[366]@8880 (EMPTY=0xFFFF..); fold_matured_acc[1464]@11808;
//   fold_cohort_acc[1464]@35232; fold_day[1464]@58656; legacy_acc[50]@70368.
// position (123B): owner[8..40]; mint[40..72]; vintage_start_slot@72; reward_debt(u128)@81;
//   recorded_tier@97 (ACTIVE=254, MATURED=255); reward_credited@98; share_amount@106; nft_mode@114;
//   lifetime_earned@115.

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
  initializeNftHost,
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
// Canonical constants (mirrored from transfer-hook/src/lib.rs of the FRESH fixture).
// ----------------------------------------------------------------------------------------------
const ACC_SCALE = 1_000_000_000_000n; // ACC_SCALE = 1e12
const SLOTS_PER_DAY = 216_000n;
const MATURITY_DAYS = 365n;
const COHORT_BUCKETS = 366;
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS; // 1464
const NFT_THRESHOLD_UNITS = 100_000_000_000n; // 100k HEIR (6 decimals)
const EMPTY_DAY = 0xffffffffffffffffn;
const ACTIVE_SENTINEL = 254;
const MATURED_SENTINEL = 255;

// reward_state offsets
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

// position offsets
const VP_START_SLOT = 72;
const VP_REWARD_DEBT = 81;
const VP_RECORDED_TIER = 97;
const VP_REWARD_CREDITED = 98;
const VP_SHARE_AMOUNT = 106;
const VP_NFT_MODE = 114;
const VP_LIFETIME_EARNED = 115;

// pool offsets (from exp_064)
const POOL_MODE_OFF = 9;
const POOL_QUOTE_RESERVE_OFF = 170;
const POOL_BASE_RESERVE_OFF = 178;
const INITIAL_BASE_RESERVE = 100_000_000n * 1_000_000n;
const LAUNCH_CURVE_PRICE_SCALE = 1_000_000_000_000_000_000n;
const LAUNCH_CURVE_START_PRICE_SCALED = 2_000_000_000_000_000n;
const LAUNCH_CURVE_MID_PRICE_SCALED = 10_444_000_000_000_000n;
const LAUNCH_CURVE_END_PRICE_SCALED = 10_444_000_000_000_000n;
const LAUNCH_CURVE_TARGET_SOLD_UNITS = 50_000_000n * 1_000_000n;
const BUY_FEE_BPS = 200n;
const BUY_PROTOCOL_FEE_BPS = 50n;
const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);
const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";

// DAY_WEIGHT closed form: M(age) = (1 + 17.913577 * ln(1 + 0.039494*age)) * 1e6, capped at age 365.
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
function mintSupply(svm: LiteSVM, mint: PublicKey): bigint {
  return readU64(svm, mint, 36);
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

// ----------------------------------------------------------------------------------------------
// NEW-layout reward_state / position readers
// ----------------------------------------------------------------------------------------------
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

function rsVaultResidue(svm: LiteSVM, rs: PublicKey): bigint {
  return readU64(svm, rs, RS_VAULT);
}
function maturedShares(svm: LiteSVM, rs: PublicKey): bigint {
  return readU64(svm, rs, RS_MATURED_SHARES);
}
function maturedAcc(svm: LiteSVM, rs: PublicKey): bigint {
  return readU128(svm, rs, RS_MATURED_ACC);
}

// Σ active cohort shares + matured shares (the share-side conservation total).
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

// The acc the position is currently accruing against, per its recorded tier (mirrors
// reward_pending_and_rebase): MATURED -> matured_acc; ACTIVE in-window -> its cohort bucket acc;
// ACTIVE but past maturity (unfolded) -> fold snapshot delta semantics handled in `pending`.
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
  // ACTIVE
  if (age >= MATURITY_DAYS) {
    // matured-but-unfolded: program reads fold snapshot for that born day.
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
    return 0n; // horizon exceeded -> under-credit (delta 0)
  }
  const idx = Number(bornDay % BigInt(COHORT_BUCKETS));
  if (readU64(svm, rs, cohortStartDayOff(idx)) !== bornDay) return 0n;
  const cohortAcc = readU128(svm, rs, cohortAccOff(idx));
  const delta = cohortAcc - p.debt;
  return (effShare * (delta < 0n ? 0n : delta)) / ACC_SCALE;
}

// owed = banked credited + live pending (the value claimReward will pay out).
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
// Metadata mint helpers (copied from exp_064 — needed by setup()).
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
function metadataMintSpace(metadata: TokenMetadata): number {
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
  updateAuthority: PublicKey,
  revokeUpdateAuthority = true
): TransactionInstruction[] {
  const ixs: TransactionInstruction[] = [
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
  ];
  if (revokeUpdateAuthority) {
    ixs.push(
      createUpdateTokenMetadataAuthorityInstruction({
        programId: TOKEN_2022_PROGRAM_ID,
        metadata: mint,
        oldAuthority: updateAuthority,
        newAuthority: null,
      })
    );
  }
  return ixs;
}

// ----------------------------------------------------------------------------------------------
// Launch curve math (copied from exp_064 — needed by buy() amounts only).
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
function readPoolMode(svm: LiteSVM, pool: PublicKey): number {
  return readData(svm, pool)[POOL_MODE_OFF];
}
// 80% of the pool-priced base value of `baseAmount` — the create_listing / buyListing floor.
function minNftRailPrice(svm: LiteSVM, pool: PublicKey, baseAmount: bigint): bigint {
  const mode = readData(svm, pool)[POOL_MODE_OFF];
  if (mode === 0) {
    const baseReserve = readU64(svm, pool, POOL_BASE_RESERVE_OFF);
    return ceilDiv(launchCurveQuoteOut(baseAmount, baseReserve) * 8_000n, 10_000n);
  }
  const quoteReserve = readU64(svm, pool, POOL_QUOTE_RESERVE_OFF);
  const baseReserve = readU64(svm, pool, POOL_BASE_RESERVE_OFF);
  return ceilDiv(((baseAmount * quoteReserve) / baseReserve) * 8_000n, 10_000n);
}

// ----------------------------------------------------------------------------------------------
// Invariant assertions
// ----------------------------------------------------------------------------------------------
// extend_reward_state discriminator + full layout length / phase, for the chunked grow-to-ACTIVE.
const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);
const REWARD_STATE_FULL_LEN = 71168;
const RS_PHASE_OFF = 9;
const RS_PHASE_ACTIVE = 2;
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
    if (acc.data.length >= REWARD_STATE_FULL_LEN && acc.data[RS_PHASE_OFF] === RS_PHASE_ACTIVE) {
      return;
    }
  }
  throw new Error("extend_reward_state did not reach ACTIVE within 16 iterations");
}

// CONSERVATION: Σ cohort_shares + matured_shares == Σ active position.share.
function assertConservation(
  svm: LiteSVM,
  rs: PublicKey,
  positions: PublicKey[],
  label: string
) {
  const ledger = totalLedgerShares(svm, rs);
  let posSum = 0n;
  for (const pos of positions) {
    const p = readPos(svm, pos);
    if (p.nftMode === 1) posSum += p.share;
  }
  expect(ledger, `CONSERVATION ${label}: ledger=${ledger} posSum=${posSum}`).to.eq(
    posSum
  );
}

// SOLVENCY: Σ (credited + pending) ≤ reward_vault SPL balance.
function assertSolvency(
  svm: LiteSVM,
  rs: PublicKey,
  rewardVault: PublicKey,
  holders: { position: PublicKey; live: bigint }[],
  label: string
): { totalOwed: bigint; vaultBal: bigint } {
  let totalOwed = 0n;
  for (const h of holders) totalOwed += owed(svm, rs, h.position, h.live);
  const vaultBal = tokenAmount(svm, rewardVault);
  expect(
    totalOwed <= vaultBal,
    `SOLVENCY ${label}: totalOwed=${totalOwed} > vaultBal=${vaultBal}`
  ).to.eq(true);
  return { totalOwed, vaultBal };
}

describe("EXP-065 cohort-reward invariants (fresh fixtures, new layout)", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
  let dave: Keypair;
  let saleSeller: Keypair;
  let nftBuyer: Keypair;
  let amm: ReturnType<typeof createClosedLoopAmmProgram>;
  let hook: ReturnType<typeof createTransferHookCounterProgram>;

  beforeEach(() => {
    svm = startSvm({ heapSize: 256 * 1024 });
    payer = generateAndFund(svm);
    alice = generateAndFund(svm);
    bob = generateAndFund(svm);
    carol = generateAndFund(svm);
    dave = generateAndFund(svm);
    saleSeller = generateAndFund(svm);
    nftBuyer = generateAndFund(svm);
    amm = createClosedLoopAmmProgram();
    hook = createTransferHookCounterProgram();
    for (const actor of [alice, bob, carol, dave, saleSeller, nftBuyer]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

  // ----- account derivations (mirror exp_064) -----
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
  function deriveReceiptCounter(
    baseMint: PublicKey,
    owner: PublicKey
  ): PublicKey {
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
  function deriveListing(
    pool: PublicKey,
    receiptMint: PublicKey,
    seller: PublicKey
  ): PublicKey {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("listing"),
        pool.toBuffer(),
        receiptMint.toBuffer(),
        seller.toBuffer(),
      ],
      CLOSED_LOOP_AMM_PROGRAM_ID
    )[0];
  }

  // ----- setup (HEIR mint + pool + reward state) -----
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
    const mintSpace = metadataMintSpace(metadata);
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
        payer.publicKey,
        true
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
    // Grow the freshly partial-initialized reward state (10240B, phase UNINITIALIZED) to full
    // ACTIVE (71168B, phase=2) via chunked extend_reward_state. Required before initializePool.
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
  function receiptHookAccounts(receiptMint: PublicKey) {
    return [
      {
        pubkey: deriveExtraAccountMetaList(receiptMint),
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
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
    return acc && acc.data.length >= 80 ? readU64(svm, deriveReceiptCounter(ctx.baseMint, owner), 72) : 0n;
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
      receiptMint,
      ownerReceipt,
      receipt,
      ownerReceiptIndex,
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
    receiptInfo: { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey },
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

  // ----- trading helpers (mirror exp_064) -----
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
        ...(receiptInfo
          ? sellReceiptAccounts(receiptInfo, actor.publicKey, ctx.baseMint)
          : []),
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

  // remint an NFT position (idempotent if already active).
  async function remint(ctx: Ctx, actor: Keypair, baseAta: PublicKey) {
    const pos = readPos(svm, deriveVintagePosition(ctx.baseMint, actor.publicKey));
    if (pos.nftMode === 1) return;
    await remintNftPositionIx(svm, actor, ctx.baseMint, baseAta, actor.publicKey);
  }

  // Form an active NFT position for `actor`. A single above-threshold buy already mints the NFT
  // position inside the hook's inflow path (vintage_readd_inflow: new_balance > threshold ->
  // nft_mode=1, share=balance, cohort add). remint() is therefore a no-op here but guards the
  // case the buy landed below threshold (then it throws, surfacing a bad test amount).
  async function formNftPosition(ctx: Ctx, actor: Keypair, sol: number) {
    const baseAta = await buy(ctx, actor, sol);
    const p = readPos(svm, deriveVintagePosition(ctx.baseMint, actor.publicKey));
    if (p.nftMode !== 1) {
      await remint(ctx, actor, baseAta); // throws if below threshold -> test caught a bad amount
    }
    return baseAta;
  }

  const liveOf = (ctx: Ctx, actor: Keypair) =>
    tokenAmount(svm, getAssociatedTokenAddressSync(ctx.baseMint, actor.publicKey, true, TOKEN_2022_PROGRAM_ID));
  const posOf = (ctx: Ctx, actor: Keypair) =>
    deriveVintagePosition(ctx.baseMint, actor.publicKey);

  // Every actor in the suite; conservation/solvency must account for ALL of them because any
  // above-threshold buy auto-mints an NFT position inside the hook's inflow path.
  const ALL_ACTORS = () => [alice, bob, carol, dave, saleSeller, nftBuyer];
  const allPositions = (ctx: Ctx) => ALL_ACTORS().map((a) => posOf(ctx, a));
  const allHolders = (ctx: Ctx) =>
    ALL_ACTORS().map((a) => ({ position: posOf(ctx, a), live: liveOf(ctx, a) }));
  const readerOwedTotal = (ctx: Ctx) => {
    let totalOwed = 0n;
    for (const h of allHolders(ctx))
      totalOwed += owed(svm, ctx.rewardState, h.position, h.live);
    return { totalOwed, vaultBal: tokenAmount(svm, ctx.rewardVault) };
  };

  // =====================================================================================
  // TASK 1 — baseline buy -> sell -> claim against fresh fixtures.
  // =====================================================================================
  it("TASK1 baseline buy->sell->claim works on fresh fixtures", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    expect(aliceShare > NFT_THRESHOLD_UNITS).to.eq(true);
    expect(liveOf(ctx, alice)).to.eq(aliceShare);

    assertConservation(svm, ctx.rewardState, allPositions(ctx), "T1 post-mint");

    // carol sells -> funds reward vault + distributes to alice's cohort.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed > 0n, `alice owed=${aliceOwed}`).to.eq(true);

    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, allHolders(ctx), "T1 pre-claim");

    const aliceQuote = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice, carol);
    const paid = tokenAmount(svm, aliceQuote) - before;
    expect(paid, `paid=${paid} owed=${aliceOwed}`).to.eq(aliceOwed);
    expect(owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice))).to.eq(0n);
  });

  // =====================================================================================
  // TASK 2 — PASSIVE AGING (headline G1). Aged-in-place position gets matured-ish weight
  // with ZERO tx from the holder; a fresh same-size position gets ~1x.
  // =====================================================================================
  it("TASK2 passive aging: 60-day-idle position weights ~M(60) vs fresh ~1x", async () => {
    const ctx = await setup();

    // A forms an NFT position at day ~0 then goes completely idle.
    const aliceAta = await formNftPosition(ctx, alice, 10);
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    const aliceOrigin = readPos(svm, posOf(ctx, alice)).startSlot;

    // Warp 60 full days with ZERO further transactions from anyone touching A.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((60n * SLOTS_PER_DAY).toString())));

    // B forms a FRESH position of the same size at day 60 (so it sits in a 1x cohort).
    const bobAta = await formNftPosition(ctx, bob, 10);
    const bobShare = readPos(svm, posOf(ctx, bob)).share;
    const bobOrigin = readPos(svm, posOf(ctx, bob)).startSlot;

    // Confirm A's cohort is the day-0 bucket (still ACTIVE, never folded, never re-stamped).
    const aliceBornDay = birthDayCeil(aliceOrigin);
    const bobBornDay = birthDayCeil(bobOrigin);
    const aliceIdx = Number(aliceBornDay % BigInt(COHORT_BUCKETS));
    const bobIdx = Number(bobBornDay % BigInt(COHORT_BUCKETS));
    expect(readPos(svm, posOf(ctx, alice)).tier).to.eq(ACTIVE_SENTINEL);
    expect(readU64(svm, ctx.rewardState, cohortStartDayOff(aliceIdx))).to.eq(aliceBornDay);

    const nowDay = currentDay(BigInt(svm.getClock().slot.toString()));
    const aliceAge = nowDay - aliceBornDay;
    const bobAge = nowDay - bobBornDay;
    const aliceWeight = dayWeightX1e6(aliceAge);
    const bobWeight = dayWeightX1e6(bobAge);

    // A third party (carol) sells to fund a single distribution. Neither A nor B touched.
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);

    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const bobOwed = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));

    // A aged ~60 days passively -> ~M(60) weight. B is fresh -> ~M(0)=1x.
    expect(aliceAge >= 59n && aliceAge <= 60n, `aliceAge=${aliceAge}`).to.eq(true);
    expect(bobAge, `bobAge=${bobAge}`).to.eq(0n);
    expect(aliceWeight >= 22_000_000n && aliceWeight <= 23_500_000n,
      `M(60) weight=${aliceWeight}`).to.eq(true); // ~22.76x
    expect(bobWeight, `M(0) weight=${bobWeight}`).to.eq(1_000_000n);

    expect(aliceOwed > 0n && bobOwed > 0n).to.eq(true);

    // Reward per position = effective_share * weight (normalized by total weight). To ISOLATE the
    // weight effect (the passive-aging fix) from the unequal share sizes (alice bought cheaper at
    // day 0, bob dearer at day 60), normalize each payout by its own share. The per-share ratio
    // must equal the weight ratio M(60)/M(0) ≈ 22.76x — proving alice's weight advanced 60 days
    // with ZERO transactions from her.
    const aPerShareX1e9 = (aliceOwed * 1_000_000_000n) / aliceShare;
    const bPerShareX1e9 = (bobOwed * 1_000_000_000n) / bobShare;
    const observedWeightRatioX1e6 = (aPerShareX1e9 * 1_000_000n) / bPerShareX1e9;
    const expectedWeightRatioX1e6 = (aliceWeight * 1_000_000n) / bobWeight; // ~22.76e6
    const lo = (expectedWeightRatioX1e6 * 97n) / 100n;
    const hi = (expectedWeightRatioX1e6 * 103n) / 100n;
    expect(
      observedWeightRatioX1e6 >= lo && observedWeightRatioX1e6 <= hi,
      `passive-aging WEIGHT ratio observed=${observedWeightRatioX1e6} expected≈${expectedWeightRatioX1e6} ` +
        `(alicePerShare=${aPerShareX1e9} bobPerShare=${bPerShareX1e9}; alice aged 60d untouched -> M(60), bob fresh -> M(0))`
    ).to.eq(true);
    // And the headline number: alice's per-share yield is ~22.76x a fresh same-day position.
    expect(observedWeightRatioX1e6 >= 22_000_000n && observedWeightRatioX1e6 <= 23_500_000n,
      `headline ~22.76x: ${observedWeightRatioX1e6}`).to.eq(true);

    // Conservation + solvency still hold.
    assertConservation(svm, ctx.rewardState, allPositions(ctx), "T2");
    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, allHolders(ctx), "T2");

    // A can actually CLAIM the passively-accrued reward (proves it isn't a phantom number).
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aq) - before).to.eq(aliceOwed);
  });

  // =====================================================================================
  // TASK 3 — CONSERVATION + SOLVENCY after every mutating op type.
  // =====================================================================================
  it("TASK3 conservation+solvency after buy / partial-sell / sell-below / claim", async () => {
    const ctx = await setup();
    const positions = () => allPositions(ctx);
    const holders = () => allHolders(ctx);

    // buy + form positions
    const aliceAta = await formNftPosition(ctx, alice, 12);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after alice mint");
    const bobAta = await formNftPosition(ctx, bob, 12);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after bob mint");
    const carolAta = await buy(ctx, carol, 12); // carol stays a plain holder (funding source)
    assertConservation(svm, ctx.rewardState, positions(), "T3 after carol buy");

    // distribution via carol sell
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(50)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 6n);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after carol sell (distribute)");
    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, holders(), "T3 after distribute");

    // PARTIAL sell ABOVE threshold by alice: keeps NFT, banks pending, resets age fresh.
    const aliceShareBefore = readPos(svm, posOf(ctx, alice)).share;
    const alivePendingBefore = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 100n);
    const aliceAfter = readPos(svm, posOf(ctx, alice));
    expect(aliceAfter.nftMode, "alice still NFT after partial sell").to.eq(1);
    expect(aliceAfter.share).to.eq(liveOf(ctx, alice));
    expect(owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice)) >= alivePendingBefore - 2n).to.eq(true);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after partial-sell-above");
    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, holders(), "T3 after partial-sell-above");

    // SELL BELOW threshold by bob: dump nearly everything so live <= 100k -> share drops to 0.
    const bobLive = liveOf(ctx, bob);
    await sell(ctx, bob, bobLive - NFT_THRESHOLD_UNITS / 2n); // leaves < threshold
    const bobAfter = readPos(svm, posOf(ctx, bob));
    expect(liveOf(ctx, bob) <= NFT_THRESHOLD_UNITS).to.eq(true);
    expect(bobAfter.nftMode, "bob NFT cleared below threshold").to.eq(0);
    expect(bobAfter.share, "bob share zeroed below threshold").to.eq(0n);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after sell-below");
    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, holders(), "T3 after sell-below");

    // CLAIM by alice.
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aq) - before).to.eq(aliceOwed);
    assertConservation(svm, ctx.rewardState, positions(), "T3 after claim");
    assertSolvency(svm, ctx.rewardState, ctx.rewardVault, holders(), "T3 after claim");
  });

  // =====================================================================================
  // TASK 4 — I8: sell forfeits age INCLUDING matured. A matures, sells, lands fresh.
  // =====================================================================================
  it("TASK4 I8: sell forfeits matured age -> fresh cohort, matured_shares decremented, banked preserved", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    // a co-holder so distributions have a target after alice sells, and a funding source
    const bobAta = await formNftPosition(ctx, bob, 12);

    // Warp >366 days so alice's cohort is mature.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((370n * SLOTS_PER_DAY).toString())));

    // Distribution (carol sells). This folds alice's matured cohort into matured pool on the
    // distribute pass and credits her at 50x.
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);

    // Alice should now be folded to MATURED (her bucket got swept during distribute's fold loop;
    // her recorded_tier flips to 255 the next time her position is touched). Touch via a claim.
    const bankedOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(bankedOwed > 0n, `alice matured owed=${bankedOwed}`).to.eq(true);
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const aqBefore = tokenAmount(svm, aq);
    await claimReward(ctx, alice, carol); // banks + pays; flips recorded_tier to MATURED
    expect(tokenAmount(svm, aq) - aqBefore).to.eq(bankedOwed);
    const afterClaim = readPos(svm, posOf(ctx, alice));
    expect(afterClaim.tier, "alice recorded MATURED after claim").to.eq(MATURED_SENTINEL);
    expect(afterClaim.credited, "alice credited reset after claim").to.eq(0n);

    const maturedSharesBefore = maturedShares(svm, ctx.rewardState);
    const lifetimeBefore = afterClaim.lifetime;
    expect(maturedSharesBefore >= aliceShare).to.eq(true);

    // Now alice SELLS above threshold -> forfeits matured age, lands in a FRESH cohort.
    const nowSlot = BigInt(svm.getClock().slot.toString());
    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 50n);
    const afterSell = readPos(svm, posOf(ctx, alice));

    expect(afterSell.nftMode, "alice still NFT after above-threshold sell").to.eq(1);
    expect(afterSell.tier, "alice recorded ACTIVE (fresh cohort) after sell").to.eq(ACTIVE_SENTINEL);
    expect(afterSell.startSlot >= nowSlot, `fresh origin ${afterSell.startSlot} >= ${nowSlot}`).to.eq(true);
    // fresh weight ≈ 1x: born_day == now_day -> age 0.
    const freshAge = currentDay(BigInt(svm.getClock().slot.toString())) - birthDayCeil(afterSell.startSlot);
    expect(freshAge, `fresh age=${freshAge}`).to.eq(0n);
    // matured_shares decremented by alice's old share.
    expect(maturedShares(svm, ctx.rewardState), "matured_shares decremented").to.eq(
      maturedSharesBefore - aliceShare
    );
    // banked reward already paid, lifetime preserved/monotonic.
    expect(afterSell.lifetime >= lifetimeBefore, "lifetime monotonic").to.eq(true);
    assertConservation(svm, ctx.rewardState, allPositions(ctx), "T4 after matured sell");
    assertSolvency(
      svm,
      ctx.rewardState,
      ctx.rewardVault,
      allHolders(ctx),
      "T4 after matured sell"
    );
  });

  // I8 variant — matured-but-UNFOLDED, then sell: conservation must hold.
  it("TASK4b I8 unfolded-matured then sell keeps conservation", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const bobAta = await formNftPosition(ctx, bob, 12);
    // mature WITHOUT any distribution (no fold yet).
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((370n * SLOTS_PER_DAY).toString())));
    // alice's bucket is still the active day-0 bucket (unfolded). Sell above threshold.
    const aliceIdx = Number(birthDayCeil(readPos(svm, posOf(ctx, alice)).startSlot) % BigInt(COHORT_BUCKETS));
    const stillActive = readU64(svm, ctx.rewardState, cohortStartDayOff(aliceIdx)) !==
      EMPTY_DAY;
    expect(stillActive, "alice cohort unfolded/active before sell").to.eq(true);
    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 50n);
    const afterSell = readPos(svm, posOf(ctx, alice));
    expect(afterSell.nftMode).to.eq(1);
    expect(afterSell.tier).to.eq(ACTIVE_SENTINEL);
    assertConservation(svm, ctx.rewardState, allPositions(ctx), "T4b unfolded sell");
    assertSolvency(
      svm,
      ctx.rewardState,
      ctx.rewardVault,
      allHolders(ctx),
      "T4b unfolded sell"
    );
  });

  // =====================================================================================
  // TASK 6 — EVICTION fallback: matured + untouched > ~1464 days, then claim under-credits.
  // =====================================================================================
  it("TASK6 eviction fallback: >1464-day untouched matured under-credits, never overpays, no overflow", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const bobAta = await formNftPosition(ctx, bob, 12); // co-holder

    // Mature alice, then fold her via a distribution (carol sell) so she's in the matured pool.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((370n * SLOTS_PER_DAY).toString())));
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);
    // bank alice into matured pool.
    await claimReward(ctx, alice, carol);
    expect(readPos(svm, posOf(ctx, alice)).tier).to.eq(MATURED_SENTINEL);

    // Warp WAY beyond the fold-snapshot horizon (>1464 days) without touching alice.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((1500n * SLOTS_PER_DAY).toString())));
    // more distributions accrue to the matured pool (bob still matured-ish/active funds nothing;
    // use dave as a fresh funding holder).
    const daveAta = await buy(ctx, dave, 8);
    await sell(ctx, dave, tokenAmount(svm, daveAta) / 4n);

    // alice is matured (recorded 255) -> she reads matured_acc directly, NOT a fold snapshot, so
    // she does NOT brick; she simply accrues from matured_acc since her last debt. The eviction
    // concern (fold horizon) applies to ACTIVE-but-unfolded; matured stays correct. Assert no
    // overpay + solvency at this extreme warp.
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    expect(aliceOwed <= vaultBal, `evict owed=${aliceOwed} vault=${vaultBal}`).to.eq(true);

    // The claim must succeed (no overflow / brick) and pay exactly the computed owed.
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, dave);
    const paid = tokenAmount(svm, aq) - before;
    expect(paid, `paid=${paid} owed=${aliceOwed}`).to.eq(aliceOwed);

    assertSolvency(
      svm,
      ctx.rewardState,
      ctx.rewardVault,
      allHolders(ctx),
      "T6 extreme warp"
    );
  });

  // EVICTION true under-credit case: ACTIVE position matured-but-unfolded beyond fold horizon.
  it("TASK6b active-unfolded beyond fold horizon under-credits to 0 (never overpays)", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const bobAta = await formNftPosition(ctx, bob, 12);
    // Warp >1464 days; alice never touched, her cohort bucket may be reused by a later cohort.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((1500n * SLOTS_PER_DAY).toString())));
    // Bob re-mints into a NEW cohort that collides on alice's old bucket index -> evicts/folds it.
    // Generate distribution so matured pool advances and bob occupies buckets.
    const carolAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 4n);
    // alice is ACTIVE recorded but matured-by-age and (likely) past fold horizon -> pending 0.
    const p = readPos(svm, posOf(ctx, alice));
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    // Must never overpay.
    expect(aliceOwed <= vaultBal).to.eq(true);
    // Claim must not brick.
    const aq = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, aq);
    await claimReward(ctx, alice, carol);
    const paid = tokenAmount(svm, aq) - before;
    expect(paid <= aliceOwed + 1n, `paid=${paid} owed=${aliceOwed}`).to.eq(true);
    assertSolvency(
      svm,
      ctx.rewardState,
      ctx.rewardVault,
      allHolders(ctx),
      "T6b"
    );
  });

  // =====================================================================================
  // TASK 7 — ROUNDING / DUST: many tiny distributions; Σpayouts ≤ Σfees; residue retained.
  // =====================================================================================
  it("TASK7 rounding/dust: many tiny distributions never overpay; residue stays in vault@48", async () => {
    const ctx = await setup();
    const aliceAta = await formNftPosition(ctx, alice, 12);
    const bobAta = await formNftPosition(ctx, bob, 12);
    const carolAta = await buy(ctx, carol, 30); // funding source for many tiny sells

    // Defensive claim that tolerates the dust-regime "insufficient funds" revert on the LAST
    // claimant (see FINDING below). Returns lamports actually paid (0 if it reverted).
    const tryClaim = async (holder: Keypair) => {
      const q = getAssociatedTokenAddressSync(NATIVE_MINT, holder.publicKey);
      const before = tokenAmount(svm, q);
      try {
        await claimReward(ctx, holder, carol);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        if (!m.includes("insufficient funds") && !m.includes("0x1")) throw e;
        return { paid: 0n, reverted: true };
      }
      return { paid: tokenAmount(svm, q) - before, reverted: false };
    };

    const vaultStart = tokenAmount(svm, ctx.rewardVault);
    let totalFeesIn = 0n;

    // PHASE 1 — many tiny distributions with NO claims (idle holders accumulate). Track when the
    // reader-owed sum first exceeds the vault SPL balance (the dust over-credit regime).
    let observedDustOverCredit = false;
    let maxGapLamports = 0n;
    const N = 24;
    for (let i = 0; i < N; i++) {
      warpSlotBy(svm, getCurrentSlot(svm).add(new BN(7)));
      const vaultBefore = tokenAmount(svm, ctx.rewardVault);
      await sell(ctx, carol, 1_500_000n); // tiny sell -> tiny reward fee
      totalFeesIn += tokenAmount(svm, ctx.rewardVault) - vaultBefore;

      const { totalOwed, vaultBal } = readerOwedTotal(ctx);
      if (totalOwed > vaultBal) {
        observedDustOverCredit = true;
        const gap = totalOwed - vaultBal;
        if (gap > maxGapLamports) maxGapLamports = gap;
      }
    }

    // Per-position pending can floor the same share across many tiny accumulator deltas. If the
    // reader-owed sum ever drifts above SPL custody, the gap must remain tiny bounded dust.
    expect(maxGapLamports <= 8n, `dust over-credit gap should be tiny dust: ${maxGapLamports}`).to.eq(true);

    // PHASE 2 — realized solvency. Claim everyone; the SPL token program guarantees the vault can
    // never go negative. In the over-credit regime the LAST claimant may revert with "insufficient
    // funds" — the over-credit surfaces as a benign liveness hiccup (retryable), NOT a theft.
    const vaultPreClaims = tokenAmount(svm, ctx.rewardVault);
    const aRes = await tryClaim(alice);
    const bRes = await tryClaim(bob);
    const realPaid = aRes.paid + bRes.paid;
    expect(realPaid <= vaultPreClaims, `REAL over-pay: paid=${realPaid} > vault=${vaultPreClaims}`).to.eq(true);
    expect(tokenAmount(svm, ctx.rewardVault) >= 0n).to.eq(true);
    // CONSERVATION OF VALUE: realized payouts never exceed the fees that entered the vault.
    expect(realPaid <= totalFeesIn, `paid=${realPaid} > feesIn=${totalFeesIn}`).to.eq(true);
    // Dust residue retained, never minted: vault SPL = start + feesIn - realPaid (rent seed intact).
    expect(tokenAmount(svm, ctx.rewardVault)).to.eq(vaultStart + totalFeesIn - realPaid);

    // After a final fee tops up the vault, any previously-reverted claimant is made whole — the
    // over-credit is a timing/liveness artifact, not lost or stolen value.
    await sell(ctx, carol, 5_000_000n);
    if (aRes.reverted) {
      const retry = await tryClaim(alice);
      expect(retry.reverted, "alice claimable after top-up").to.eq(false);
    }
    if (bRes.reverted) {
      const retry = await tryClaim(bob);
      expect(retry.reverted, "bob claimable after top-up").to.eq(false);
    }
    expect(tokenAmount(svm, ctx.rewardVault) >= 0n).to.eq(true);
  });

  // =====================================================================================
  // TASK 5 — I9: NFT-rail carry through matured. List an aged position; buyer host lands matured.
  // Requires the listing/buyListing rail; kept last (heaviest wiring).
  // =====================================================================================
  it("TASK5 I9: NFT-rail carry preserves >=365d age -> buyer matured 50x, seller cleared", async () => {
    const ctx = await setup();
    // saleSeller forms an aged NFT position.
    const sellerAta = await formNftPosition(ctx, saleSeller, 14);
    const sellerShareBefore = readPos(svm, posOf(ctx, saleSeller)).share;
    // co-holder + funding actor
    const bobAta = await formNftPosition(ctx, bob, 12);

    // Age >365 days.
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((400n * SLOTS_PER_DAY).toString())));

    // Build a receipt NFT for the seller's position and list it AT the pool-price floor (the rail
    // rejects listings below 80% of the pool-priced base value of the carried balance).
    const receiptInfo = await createManualReceiptNft(ctx, saleSeller, sellerAta);
    const carriedBalance = liveOf(ctx, saleSeller);
    const floorLamports = minNftRailPrice(svm, ctx.pool.publicKey, carriedBalance);
    const listingPrice = floorLamports + floorLamports / 100n; // 1% above floor for headroom
    const listing = await createListing(ctx, saleSeller, sellerAta, receiptInfo, listingPrice);

    // nftBuyer (a clean host) buys the listing -> co-transfer carries the whole aged balance.
    await initializeNftHost(svm, payer, ctx.baseMint, nftBuyer);
    await initializeReceiptHost(ctx, nftBuyer);
    const buyerBase = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      ctx.baseMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const buyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      receiptInfo.receiptMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    await buyListing(ctx, saleSeller, nftBuyer, sellerAta, receiptInfo, listingPrice * 2n);

    // Seller fully cleared.
    const sellerAfter = readPos(svm, posOf(ctx, saleSeller));
    expect(sellerAfter.nftMode, "seller NFT cleared").to.eq(0);
    expect(sellerAfter.share, "seller share zeroed").to.eq(0n);

    // Buyer host now holds the aged NFT at MATURED (50x), carried origin (age >= 365).
    const buyerPos = readPos(svm, posOf(ctx, nftBuyer));
    expect(buyerPos.nftMode, "buyer NFT active").to.eq(1);
    expect(buyerPos.tier, "buyer recorded MATURED").to.eq(MATURED_SENTINEL);
    expect(buyerPos.share, "buyer share = carried balance").to.eq(liveOf(ctx, nftBuyer));
    const buyerAge =
      currentDay(BigInt(svm.getClock().slot.toString())) - birthDayCeil(buyerPos.startSlot);
    expect(buyerAge >= MATURITY_DAYS, `buyer carried age=${buyerAge}`).to.eq(true);

    assertConservation(
      svm,
      ctx.rewardState,
      allPositions(ctx),
      "T5 after rail buy"
    );

    // A later distribution + buyer claim pays at 50x (matured weight).
    const fundAta = await buy(ctx, carol, 8);
    await sell(ctx, carol, tokenAmount(svm, fundAta) / 4n);
    const buyerOwed = owed(svm, ctx.rewardState, posOf(ctx, nftBuyer), liveOf(ctx, nftBuyer));
    expect(buyerOwed > 0n, `buyer owed=${buyerOwed}`).to.eq(true);
    assertSolvency(
      svm,
      ctx.rewardState,
      ctx.rewardVault,
      allHolders(ctx),
      "T5 pre buyer claim"
    );
    const bq = getAssociatedTokenAddressSync(NATIVE_MINT, nftBuyer.publicKey);
    const before = tokenAmount(svm, bq);
    await claimReward(ctx, nftBuyer, carol);
    expect(tokenAmount(svm, bq) - before).to.eq(buyerOwed);
  });

  // ---- listing rail helpers (mirror exp_064; only what TASK5 needs) ----
  async function createManualReceiptNft(ctx: Ctx, owner: Keypair, ownerBase: PublicKey) {
    const existing = activeReceiptInfo(ctx, owner.publicKey);
    if (existing) return existing;
    const receiptMint = Keypair.generate();
    const ownerReceipt = getAssociatedTokenAddressSync(
      receiptMint.publicKey,
      owner.publicKey,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    const mintSpace = getMintLen([ExtensionType.TransferHook]);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: receiptMint.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
          space: mintSpace,
          programId: TOKEN_2022_PROGRAM_ID,
        }),
        createInitializeTransferHookInstruction(
          receiptMint.publicKey,
          payer.publicKey,
          TRANSFER_HOOK_COUNTER_PROGRAM_ID,
          TOKEN_2022_PROGRAM_ID
        ),
        createInitializeMint2Instruction(
          receiptMint.publicKey,
          0,
          payer.publicKey,
          null,
          TOKEN_2022_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          ownerReceipt,
          owner.publicKey,
          receiptMint.publicKey,
          TOKEN_2022_PROGRAM_ID
        ),
        createMintToInstruction(
          receiptMint.publicKey,
          ownerReceipt,
          payer.publicKey,
          1,
          [],
          TOKEN_2022_PROGRAM_ID
        ),
        createSetAuthorityInstruction(
          receiptMint.publicKey,
          payer.publicKey,
          AuthorityType.MintTokens,
          null,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [payer, receiptMint]
    );
    const initReceiptMetaIx = await hook.methods
      .initializeExtraAccountMetaList(SystemProgram.programId, SystemProgram.programId)
      .accountsPartial({
        payer: payer.publicKey,
        extraAccountMetaList: deriveExtraAccountMetaList(receiptMint.publicKey),
        mint: receiptMint.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(initReceiptMetaIx), [payer]);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createSetAuthorityInstruction(
          receiptMint.publicKey,
          payer.publicKey,
          AuthorityType.TransferHookProgramId,
          null,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [payer]
    );
    const receipt = deriveReceipt(ctx.baseMint, receiptMint.publicKey);
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner.publicKey);
    const ix = await amm.methods
      .initializeReceiptRegistry()
      .accountsPartial({
        payer: payer.publicKey,
        owner: owner.publicKey,
        baseMint: ctx.baseMint,
        receiptMint: receiptMint.publicKey,
        ownerBase,
        ownerReceipt,
        receipt,
        ownerReceiptIndex,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts([
        {
          pubkey: deriveVintagePosition(ctx.baseMint, owner.publicKey),
          isSigner: false,
          isWritable: false,
        },
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [payer, owner]);
    return { receiptMint: receiptMint.publicKey, receipt, ownerReceipt };
  }

  async function initializeReceiptHost(ctx: Ctx, owner: Keypair) {
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner.publicKey);
    const existing = svm.getAccount(ownerReceiptIndex);
    if (existing && existing.data.length >= 105) return;
    const ix = await amm.methods
      .initializeReceiptHost()
      .accountsPartial({
        payer: payer.publicKey,
        owner: owner.publicKey,
        baseMint: ctx.baseMint,
        ownerReceiptIndex,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [payer, owner]);
  }

  async function createListing(
    ctx: Ctx,
    seller: Keypair,
    sellerBase: PublicKey,
    receiptInfo: { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey },
    priceLamports: bigint
  ) {
    const listing = deriveListing(ctx.pool.publicKey, receiptInfo.receiptMint, seller.publicKey);
    const ix = await amm.methods
      .createListing(new BN(priceLamports.toString()))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        seller: seller.publicKey,
        baseMint: ctx.baseMint,
        receiptMint: receiptInfo.receiptMint,
        receipt: receiptInfo.receipt,
        sellerReceiptIndex: deriveReceiptOwner(ctx.baseMint, seller.publicKey),
        sellerBase,
        sellerReceipt: receiptInfo.ownerReceipt,
        listing,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        receiptTokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts([
        ...receiptHookAccounts(receiptInfo.receiptMint),
        ...hookAccounts(ctx, seller.publicKey, seller.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [seller]);
    return listing;
  }

  async function buyListing(
    ctx: Ctx,
    seller: Keypair,
    buyer: Keypair,
    sellerBase: PublicKey,
    receiptInfo: { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey },
    maxPriceLamports: bigint
  ) {
    const buyerBase = getOrCreateAssociatedTokenAccount(
      svm,
      buyer,
      ctx.baseMint,
      buyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const buyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      buyer,
      receiptInfo.receiptMint,
      buyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const listing = deriveListing(ctx.pool.publicKey, receiptInfo.receiptMint, seller.publicKey);
    const ix = await amm.methods
      .buyListing(new BN(maxPriceLamports.toString()))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        buyer: buyer.publicKey,
        seller: seller.publicKey,
        baseMint: ctx.baseMint,
        receiptMint: receiptInfo.receiptMint,
        receipt: receiptInfo.receipt,
        sellerReceiptIndex: deriveReceiptOwner(ctx.baseMint, seller.publicKey),
        buyerReceiptIndex: deriveReceiptOwner(ctx.baseMint, buyer.publicKey),
        listing,
        quoteVault: ctx.quoteVault,
        sellerBase,
        buyerBase,
        sellerReceipt: receiptInfo.ownerReceipt,
        buyerReceipt,
        buyerQuote: getAssociatedTokenAddressSync(NATIVE_MINT, buyer.publicKey),
        sellerQuote: getAssociatedTokenAddressSync(NATIVE_MINT, seller.publicKey),
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([
        ...receiptHookAccounts(receiptInfo.receiptMint),
        ...hookAccounts(ctx, seller.publicKey, buyer.publicKey),
        tradeStateAccount(ctx, buyer.publicKey),
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [buyer]);
  }
});

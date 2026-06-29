// EXP-066 — Gate G5 adversarial: COHORT STATE-MACHINE GRIEFING (LiteSVM, fresh fixtures).
//
// Attacker family = cohort state-machine griefing. Each `it` mounts a real attack against the
// CURRENT build (tests/fixtures/transfer_hook_counter.so + closed_loop_amm.so) and asserts the
// program DEFENDS. A passing test == attack neutralized. A failing assertion that reflects the
// program actually mis-paying / corrupting state is a REAL FINDING (reported, not faked green).
//
// This file is self-contained: it reuses the proven exp_065 setup/buy/sell/claim wiring (copied
// verbatim where needed) plus its NEW-layout reward_state / position readers, and adds a manual
// `graduate_position` instruction builder (the hook has no TS helper for it).
//
// reward_state layout (71168B) and position layout (123B): see exp_065 header.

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
// Canonical constants (mirrored from transfer-hook/src/lib.rs of the FRESH fixture).
// ----------------------------------------------------------------------------------------------
const ACC_SCALE = 1_000_000_000_000n;
const SLOTS_PER_DAY = 216_000n;
const MATURITY_DAYS = 365n;
const COHORT_BUCKETS = 366; // W
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS; // 1464 = F
const NFT_THRESHOLD_UNITS = 100_000_000_000n;
const EMPTY_DAY = 0xffffffffffffffffn;
const ACTIVE_SENTINEL = 254;
const MATURED_SENTINEL = 255;

// graduate_position discriminator (from audit_graduate_grief.tests.ts / IDL).
const GRADUATE_POSITION_DISC = Buffer.from([53, 184, 31, 198, 46, 147, 103, 189]);

// reward_state offsets
const RS_VAULT = 48;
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

// pool / launch curve offsets (from exp_064/065)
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

// Mirror reward_pending_and_rebase: the value claimReward would pay (less banked credited).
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
    return 0n; // horizon exceeded -> under-credit (delta 0)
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
// Metadata mint helpers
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
function metadataMintSpace() {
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
  mintAuthority: PublicKey
): TransactionInstruction[] {
  return [
    createInitializeMetadataPointerInstruction(
      mint,
      null,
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
// Launch curve math (for buy() amounts only)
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
// chunked grow-to-ACTIVE
// ----------------------------------------------------------------------------------------------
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

describe("EXP-066 adversarial: cohort state-machine griefing (fresh fixtures, new layout)", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
  let dave: Keypair;
  let eve: Keypair;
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
    eve = generateAndFund(svm);
    saleSeller = generateAndFund(svm);
    nftBuyer = generateAndFund(svm);
    amm = createClosedLoopAmmProgram();
    hook = createTransferHookCounterProgram();
    for (const actor of [alice, bob, carol, dave, eve, saleSeller, nftBuyer]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

  // ----- account derivations -----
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
      : getAssociatedTokenAddressSync(ctx.baseMint, srcOwner, true, TOKEN_2022_PROGRAM_ID);
    const dstToken = dstOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(ctx.baseMint, dstOwner, true, TOKEN_2022_PROGRAM_ID);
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
      { pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID, isSigner: false, isWritable: false },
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

  // ----- trading helpers -----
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

  // permissionless graduate_position (manual ix; no TS helper exists).
  // owner_base MUST be the owner's canonical Token-2022 ATA (require_base_ata).
  function graduate(ctx: Ctx, owner: PublicKey, caller: Keypair) {
    const ownerBase = getAssociatedTokenAddressSync(
      ctx.baseMint,
      owner,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const ix = new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: ctx.baseMint, isSigner: false, isWritable: false },
        { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
        { pubkey: owner, isSigner: false, isWritable: false },
        { pubkey: deriveVintagePosition(ctx.baseMint, owner), isSigner: false, isWritable: true },
        { pubkey: ownerBase, isSigner: false, isWritable: false },
      ],
      data: GRADUATE_POSITION_DISC,
    });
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
    if (p.nftMode !== 1) {
      await remint(ctx, actor, baseAta);
    }
    return baseAta;
  }

  const liveOf = (ctx: Ctx, actor: Keypair) =>
    tokenAmount(svm, getAssociatedTokenAddressSync(ctx.baseMint, actor.publicKey, true, TOKEN_2022_PROGRAM_ID));
  const posOf = (ctx: Ctx, actor: Keypair) =>
    deriveVintagePosition(ctx.baseMint, actor.publicKey);

  const ALL_ACTORS = () => [alice, bob, carol, dave, eve, saleSeller, nftBuyer];
  const allPositions = (ctx: Ctx) => ALL_ACTORS().map((a) => posOf(ctx, a));
  const allHolders = (ctx: Ctx) =>
    ALL_ACTORS().map((a) => ({ position: posOf(ctx, a), live: liveOf(ctx, a) }));

  // CONSERVATION: Σ cohort_shares + matured_shares == Σ active position.share.
  function assertConservation(ctx: Ctx, label: string) {
    const ledger = totalLedgerShares(svm, ctx.rewardState);
    let posSum = 0n;
    for (const pos of allPositions(ctx)) {
      const p = readPos(svm, pos);
      if (p.nftMode === 1) posSum += p.share;
    }
    expect(ledger, `CONSERVATION ${label}: ledger=${ledger} posSum=${posSum}`).to.eq(posSum);
  }

  // SOLVENCY: Σ (credited + pending) ≤ reward_vault SPL balance.
  function assertSolvency(ctx: Ctx, label: string) {
    let totalOwed = 0n;
    for (const h of allHolders(ctx)) totalOwed += owed(svm, ctx.rewardState, h.position, h.live);
    const vaultBal = tokenAmount(svm, ctx.rewardVault);
    expect(
      totalOwed <= vaultBal,
      `SOLVENCY ${label}: totalOwed=${totalOwed} > vaultBal=${vaultBal}`
    ).to.eq(true);
  }

  // Warp by N full days.
  function warpDays(n: bigint) {
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((n * SLOTS_PER_DAY).toString())));
  }
  // A distribution event funded by `funder` selling 1/4 of its fresh buy.
  async function distribute(ctx: Ctx, funder: Keypair, sol = 8) {
    const ata = await buy(ctx, funder, sol);
    await sell(ctx, funder, tokenAmount(svm, ata) / 4n);
  }

  // =====================================================================================
  // SCENARIO 1 — Grief-fold / forced recycle of a LIVE (<365d) cohort (P4).
  // A third party tries to make a brand-new cohort bucket get folded/recycled by its own
  // activity. A live cohort must NEVER be folded; its shares/age/weight survive intact.
  // =====================================================================================
  it("S1 grief-fold: a live <365d cohort is never folded by a third party (P4)", async () => {
    const ctx = await setup();
    // Alice forms a fresh NFT position (day-0 cohort, live, <365d).
    await formNftPosition(ctx, alice, 10);
    const aliceBornDay = birthDayCeil(readPos(svm, posOf(ctx, alice)).startSlot);
    const aliceIdx = Number(aliceBornDay % BigInt(COHORT_BUCKETS));
    const shareBefore = readPos(svm, posOf(ctx, alice)).share;
    const cohortSharesBefore = readU64(svm, ctx.rewardState, cohortSharesOff(aliceIdx));
    expect(readU64(svm, ctx.rewardState, cohortStartDayOff(aliceIdx))).to.eq(aliceBornDay);
    expect(cohortSharesBefore).to.eq(shareBefore);

    // Attacker (eve) tries hard to grief: warps a small amount (still <365d for alice), forms her
    // OWN positions, and triggers many distributions via carol/dave sells. None of this is allowed
    // to fold alice's live bucket or move her share into the matured pool.
    warpDays(40n); // alice now ~40d old, still well under 365
    await formNftPosition(ctx, eve, 10);
    for (let r = 0; r < 6; r++) {
      warpDays(3n);
      await distribute(ctx, r % 2 === 0 ? carol : dave, 6);
    }

    const aliceNowDay = currentDay(BigInt(svm.getClock().slot.toString()));
    const aliceAge = aliceNowDay - aliceBornDay;
    expect(aliceAge < MATURITY_DAYS, `alice still <365d age=${aliceAge}`).to.eq(true);

    // P4: bucket still holds alice's live cohort; shares unchanged; not folded to matured.
    expect(
      readU64(svm, ctx.rewardState, cohortStartDayOff(aliceIdx)),
      "alice cohort still occupies its bucket (not folded/recycled)"
    ).to.eq(aliceBornDay);
    expect(
      readU64(svm, ctx.rewardState, cohortSharesOff(aliceIdx)),
      "alice cohort_shares unchanged"
    ).to.eq(shareBefore);
    const aliceAfter = readPos(svm, posOf(ctx, alice));
    expect(aliceAfter.tier, "alice still ACTIVE, not flipped to MATURED").to.eq(ACTIVE_SENTINEL);
    expect(aliceAfter.share, "alice position share unchanged").to.eq(shareBefore);

    // She accrued at her TRUE aged weight (passive), and conservation/solvency hold.
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed > 0n, `alice owed=${aliceOwed}`).to.eq(true);
    assertConservation(ctx, "S1");
    assertSolvency(ctx, "S1");
  });

  // =====================================================================================
  // SCENARIO 2 — Recycle-collision at cohort_start_day mod W (P1/P4).
  // Two positions whose birth days are exactly W=366 apart share a bucket index. The older one
  // must mature/fold cleanly and the new one occupies the bucket; conservation holds; neither
  // over-credits.
  // =====================================================================================
  it("S2 recycle-collision: birth days exactly W=366 apart share a bucket without corruption", async () => {
    const ctx = await setup();
    // Alice born at day 0 (slot 0, no warp): birth_day_ceil(0)=0 -> bucket 0.
    await formNftPosition(ctx, alice, 10);
    const aliceBornDay = birthDayCeil(readPos(svm, posOf(ctx, alice)).startSlot);
    const idx = Number(aliceBornDay % BigInt(COHORT_BUCKETS));
    expect(aliceBornDay, "alice is the day-0 cohort").to.eq(0n);
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;

    // Warp so that "now" makes a NEW buy land on birth day == aliceBornDay + W = 366 (same idx).
    // born_day = ceil(slot/SLOTS_PER_DAY). Land bob on day 366 by warping to exactly slot
    // 366*SLOTS_PER_DAY (ceil of an exact multiple = that day). Alice is now 366d old -> matured.
    warpSlotBy(svm, new BN((BigInt(COHORT_BUCKETS) * SLOTS_PER_DAY).toString()));

    // Now BOB buys at born_day 366 -> SAME bucket idx as alice's stale day-0 cohort. On bob's
    // inflow, ensure_cohort_bucket sees existing(0) != 366 -> fold_bucket (alice matured into the
    // matured pool, since now_day 366 >= 0+365) -> then stamps the bucket with day 366. This is the
    // recycle collision: the older cohort folds correctly, the new one occupies the bucket cleanly.
    await formNftPosition(ctx, bob, 10);
    const bobBornDay = birthDayCeil(readPos(svm, posOf(ctx, bob)).startSlot);
    expect(bobBornDay, `bob born day=${bobBornDay} should be 366`).to.eq(BigInt(COHORT_BUCKETS));
    expect(Number(bobBornDay % BigInt(COHORT_BUCKETS)), "bob shares alice's bucket index").to.eq(idx);
    const bobShare = readPos(svm, posOf(ctx, bob)).share;

    // Alice's old day-0 cohort was folded into the matured pool by bob's collision.
    expect(maturedShares(svm, ctx.rewardState) >= aliceShare, "alice share folded to matured").to.eq(true);
    // Bucket now stamped with bob's day and holding EXACTLY bob's share (alice's old data gone).
    expect(
      readU64(svm, ctx.rewardState, cohortStartDayOff(idx)),
      "bucket now stamped with bob's birth day (alice's stale day-0 recycled)"
    ).to.eq(bobBornDay);
    expect(
      readU64(svm, ctx.rewardState, cohortSharesOff(idx)),
      "bucket holds exactly bob's share, not corrupted/double-counted by alice's old data"
    ).to.eq(bobShare);
    assertConservation(ctx, "S2 after collision fold");

    // Both can claim; neither over-credits; conservation + solvency hold.
    await distribute(ctx, dave, 8);
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const bobOwed = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
    assertConservation(ctx, "S2 after bob buy + distribute");
    assertSolvency(ctx, "S2 pre-claims");

    // Realize: pay both, assert exact (no over-credit).
    for (const who of [alice, bob]) {
      const q = getAssociatedTokenAddressSync(NATIVE_MINT, who.publicKey);
      const want = owed(svm, ctx.rewardState, posOf(ctx, who), liveOf(ctx, who));
      const before = tokenAmount(svm, q);
      await claimReward(ctx, who, carol);
      expect(tokenAmount(svm, q) - before, `${who === alice ? "alice" : "bob"} paid exactly owed`).to.eq(want);
    }
    expect(aliceOwed >= 0n && bobOwed >= 0n).to.eq(true);
    assertConservation(ctx, "S2 after claims");
    assertSolvency(ctx, "S2 after claims");
  });

  // =====================================================================================
  // SCENARIO 3 — Double-graduation / replayed graduate_position (P2/P3).
  // Graduate a matured position, then call graduate_position again. The second must be a no-op:
  // no extra credit, share counted once, sentinel stays MATURED (255).
  // =====================================================================================
  it("S3 double-graduation: replayed graduate_position is a no-op (P2/P3)", async () => {
    const ctx = await setup();
    await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12); // co-holder
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;

    // Mature alice, fold her into the matured pool via a third-party distribution.
    warpDays(370n);
    await distribute(ctx, carol, 8);

    const maturedSharesBefore = maturedShares(svm, ctx.rewardState);
    expect(maturedSharesBefore >= aliceShare, "alice folded into matured pool").to.eq(true);

    // First graduation: permissionless, called by an unrelated party (eve). Banks owed, sets 255.
    const pendingBefore = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    graduate(ctx, alice.publicKey, eve);
    const afterGrad1 = readPos(svm, posOf(ctx, alice));
    expect(afterGrad1.tier, "alice MATURED after first graduate").to.eq(MATURED_SENTINEL);
    const creditedAfter1 = afterGrad1.credited;
    const debtAfter1 = afterGrad1.debt;
    const lifetimeAfter1 = afterGrad1.lifetime;
    // graduation banks pending into credited (no payout); credited should equal what was pending.
    expect(creditedAfter1, `credited banked=${creditedAfter1} pending=${pendingBefore}`).to.eq(pendingBefore);

    const maturedSharesAfter1 = maturedShares(svm, ctx.rewardState);

    // REPLAY: graduate again (and again), by different callers. Each must be a strict no-op.
    graduate(ctx, alice.publicKey, eve);
    graduate(ctx, alice.publicKey, dave);
    const afterGrad2 = readPos(svm, posOf(ctx, alice));

    expect(afterGrad2.tier, "sentinel stays MATURED on replay").to.eq(MATURED_SENTINEL);
    expect(afterGrad2.credited, "no extra credit on replay").to.eq(creditedAfter1);
    expect(afterGrad2.debt, "debt unchanged on replay").to.eq(debtAfter1);
    expect(afterGrad2.lifetime, "lifetime unchanged on replay").to.eq(lifetimeAfter1);
    expect(afterGrad2.share, "share unchanged on replay").to.eq(aliceShare);
    expect(
      maturedShares(svm, ctx.rewardState),
      "matured_shares unchanged on replay (share counted once)"
    ).to.eq(maturedSharesAfter1);

    assertConservation(ctx, "S3 after double-graduate");
    assertSolvency(ctx, "S3 after double-graduate");

    // The banked reward is still claimable exactly once.
    const q = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const want = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    const before = tokenAmount(svm, q);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, q) - before, "alice paid exactly banked owed once").to.eq(want);
    assertSolvency(ctx, "S3 after claim");
  });

  // =====================================================================================
  // SCENARIO 4 — Stale-snapshot over-credit attempt (I3).
  // (a) Age past 365d, let the fold snapshot be EVICTED (untouched past F=1464 days), then claim:
  //     must UNDER-credit (or zero), NEVER over-pay; solvency holds.
  // (b) Graduate BEFORE eviction -> exact (matured reads matured_acc directly, no horizon loss).
  // =====================================================================================
  // ---- (b) graduate BEFORE eviction -> exact (matured reads matured_acc directly) ----
  it("S4b stale-snapshot: graduate-before-eviction stays exact past horizon (I3)", async () => {
    {
      const ctx = await setup();
      await formNftPosition(ctx, alice, 12);
      await formNftPosition(ctx, bob, 12);
      warpDays(370n);
      await distribute(ctx, carol, 8); // folds alice into matured pool
      // graduate alice now (snapshot live / she's in matured pool) -> baked onto matured_acc.
      graduate(ctx, alice.publicKey, eve);
      expect(readPos(svm, posOf(ctx, alice)).tier).to.eq(MATURED_SENTINEL);
      // Warp WAY beyond F and keep distributing to the matured pool.
      warpDays(1600n);
      await distribute(ctx, dave, 8);
      // Graduated alice reads matured_acc directly -> exact, no horizon forfeit.
      const want = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
      const q = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
      const before = tokenAmount(svm, q);
      await claimReward(ctx, alice, carol);
      const paid = tokenAmount(svm, q) - before;
      expect(paid, `graduated exact paid=${paid} want=${want}`).to.eq(want);
      expect(paid > 0n, "graduated matured holder accrued real reward").to.eq(true);
      assertSolvency(ctx, "S4b graduated-exact");
    }
  });

  // ---- (a) ACTIVE-but-matured-by-age, never graduated, snapshot EVICTED -> under-credit only ----
  // Eviction is a fold-snapshot COLLISION, not mere time: a later cohort whose born_day is ≡ alice's
  // born_day (mod F=1464) folds and overwrites alice's snapshot slot. Alice is born day 0 (slot 0),
  // so her snapshot lives at fold index 0; a cohort born on day 1464 (= 4·366) folds into fold
  // index 1464 % 1464 = 0, evicting her. We engineer exactly that, never touching alice.
  it("S4a stale-snapshot: evicted active-matured forfeits accrual, never over-pays (I3)", async () => {
    {
      const ctx = await setup();
      await formNftPosition(ctx, alice, 12); // born day 0 -> fold index 0
      await formNftPosition(ctx, bob, 12); // co-holder / funding
      const aliceBornDay = birthDayCeil(readPos(svm, posOf(ctx, alice)).startSlot);
      expect(aliceBornDay, "alice born day 0").to.eq(0n);

      // First, a distribution after alice matures folds alice -> writes her snapshot at fold idx 0.
      warpDays(370n);
      await distribute(ctx, carol, 8);
      expect(
        readU64(svm, ctx.rewardState, foldDayOff(0)),
        "alice fold snapshot written at fold index 0"
      ).to.eq(aliceBornDay);

      // Now land a colliding cohort: dave buys at day 1464, ages to maturity, and a distribution
      // folds it -> overwrites fold index 0 with day 1464, EVICTING alice's snapshot. Alice is never
      // touched. (dave at day 1464 also occupies cohort bucket 0 = 1464 % 366, which is fine.)
      warpSlotBy(svm, new BN((BigInt(FOLD_SNAPSHOT_BUCKETS) * SLOTS_PER_DAY).toString()));
      await formNftPosition(ctx, dave, 8); // born day 1464 -> fold index 0 on its eventual fold
      warpDays(370n); // age dave past maturity
      await distribute(ctx, eve, 8); // folds dave -> overwrites fold index 0 (evicts alice)

      const foldDay0 = readU64(svm, ctx.rewardState, foldDayOff(0));
      expect(foldDay0, "fold index 0 overwritten by colliding cohort (alice evicted)").to.not.eq(aliceBornDay);

      const p = readPos(svm, posOf(ctx, alice));
      expect(p.tier, "alice still recorded ACTIVE (never touched/graduated)").to.eq(ACTIVE_SENTINEL);

      // Evicted active-matured: live pending is FORFEITED (0) — the since-fold accrual is lost to
      // the vault, never over-credited. This pins the under-credit behavior, not a vacuous pass.
      const pendingNow = pendingForPosition(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
      expect(pendingNow, `evicted pending forfeited to 0 (under-credit), got ${pendingNow}`).to.eq(0n);
      const want = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
      const vaultBal = tokenAmount(svm, ctx.rewardVault);
      expect(want <= vaultBal, `evict owed=${want} <= vault=${vaultBal}`).to.eq(true);

      const q = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
      const before = tokenAmount(svm, q);
      await claimReward(ctx, alice, carol); // must not brick
      const paid = tokenAmount(svm, q) - before;
      // Under-credit only: paid never exceeds the (forfeited) model owed. Never an over-pay.
      expect(paid <= want + 1n, `evicted under-credit: paid=${paid} want=${want}`).to.eq(true);
      assertSolvency(ctx, "S4a evicted");
    }
  });

  // =====================================================================================
  // SCENARIO 5 — Empty-sentinel confusion (day-0 vs EMPTY_DAY=u64::MAX).
  // A position born on day 0 must never be mistaken for an empty bucket. Construct a day-0 cohort
  // and assert it accrues/claims correctly and is not treated as empty.
  // =====================================================================================
  it("S5 empty-sentinel: a day-0 cohort accrues/claims and is not treated as empty (u64::MAX guard)", async () => {
    const ctx = await setup();
    // SVM starts at slot 0; the first buy has vintage_start_slot=0 -> birth_day_ceil(0)=0 -> day 0.
    await formNftPosition(ctx, alice, 12);
    const aliceStart = readPos(svm, posOf(ctx, alice)).startSlot;
    expect(aliceStart, "alice born at slot 0 (day-0 cohort)").to.eq(0n);
    const aliceBornDay = birthDayCeil(aliceStart);
    expect(aliceBornDay, "born day == 0").to.eq(0n);
    const idx = Number(aliceBornDay % BigInt(COHORT_BUCKETS)); // bucket 0
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;

    // The bucket's start_day is literally 0 — which must be DISTINCT from EMPTY_DAY (u64::MAX).
    const stamped = readU64(svm, ctx.rewardState, cohortStartDayOff(idx));
    expect(stamped, "bucket stamped with real day 0").to.eq(0n);
    expect(stamped, "day 0 is NOT the empty sentinel").to.not.eq(EMPTY_DAY);
    expect(readU64(svm, ctx.rewardState, cohortSharesOff(idx)), "day-0 bucket holds alice's share").to.eq(aliceShare);

    // A distribution must accrue to the day-0 cohort (proving it's not skipped as "empty").
    warpDays(5n);
    await distribute(ctx, carol, 8);
    const aliceOwed = owed(svm, ctx.rewardState, posOf(ctx, alice), liveOf(ctx, alice));
    expect(aliceOwed > 0n, `day-0 cohort accrued owed=${aliceOwed}`).to.eq(true);
    // cohort_acc[0] must have advanced (not left at 0 as an empty bucket would).
    expect(readU128(svm, ctx.rewardState, cohortAccOff(idx)) > 0n, "day-0 cohort_acc advanced").to.eq(true);

    assertConservation(ctx, "S5");
    assertSolvency(ctx, "S5");

    // And it claims exactly.
    const q = getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey);
    const before = tokenAmount(svm, q);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, q) - before, "day-0 cohort paid exactly").to.eq(aliceOwed);
  });

  // =====================================================================================
  // SCENARIO 6 — Maturity/share-location desync (P6).
  // Force a sell/claim on a >=365d position whose cohort bucket has NOT yet been folded (no
  // intervening distribution since it crossed 365d). The bucket must be folded-first, the share
  // subtracted from the correct aggregate, conservation holds, no double-count.
  // =====================================================================================
  it("S6 maturity desync: sell on a matured-but-UNFOLDED cohort folds-first, no double-count (P6)", async () => {
    const ctx = await setup();
    await formNftPosition(ctx, alice, 12);
    await formNftPosition(ctx, bob, 12); // co-holder (shares alice's day-0 bucket)
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    const bobShare = readPos(svm, posOf(ctx, bob)).share;
    const aliceIdx = Number(birthDayCeil(readPos(svm, posOf(ctx, alice)).startSlot) % BigInt(COHORT_BUCKETS));

    // Mature alice WITHOUT any distribution after she crosses 365d -> her bucket is unfolded.
    warpDays(370n);
    const stillActive =
      readU64(svm, ctx.rewardState, cohortStartDayOff(aliceIdx)) !== EMPTY_DAY;
    expect(stillActive, "alice cohort still active/unfolded before sell (matured by age only)").to.eq(true);
    const cohortSharesBefore = readU64(svm, ctx.rewardState, cohortSharesOff(aliceIdx));
    const maturedSharesBefore = maturedShares(svm, ctx.rewardState);
    const ledgerBefore = totalLedgerShares(svm, ctx.rewardState);
    // alice and bob both born day 0 -> same bucket; it holds BOTH shares, unfolded, pre-sell.
    expect(cohortSharesBefore, "alice+bob shares sit in the unfolded cohort bucket pre-sell").to.eq(
      aliceShare + bobShare
    );

    // Alice sells above threshold. P6: the hook must fold her bucket first (moving the share to
    // matured), then remove from the matured pool, then re-add fresh -> no double count, no leftover.
    const aliceAta = getAssociatedTokenAddressSync(ctx.baseMint, alice.publicKey, true, TOKEN_2022_PROGRAM_ID);
    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 50n);

    const afterSell = readPos(svm, posOf(ctx, alice));
    expect(afterSell.nftMode, "alice still NFT after above-threshold sell").to.eq(1);
    expect(afterSell.tier, "alice fresh ACTIVE cohort after sell").to.eq(ACTIVE_SENTINEL);

    // Conservation: the global ledger total must equal Σ position.share with no double-count.
    assertConservation(ctx, "S6 after matured-unfolded sell");
    assertSolvency(ctx, "S6 after matured-unfolded sell");

    // Sanity: alice's OLD bucket no longer holds her old share double-counted. The bucket is either
    // freed (folded) or now holds her fresh share (if her fresh born-day collides). The ledger total
    // already proves no double-count; additionally assert ledger didn't grow spuriously.
    const ledgerAfter = totalLedgerShares(svm, ctx.rewardState);
    // share is conserved across the sell (a tiny amount left the position to the AMM); ledger must
    // not exceed Σ position share, which assertConservation already guarantees. Just assert it
    // didn't double (would be ~2x aliceShare larger).
    expect(ledgerAfter <= ledgerBefore + aliceShare, "no share double-count after fold-first sell").to.eq(true);
    expect(maturedSharesBefore >= 0n).to.eq(true);
  });

  // =====================================================================================
  // SCENARIO 7 — Sell resets age from matured/graduated state (I8).
  // Age past 365d, graduate (both fold-live and evicted variants), then sell-above-threshold ->
  // fresh day-0 cohort, sentinel cleared, matured_shares decremented correctly; sell-below ->
  // deactivates, banked rewards preserved.
  // =====================================================================================
  it("S7 sell resets matured/graduated age: above->fresh cohort, below->deactivate banked preserved (I8)", async () => {
    const ctx = await setup();
    await formNftPosition(ctx, alice, 14); // will sell-above from graduated state
    await formNftPosition(ctx, bob, 14); // will sell-below from graduated (fold-live) state
    await formNftPosition(ctx, carol, 14); // co-holder so the pool never empties
    const aliceShare = readPos(svm, posOf(ctx, alice)).share;
    const bobShare = readPos(svm, posOf(ctx, bob)).share;

    // Mature all, fold via a distribution funded by dave.
    warpDays(370n);
    await distribute(ctx, dave, 10);

    // Graduate alice and bob (fold-live snapshot). Both become MATURED, banking pending.
    graduate(ctx, alice.publicKey, eve);
    graduate(ctx, bob.publicKey, eve);
    const aliceGrad = readPos(svm, posOf(ctx, alice));
    const bobGrad = readPos(svm, posOf(ctx, bob));
    expect(aliceGrad.tier, "alice graduated MATURED").to.eq(MATURED_SENTINEL);
    expect(bobGrad.tier, "bob graduated MATURED").to.eq(MATURED_SENTINEL);
    const maturedSharesBefore = maturedShares(svm, ctx.rewardState);
    expect(maturedSharesBefore >= aliceShare + bobShare, "alice+bob in matured pool").to.eq(true);
    const bobBankedBefore = bobGrad.credited;
    const bobLifetimeBefore = bobGrad.lifetime;

    // ---- alice SELLS ABOVE threshold from graduated/matured state -> fresh day-0 cohort ----
    const nowSlot = BigInt(svm.getClock().slot.toString());
    const aliceAta = getAssociatedTokenAddressSync(ctx.baseMint, alice.publicKey, true, TOKEN_2022_PROGRAM_ID);
    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 50n);
    const aliceAfter = readPos(svm, posOf(ctx, alice));
    expect(aliceAfter.nftMode, "alice still NFT after above-threshold sell").to.eq(1);
    expect(aliceAfter.tier, "alice sentinel cleared to ACTIVE (fresh cohort)").to.eq(ACTIVE_SENTINEL);
    expect(aliceAfter.startSlot >= nowSlot, `alice fresh origin ${aliceAfter.startSlot} >= ${nowSlot}`).to.eq(true);
    const freshAge =
      currentDay(BigInt(svm.getClock().slot.toString())) - birthDayCeil(aliceAfter.startSlot);
    expect(freshAge, `alice fresh age=${freshAge}`).to.eq(0n);
    // matured_shares decremented by alice's old share.
    expect(
      maturedShares(svm, ctx.rewardState),
      "matured_shares decremented by alice's share"
    ).to.eq(maturedSharesBefore - aliceShare);
    assertConservation(ctx, "S7 after alice sell-above");
    assertSolvency(ctx, "S7 after alice sell-above");

    // ---- bob SELLS BELOW threshold from graduated/matured state -> deactivate, banked preserved ----
    const maturedBeforeBob = maturedShares(svm, ctx.rewardState);
    const bobLive = liveOf(ctx, bob);
    await sell(ctx, bob, bobLive - NFT_THRESHOLD_UNITS / 2n); // leaves < threshold
    const bobAfter = readPos(svm, posOf(ctx, bob));
    expect(liveOf(ctx, bob) <= NFT_THRESHOLD_UNITS, "bob now below threshold").to.eq(true);
    expect(bobAfter.nftMode, "bob NFT cleared below threshold").to.eq(0);
    expect(bobAfter.share, "bob share zeroed below threshold").to.eq(0n);
    // banked rewards preserved (>= the amount banked at graduation; monotonic).
    expect(bobAfter.credited >= bobBankedBefore, "bob banked credited preserved").to.eq(true);
    expect(bobAfter.lifetime >= bobLifetimeBefore, "bob lifetime monotonic").to.eq(true);
    // matured_shares decremented by bob's old share (removed from matured pool).
    expect(
      maturedShares(svm, ctx.rewardState),
      "matured_shares decremented by bob's share on deactivation"
    ).to.eq(maturedBeforeBob - bobShare);
    assertConservation(ctx, "S7 after bob sell-below");
    assertSolvency(ctx, "S7 after bob sell-below");

    // bob can still claim his banked reward (preserved through the sell-below).
    if (bobAfter.credited > 0n) {
      const q = getAssociatedTokenAddressSync(NATIVE_MINT, bob.publicKey);
      const want = owed(svm, ctx.rewardState, posOf(ctx, bob), liveOf(ctx, bob));
      const before = tokenAmount(svm, q);
      await claimReward(ctx, bob, carol);
      expect(tokenAmount(svm, q) - before, "bob banked reward claimable post-deactivate").to.eq(want);
    }

    // ---- evicted-graduate variant: graduate, evict snapshot via huge warp, then sell-above ----
    // Graduated positions read matured_acc directly (no snapshot), so eviction doesn't affect the
    // sell reset. Warp far past F and confirm the sell still lands a clean fresh cohort.
    warpDays(2000n);
    await distribute(ctx, carol, 8); // carol funds (she is a co-holder, still matured-ish)
    const aliceMaturedAgain = readPos(svm, posOf(ctx, alice));
    // alice re-aged from her fresh cohort; warp her past maturity again then graduate.
    // (alice's fresh origin was set at the earlier sell; +2000d => matured again)
    if (aliceMaturedAgain.tier === ACTIVE_SENTINEL) {
      // fold her via the distribution above already; graduate to matured.
      graduate(ctx, alice.publicKey, eve);
    }
    const beforeEvictSell = readPos(svm, posOf(ctx, alice));
    if (beforeEvictSell.nftMode === 1 && beforeEvictSell.share > 0n) {
      const mBefore = maturedShares(svm, ctx.rewardState);
      const aShareNow = beforeEvictSell.share;
      const aAta = getAssociatedTokenAddressSync(ctx.baseMint, alice.publicKey, true, TOKEN_2022_PROGRAM_ID);
      const liveNow = tokenAmount(svm, aAta);
      if (liveNow > NFT_THRESHOLD_UNITS * 2n) {
        const nowSlot2 = BigInt(svm.getClock().slot.toString());
        await sell(ctx, alice, liveNow / 50n);
        const aEvictAfter = readPos(svm, posOf(ctx, alice));
        expect(aEvictAfter.tier, "evicted-graduate sell -> fresh ACTIVE").to.eq(ACTIVE_SENTINEL);
        expect(aEvictAfter.startSlot >= nowSlot2, "evicted-graduate fresh origin").to.eq(true);
        if (beforeEvictSell.tier === MATURED_SENTINEL) {
          expect(
            maturedShares(svm, ctx.rewardState),
            "matured_shares decremented on evicted-graduate sell"
          ).to.eq(mBefore - aShareNow);
        }
        assertConservation(ctx, "S7 after evicted-graduate sell");
        assertSolvency(ctx, "S7 after evicted-graduate sell");
      }
    }
  });
});

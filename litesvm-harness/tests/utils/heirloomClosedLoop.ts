import { BN } from "@anchor-lang/core";
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccountInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  ExtensionType,
  getAssociatedTokenAddressSync,
  getMintLen,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  createInitializeInstruction as createInitializeTokenMetadataInstruction,
  createUpdateAuthorityInstruction as createUpdateTokenMetadataAuthorityInstruction,
  pack as packTokenMetadata,
} from "@solana/spl-token-metadata";
import type { TokenMetadata } from "@solana/spl-token-metadata";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import {
  CLOSED_LOOP_AMM_PROGRAM_ID,
  createClosedLoopAmmProgram,
  createTransferHookCounterProgram,
  generateAndFund,
  getOrCreateAssociatedTokenAccount,
  sendTransactionMaybeThrow,
  startSvm,
  TRANSFER_HOOK_COUNTER_PROGRAM_ID,
  wrapSOL,
} from "./closedLoopHarness";
import {
  deriveExtraAccountMetaList,
  deriveRewardState,
  deriveVintagePosition,
  initializeRewardState,
  remintNftPosition as remintNftPositionIx,
} from "./transferHookCounter";

export const ACC_SCALE = 1_000_000_000_000n;
export const SLOTS_PER_DAY = 216_000n;
export const MATURITY_DAYS = 365n;
export const COHORT_BUCKETS = 366;
export const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS;
export const EMPTY_DAY = 0xffffffffffffffffn;
export const NFT_THRESHOLD_UNITS = 100_000n * 1_000_000n;
export const ACTIVE_COHORT_SENTINEL = 254;
export const MATURED_SENTINEL = 255;
export const REWARD_STATE_LEN = 71168;
export const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);

const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";
const INITIAL_BASE_RESERVE = 100_000_000n * 1_000_000n;
const RS_PHASE = 9;
const RS_VAULT = 48;
const RS_MATURED_ACC = 64;
const RS_MATURED_SHARES = 80;
const RS_COHORT_ACC = 96;
const RS_COHORT_SHARES = RS_COHORT_ACC + 16 * COHORT_BUCKETS;
const RS_COHORT_START_DAY = RS_COHORT_SHARES + 8 * COHORT_BUCKETS;
const RS_FOLD_MATURED_ACC = RS_COHORT_START_DAY + 8 * COHORT_BUCKETS;
const RS_FOLD_COHORT_ACC = RS_FOLD_MATURED_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const RS_FOLD_DAY = RS_FOLD_COHORT_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const VP_START_SLOT = 72;
const VP_REWARD_DEBT = 81;
const VP_RECORDED_TIER = 97;
const VP_REWARD_CREDITED = 98;
const VP_SHARE_AMOUNT = 106;
const VP_NFT_MODE = 114;
const VP_LIFETIME_EARNED = 115;
const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);

export interface HeirloomWorld {
  svm: LiteSVM;
  payer: Keypair;
  amm: ReturnType<typeof createClosedLoopAmmProgram>;
  hook: ReturnType<typeof createTransferHookCounterProgram>;
}

export interface HeirloomPoolCtx {
  pool: Keypair;
  mintAuthority: Keypair;
  ammAuthority: PublicKey;
  baseMint: PublicKey;
  baseVault: PublicKey;
  quoteVault: PublicKey;
  metaList: PublicKey;
  rewardState: PublicKey;
  rewardVault: PublicKey;
  protocolFeeQuote: PublicKey;
}

export interface PositionSnapshot {
  exists: boolean;
  startSlot: bigint;
  debt: bigint;
  tier: number;
  credited: bigint;
  share: bigint;
  nftMode: number;
  lifetime: bigint;
}

export function createWorld(actorCount = 4, wrapSolLamports = 700 * LAMPORTS_PER_SOL) {
  const world: HeirloomWorld = {
    svm: startSvm({ heapSize: 256 * 1024 }),
    payer: Keypair.generate(),
    amm: createClosedLoopAmmProgram(),
    hook: createTransferHookCounterProgram(),
  };
  world.svm.airdrop(world.payer.publicKey, BigInt(10000 * LAMPORTS_PER_SOL));
  const actors = Array.from({ length: actorCount }, () => generateAndFund(world.svm));
  for (const actor of actors) wrapSOL(world.svm, actor, new BN(wrapSolLamports));
  return { world, actors };
}

export function readData(svm: LiteSVM, account: PublicKey): Buffer {
  const acc = svm.getAccount(account);
  if (!acc) throw new Error(`missing account ${account.toBase58()}`);
  return Buffer.from(acc.data);
}

export function readU64(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  return readData(svm, account).readBigUInt64LE(offset);
}

export function readU128(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  const buf = readData(svm, account);
  return buf.readBigUInt64LE(offset) + (buf.readBigUInt64LE(offset + 8) << 64n);
}

export function tokenAmount(svm: LiteSVM, account: PublicKey): bigint {
  const acc = svm.getAccount(account);
  return acc && acc.data.length >= 72 ? readU64(svm, account, 64) : 0n;
}

export function readRewardBookVault(svm: LiteSVM, rewardState: PublicKey): bigint {
  return readU64(svm, rewardState, RS_VAULT);
}

export function quoteAta(owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
}

export function baseAta(ctx: HeirloomPoolCtx, owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(ctx.baseMint, owner, true, TOKEN_2022_PROGRAM_ID);
}

export function posOf(ctx: HeirloomPoolCtx, owner: PublicKey): PublicKey {
  return deriveVintagePosition(ctx.baseMint, owner);
}

export function liveOf(world: HeirloomWorld, ctx: HeirloomPoolCtx, owner: PublicKey): bigint {
  return tokenAmount(world.svm, baseAta(ctx, owner));
}

export function readPos(svm: LiteSVM, position: PublicKey): PositionSnapshot {
  const acc = svm.getAccount(position);
  if (!acc || acc.data.length < 123) {
    return {
      exists: false,
      startSlot: 0n,
      debt: 0n,
      tier: ACTIVE_COHORT_SENTINEL,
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

function foldMaturedAccOff(i: number) {
  return RS_FOLD_MATURED_ACC + 16 * i;
}

function foldCohortAccOff(i: number) {
  return RS_FOLD_COHORT_ACC + 16 * i;
}

function foldDayOff(i: number) {
  return RS_FOLD_DAY + 8 * i;
}

export function pendingForPosition(
  svm: LiteSVM,
  rewardState: PublicKey,
  position: PublicKey,
  liveBalance: bigint
): bigint {
  const p = readPos(svm, position);
  if (p.nftMode !== 1 || p.share === 0n) return 0n;
  const effShare =
    liveBalance <= NFT_THRESHOLD_UNITS ? 0n : p.share < liveBalance ? p.share : liveBalance;
  if (effShare === 0n) return 0n;
  const bornDay = birthDayCeil(p.startSlot);
  const nowDay = currentDay(svm.getClock().slot);
  const age = nowDay > bornDay ? nowDay - bornDay : 0n;
  let delta = 0n;
  if (p.tier === MATURED_SENTINEL) {
    const maturedAcc = readU128(svm, rewardState, RS_MATURED_ACC);
    delta = maturedAcc > p.debt ? maturedAcc - p.debt : 0n;
  } else if (p.tier === ACTIVE_COHORT_SENTINEL) {
    if (age >= MATURITY_DAYS) {
      const foldIdx = Number(bornDay % BigInt(FOLD_SNAPSHOT_BUCKETS));
      const maturedAcc = readU128(svm, rewardState, RS_MATURED_ACC);
      if (readU64(svm, rewardState, foldDayOff(foldIdx)) === bornDay) {
        const cohortAcc = readU128(svm, rewardState, foldCohortAccOff(foldIdx));
        const foldMaturedAcc = readU128(svm, rewardState, foldMaturedAccOff(foldIdx));
        delta =
          (cohortAcc > p.debt ? cohortAcc - p.debt : 0n) +
          (maturedAcc > foldMaturedAcc ? maturedAcc - foldMaturedAcc : 0n);
      }
    } else {
      const idx = Number(bornDay % BigInt(COHORT_BUCKETS));
      if (readU64(svm, rewardState, cohortStartDayOff(idx)) === bornDay) {
        const cohortAcc = readU128(svm, rewardState, cohortAccOff(idx));
        delta = cohortAcc > p.debt ? cohortAcc - p.debt : 0n;
      }
    }
  }
  return (effShare * delta) / ACC_SCALE;
}

export function owed(
  svm: LiteSVM,
  rewardState: PublicKey,
  position: PublicKey,
  liveBalance: bigint
): bigint {
  const p = readPos(svm, position);
  return p.credited + pendingForPosition(svm, rewardState, position, liveBalance);
}

export function totalLedgerShares(svm: LiteSVM, rewardState: PublicKey): bigint {
  let total = readU64(svm, rewardState, RS_MATURED_SHARES);
  for (let i = 0; i < COHORT_BUCKETS; i++) {
    if (readU64(svm, rewardState, cohortStartDayOff(i)) !== EMPTY_DAY) {
      total += readU64(svm, rewardState, cohortSharesOff(i));
    }
  }
  return total;
}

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
  return getMintLen([ExtensionType.TransferHook, ExtensionType.MetadataPointer]);
}

function metadataMintFinalSpace(metadata: TokenMetadata): number {
  return getMintLen(
    [ExtensionType.TransferHook, ExtensionType.MetadataPointer],
    { [ExtensionType.TokenMetadata]: packTokenMetadata(metadata).length }
  );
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

export function deriveAmmAuthority(pool: PublicKey): PublicKey {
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

function deriveAutoReceiptMint(baseMint: PublicKey, owner: PublicKey, generation: bigint): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("receipt-mint"), baseMint.toBuffer(), owner.toBuffer(), u64Le(generation)],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

function deriveReceipt(baseMint: PublicKey, receiptMint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("receipt"), baseMint.toBuffer(), receiptMint.toBuffer()],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

function extendRewardStateIx(
  payer: PublicKey,
  mint: PublicKey,
  rewardState: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: rewardState, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: EXTEND_REWARD_STATE_DISC,
  });
}

export function extendRewardStateToFull(
  world: HeirloomWorld,
  mint: PublicKey,
  rewardState: PublicKey
) {
  for (let i = 0; i < 16; i++) {
    sendTransactionMaybeThrow(
      world.svm,
      new Transaction().add(extendRewardStateIx(world.payer.publicKey, mint, rewardState)),
      [world.payer]
    );
    const acc = world.svm.getAccount(rewardState)!;
    if (acc.data.length >= REWARD_STATE_LEN && acc.data[RS_PHASE] === 2) return;
  }
  throw new Error("extend_reward_state did not reach ACTIVE within 16 iterations");
}

export async function setupPool(world: HeirloomWorld): Promise<HeirloomPoolCtx> {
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
  const metadata = heirTokenMetadata(baseMint.publicKey, world.payer.publicKey);
  const mintSpace = metadataMintSpace();
  sendTransactionMaybeThrow(
    world.svm,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: world.payer.publicKey,
        newAccountPubkey: baseMint.publicKey,
        lamports: Number(world.svm.getRent().minimumBalance(BigInt(mintSpace))),
        space: mintSpace,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      ...metadataMintInitInstructions(
        baseMint.publicKey,
        world.payer.publicKey,
        mintAuthority.publicKey
      )
    ),
    [world.payer, baseMint]
  );

  const finalMintSpace = metadataMintFinalSpace(metadata);
  const rentTopUp =
    world.svm.getRent().minimumBalance(BigInt(finalMintSpace)) -
    world.svm.getRent().minimumBalance(BigInt(mintSpace));
  const metadataIxs: TransactionInstruction[] = [];
  if (rentTopUp > 0n) {
    metadataIxs.push(
      SystemProgram.transfer({
        fromPubkey: world.payer.publicKey,
        toPubkey: baseMint.publicKey,
        lamports: Number(rentTopUp),
      })
    );
  }
  metadataIxs.push(
    ...metadataInitializeInstructions(
      baseMint.publicKey,
      mintAuthority.publicKey,
      world.payer.publicKey
    )
  );
  sendTransactionMaybeThrow(world.svm, new Transaction().add(...metadataIxs), [
    world.payer,
    mintAuthority,
  ]);

  sendTransactionMaybeThrow(
    world.svm,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(
        world.payer.publicKey,
        baseVault,
        ammAuthority,
        baseMint.publicKey,
        TOKEN_2022_PROGRAM_ID
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        world.payer.publicKey,
        quoteVault,
        ammAuthority,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID
      ),
      SystemProgram.createAccount({
        fromPubkey: world.payer.publicKey,
        newAccountPubkey: rewardVault.publicKey,
        lamports: Number(world.svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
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
        INITIAL_BASE_RESERVE,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    ),
    [world.payer, mintAuthority, rewardVault]
  );

  const metaList = deriveExtraAccountMetaList(baseMint.publicKey);
  const initMetaIx = await world.hook.methods
    .initializeVintageExtraAccountMetaList(baseVault, SystemProgram.programId)
    .accountsPartial({
      payer: world.payer.publicKey,
      extraAccountMetaList: metaList,
      mint: baseMint.publicKey,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  sendTransactionMaybeThrow(world.svm, new Transaction().add(initMetaIx), [world.payer]);
  await initializeRewardState(world.svm, world.payer, baseMint.publicKey);
  const rewardState = deriveRewardState(baseMint.publicKey);
  extendRewardStateToFull(world, baseMint.publicKey, rewardState);

  sendTransactionMaybeThrow(
    world.svm,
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
        world.payer.publicKey,
        AuthorityType.TransferHookProgramId,
        null,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    ),
    [world.payer, mintAuthority]
  );

  const initPoolIx = await world.amm.methods
    .initializePool()
    .accountsPartial({
      payer: world.payer.publicKey,
      pool: pool.publicKey,
      ammAuthority,
      baseMint: baseMint.publicKey,
      quoteMint: NATIVE_MINT,
      baseVault,
      quoteVault,
      rewardVault: rewardVault.publicKey,
      extraAccountMetaList: metaList,
      rewardState,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  sendTransactionMaybeThrow(world.svm, new Transaction().add(initPoolIx), [world.payer, pool]);
  const protocolFeeQuote = getOrCreateAssociatedTokenAccount(
    world.svm,
    world.payer,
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
    rewardState,
    rewardVault: rewardVault.publicKey,
    protocolFeeQuote,
  };
}

function hookAccounts(ctx: HeirloomPoolCtx, srcOwner: PublicKey, dstOwner: PublicKey) {
  const srcToken = srcOwner.equals(ctx.ammAuthority) ? ctx.baseVault : baseAta(ctx, srcOwner);
  const dstToken = dstOwner.equals(ctx.ammAuthority) ? ctx.baseVault : baseAta(ctx, dstOwner);
  return [
    { pubkey: ctx.metaList, isSigner: false, isWritable: false },
    { pubkey: ctx.baseVault, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: posOf(ctx, srcOwner), isSigner: false, isWritable: true },
    { pubkey: posOf(ctx, dstOwner), isSigner: false, isWritable: true },
    { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
    {
      pubkey: deriveTransferIntent(ctx.baseMint, srcToken, dstToken),
      isSigner: false,
      isWritable: true,
    },
    { pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
}

function tradeStateAccount(ctx: HeirloomPoolCtx, owner: PublicKey) {
  return { pubkey: deriveTradeState(ctx.baseMint, owner), isSigner: false, isWritable: true };
}

function nextReceiptGeneration(world: HeirloomWorld, ctx: HeirloomPoolCtx, owner: PublicKey) {
  const counter = deriveReceiptCounter(ctx.baseMint, owner);
  const acc = world.svm.getAccount(counter);
  return acc && acc.data.length >= 80 ? readU64(world.svm, counter, 72) : 0n;
}

function autoReceiptInfo(world: HeirloomWorld, ctx: HeirloomPoolCtx, owner: PublicKey) {
  const generation = nextReceiptGeneration(world, ctx, owner);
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
  return [
    { pubkey: receiptCounter, isSigner: false, isWritable: true },
    { pubkey: receiptMint, isSigner: false, isWritable: true },
    { pubkey: ownerReceipt, isSigner: false, isWritable: true },
    { pubkey: receipt, isSigner: false, isWritable: true },
    { pubkey: ownerReceiptIndex, isSigner: false, isWritable: true },
    { pubkey: deriveExtraAccountMetaList(receiptMint), isSigner: false, isWritable: true },
    { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
}

function activeReceiptInfo(world: HeirloomWorld, ctx: HeirloomPoolCtx, owner: PublicKey) {
  const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner);
  const acc = world.svm.getAccount(ownerReceiptIndex);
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

export async function buy(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  actor: Keypair,
  sol: number | bigint
): Promise<PublicKey> {
  const lamports = typeof sol === "bigint" ? sol : BigInt(sol * LAMPORTS_PER_SOL);
  const userBase = getOrCreateAssociatedTokenAccount(
    world.svm,
    actor,
    ctx.baseMint,
    actor.publicKey,
    TOKEN_2022_PROGRAM_ID
  );
  const ix = await world.amm.methods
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
      userBase,
      userQuote: quoteAta(actor.publicKey),
      baseTokenProgram: TOKEN_2022_PROGRAM_ID,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .remainingAccounts([
      ...hookAccounts(ctx, ctx.ammAuthority, actor.publicKey),
      ...autoReceiptInfo(world, ctx, actor.publicKey),
      { pubkey: ctx.protocolFeeQuote, isSigner: false, isWritable: true },
      tradeStateAccount(ctx, actor.publicKey),
    ])
    .instruction();
  sendTransactionMaybeThrow(world.svm, new Transaction().add(ix), [actor]);
  return userBase;
}

export async function sell(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  actor: Keypair,
  baseIn: bigint,
  minimumOut = 0n
) {
  const receiptInfo = activeReceiptInfo(world, ctx, actor.publicKey);
  const ix = await world.amm.methods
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
      userBase: baseAta(ctx, actor.publicKey),
      userQuote: quoteAta(actor.publicKey),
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
  sendTransactionMaybeThrow(world.svm, new Transaction().add(ix), [actor]);
}

export async function claimReward(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  holder: Keypair,
  caller: Keypair = holder,
  holderQuote: PublicKey = quoteAta(holder.publicKey)
) {
  const ix = await world.amm.methods
    .claimReward()
    .accountsPartial({
      pool: ctx.pool.publicKey,
      ammAuthority: ctx.ammAuthority,
      baseMint: ctx.baseMint,
      quoteMint: NATIVE_MINT,
      rewardVault: ctx.rewardVault,
      holder: holder.publicKey,
      holderBase: baseAta(ctx, holder.publicKey),
      holderQuote,
      transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      rewardState: ctx.rewardState,
      vintagePosition: posOf(ctx, holder.publicKey),
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  sendTransactionMaybeThrow(world.svm, new Transaction().add(ix), [caller]);
}

export async function ensureActiveNftPosition(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  actor: Keypair,
  baseAccount = baseAta(ctx, actor.publicKey)
) {
  const p = readPos(world.svm, posOf(ctx, actor.publicKey));
  if (p.nftMode !== 1) {
    await remintNftPositionIx(world.svm, actor, ctx.baseMint, baseAccount, actor.publicKey);
  }
}

export async function buyHeirloomPosition(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  actor: Keypair,
  sol: number | bigint
) {
  const ata = await buy(world, ctx, actor, sol);
  await ensureActiveNftPosition(world, ctx, actor, ata);
  return ata;
}

export function warpForward(world: HeirloomWorld, slots: bigint | number) {
  const now = world.svm.getClock().slot;
  world.svm.warpToSlot(now + BigInt(slots));
}

export function totalOwedFor(
  world: HeirloomWorld,
  ctx: HeirloomPoolCtx,
  owners: PublicKey[]
) {
  return owners.reduce(
    (sum, owner) => sum + owed(world.svm, ctx.rewardState, posOf(ctx, owner), liveOf(world, ctx, owner)),
    0n
  );
}

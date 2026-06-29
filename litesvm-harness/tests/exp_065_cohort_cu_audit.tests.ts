// EXP-065 — Compute-budget audit for the cohort (366-bucket) HeirloomAMM reward path.
// Goal: empirically bound worst-case dense-366 sell-with-distribution CU, plus claim,
// against mainnet limits (1.4M CU / 1232 legacy bytes / 64 accounts).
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
import {
  FailedTransactionMetadata,
  LiteSVM,
  TransactionMetadata,
} from "litesvm";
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
} from "./utils/transferHookCounter";

// ---------- layout constants (mirror transfer-hook/src/lib.rs) ----------
const SLOTS_PER_DAY = 216_000n;
const COHORT_BUCKETS = 366;
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS; // 1464
const MATURITY_DAYS = 365n;
const EMPTY_DAY = (1n << 64n) - 1n; // u64::MAX
const ACTIVE_SENTINEL = 254;
const MATURED_SENTINEL = 255;
const ACTIVE_PHASE = 2;
const MIGRATING_PHASE = 1; // Non-active historical phase; retained to assert fail-closed behavior.
const ACC_SCALE = 1_000_000_000_000n;
const NFT_THRESHOLD_UNITS = 100_000_000_000n;
const OLD_N_TIERS = 50;

const REWARD_STATE_DISCRIMINATOR = Buffer.from([86, 245, 149, 170, 90, 108, 31, 251]);
const REWARD_VERSION_OFF = 8;
const REWARD_PHASE_OFF = 9;
const REWARD_BUMP_OFF = 10;
const REWARD_MINT_OFF = 16;
const REWARD_VAULT_OFF = 48;
const REWARD_LEGACY_UNMIGRATED_SHARES_OFF = 56;
const REWARD_MATURED_ACC_OFF = 64;
const REWARD_MATURED_SHARES_OFF = 80;
const REWARD_COHORT_ACC_OFF = 96;
const REWARD_COHORT_SHARES_OFF = REWARD_COHORT_ACC_OFF + 16 * COHORT_BUCKETS; // 5952
const REWARD_COHORT_START_DAY_OFF = REWARD_COHORT_SHARES_OFF + 8 * COHORT_BUCKETS; // 8880
const REWARD_FOLD_MATURED_ACC_OFF = REWARD_COHORT_START_DAY_OFF + 8 * COHORT_BUCKETS; // 11808
const REWARD_FOLD_COHORT_ACC_OFF = REWARD_FOLD_MATURED_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS; // 35232
const REWARD_FOLD_DAY_OFF = REWARD_FOLD_COHORT_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS; // 58656
const REWARD_LEGACY_ACC_OFF = REWARD_FOLD_DAY_OFF + 8 * FOLD_SNAPSHOT_BUCKETS; // 70368
const REWARD_STATE_LEN = REWARD_LEGACY_ACC_OFF + 16 * OLD_N_TIERS; // 71168

// position offsets
const VP_VINTAGE_START_SLOT_OFF = 72;
const VP_REWARD_DEBT_OFF = 81;
const VP_RECORDED_TIER_OFF = 97;
const VP_REWARD_CREDITED_OFF = 98;
const VP_SHARE_AMOUNT_OFF = 106;
const VP_NFT_MODE_OFF = 114;
const VP_LIFETIME_EARNED_OFF = 115;
const NFT_POSITION_LEN = 123;

// ---------- pool / curve constants (mirror exp_064) ----------
const POOL_MODE_OFF = 9;
const POOL_QUOTE_RESERVE_OFF = 170;
const POOL_BASE_RESERVE_OFF = 178;
const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);
const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";

function heirTokenMetadata(mint: PublicKey, updateAuthority: PublicKey): TokenMetadata {
  return { updateAuthority, mint, name: "Heirloom", symbol: "HEIR", uri: HEIR_METADATA_URI, additionalMetadata: [] };
}
function metadataMintSpace(): number {
  return getMintLen([ExtensionType.TransferHook, ExtensionType.MetadataPointer]);
}
function metadataMintFinalSpace(metadata: TokenMetadata): number {
  return getMintLen([ExtensionType.TransferHook, ExtensionType.MetadataPointer], {
    [ExtensionType.TokenMetadata]: packTokenMetadata(metadata).length,
  });
}

function readData(svm: LiteSVM, account: PublicKey): Buffer {
  const acc = svm.getAccount(account);
  if (!acc) throw new Error(`missing account ${account.toBase58()}`);
  return Buffer.from(acc.data);
}
function readU64(svm: LiteSVM, account: PublicKey, off: number): bigint {
  return readData(svm, account).readBigUInt64LE(off);
}
function writeU128LE(buf: Buffer, off: number, value: bigint) {
  buf.writeBigUInt64LE(value & ((1n << 64n) - 1n), off);
  buf.writeBigUInt64LE((value >> 64n) & ((1n << 64n) - 1n), off + 8);
}
function tokenAmount(svm: LiteSVM, ata: PublicKey): bigint {
  const acc = svm.getAccount(ata);
  return acc && acc.data.length >= 72 ? readU64(svm, ata, 64) : 0n;
}

const CU_LIMIT_MAINNET = 1_400_000;
const CU_LIMIT_MEASURE = 6_000_000; // raised ceiling so over-budget paths still complete & report true CU

// Send a tx and RETURN the metrics (bytes/accounts/CU). Throws on >1232 bytes / >64 accounts (mainnet gate)
// and surfaces program logs on hard failure, BUT does not itself enforce the 1.4M CU cap — the caller
// compares the returned CU against CU_LIMIT_MAINNET so an over-budget number is captured, not hidden.
function sendMetrics(
  svm: LiteSVM,
  transaction: Transaction,
  signers: Keypair[],
  label: string
): { bytes: number; accounts: number; cu: number } {
  transaction.recentBlockhash = svm.latestBlockhash();
  transaction.sign(...signers);
  const bytes = transaction.serialize({ verifySignatures: false, requireAllSignatures: false }).length;
  const accounts = transaction.compileMessage().accountKeys.length;
  if (bytes > 1232 || accounts > 64) {
    throw new Error(`[${label}] exceeds packet/account limits: ${bytes} bytes (max 1232), ${accounts} accounts (max 64)`);
  }
  const meta = svm.sendTransaction(transaction);
  svm.expireBlockhash();
  if (meta instanceof FailedTransactionMetadata) {
    throw new Error(`[${label}] tx failed: ${meta.meta().logs().toString()}`);
  }
  const cu = Number((meta as TransactionMetadata).computeUnitsConsumed());
  return { bytes, accounts, cu };
}

// The cohort rebuild made reward-state init a two-step process: initialize_reward_state creates a
// 10_240-byte PARTIAL state (phase=UNINITIALIZED); extend_reward_state must be called until the account
// reaches REWARD_STATE_LEN (71_168), at which point it flips to phase=ACTIVE. The stale TS IDL lacks
// extend_reward_state, so we issue it manually by Anchor discriminator.
const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);
function activateRewardState(svm: LiteSVM, payer: Keypair, mint: PublicKey) {
  const rewardState = deriveRewardState(mint);
  // up to ~7 chunks of 10_240 bytes (10240 -> 20480 -> ... -> 71168)
  for (let step = 0; step < 12; step++) {
    const acc = svm.getAccount(rewardState);
    if (acc && acc.data.length >= REWARD_STATE_LEN && acc.data[REWARD_PHASE_OFF] === ACTIVE_PHASE) return;
    const ix = new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: rewardState, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: EXTEND_REWARD_STATE_DISC,
    });
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [payer]);
  }
  const final = svm.getAccount(rewardState);
  if (!final || final.data.length < REWARD_STATE_LEN || final.data[REWARD_PHASE_OFF] !== ACTIVE_PHASE) {
    throw new Error(`reward state not active after extend loop: len=${final?.data.length} phase=${final?.data[REWARD_PHASE_OFF]}`);
  }
}

function deriveAmmAuthority(pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("amm-authority"), pool.toBuffer()], CLOSED_LOOP_AMM_PROGRAM_ID)[0];
}
function deriveTransferIntent(mint: PublicKey, src: PublicKey, dst: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("transfer-intent"), mint.toBuffer(), src.toBuffer(), dst.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  )[0];
}
function deriveTradeState(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("trade-state"), baseMint.toBuffer(), owner.toBuffer()], CLOSED_LOOP_AMM_PROGRAM_ID)[0];
}
function u64Le(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}
function deriveReceipt(baseMint: PublicKey, receiptMint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("receipt"), baseMint.toBuffer(), receiptMint.toBuffer()], CLOSED_LOOP_AMM_PROGRAM_ID)[0];
}
function deriveReceiptOwner(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("receipt-owner"), baseMint.toBuffer(), owner.toBuffer()], CLOSED_LOOP_AMM_PROGRAM_ID)[0];
}
function deriveReceiptCounter(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("receipt-counter"), baseMint.toBuffer(), owner.toBuffer()], CLOSED_LOOP_AMM_PROGRAM_ID)[0];
}
function deriveAutoReceiptMint(baseMint: PublicKey, owner: PublicKey, generation = 0n): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("receipt-mint"), baseMint.toBuffer(), owner.toBuffer(), u64Le(generation)],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

describe("EXP-065 cohort compute-budget audit", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let actors: Keypair[];

  beforeEach(() => {
    // Raise the per-tx CU ceiling for MEASUREMENT only; we still assert against the real 1.4M limit.
    svm = startSvm({ heapSize: 256 * 1024, computeUnitLimit: CU_LIMIT_MEASURE });
    payer = generateAndFund(svm);
    actors = [];
  });

  function freshActor(wrap = 700): Keypair {
    const kp = generateAndFund(svm);
    wrapSOL(svm, kp, new BN(wrap * LAMPORTS_PER_SOL));
    actors.push(kp);
    return kp;
  }

  // Mirror of exp_064 setup(): real Token-2022 mint w/ hook + metadata, real pool, real reward state (ACTIVE).
  async function setup() {
    const amm = createClosedLoopAmmProgram();
    const hook = createTransferHookCounterProgram();
    const mintAuthority = Keypair.generate();
    const baseMint = Keypair.generate();
    const pool = Keypair.generate();
    const ammAuthority = deriveAmmAuthority(pool.publicKey);
    const baseVault = getAssociatedTokenAddressSync(baseMint.publicKey, ammAuthority, true, TOKEN_2022_PROGRAM_ID);
    const quoteVault = getAssociatedTokenAddressSync(NATIVE_MINT, ammAuthority, true, TOKEN_PROGRAM_ID);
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
        createInitializeMetadataPointerInstruction(baseMint.publicKey, null, baseMint.publicKey, TOKEN_2022_PROGRAM_ID),
        createInitializeTransferHookInstruction(baseMint.publicKey, payer.publicKey, TRANSFER_HOOK_COUNTER_PROGRAM_ID, TOKEN_2022_PROGRAM_ID),
        createInitializeMint2Instruction(baseMint.publicKey, 6, mintAuthority.publicKey, null, TOKEN_2022_PROGRAM_ID)
      ),
      [payer, baseMint]
    );

    const finalMintSpace = metadataMintFinalSpace(metadata);
    const topUp = svm.getRent().minimumBalance(BigInt(finalMintSpace)) - svm.getRent().minimumBalance(BigInt(mintSpace));
    const metaIxs: TransactionInstruction[] = [];
    if (topUp > 0n) {
      metaIxs.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: baseMint.publicKey, lamports: Number(topUp) }));
    }
    metaIxs.push(
      createInitializeTokenMetadataInstruction({
        programId: TOKEN_2022_PROGRAM_ID,
        metadata: baseMint.publicKey,
        updateAuthority: payer.publicKey,
        mint: baseMint.publicKey,
        mintAuthority: mintAuthority.publicKey,
        name: "Heirloom",
        symbol: "HEIR",
        uri: HEIR_METADATA_URI,
      }),
      createUpdateTokenMetadataAuthorityInstruction({
        programId: TOKEN_2022_PROGRAM_ID,
        metadata: baseMint.publicKey,
        oldAuthority: payer.publicKey,
        newAuthority: null,
      })
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(...metaIxs), [payer, mintAuthority]);

    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, baseVault, ammAuthority, baseMint.publicKey, TOKEN_2022_PROGRAM_ID),
        createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, quoteVault, ammAuthority, NATIVE_MINT, TOKEN_PROGRAM_ID),
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: rewardVault.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
          space: ACCOUNT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeAccountInstruction(rewardVault.publicKey, NATIVE_MINT, ammAuthority, TOKEN_PROGRAM_ID),
        createMintToInstruction(baseMint.publicKey, baseVault, mintAuthority.publicKey, 100_000_000_000_000n, [], TOKEN_2022_PROGRAM_ID)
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
    activateRewardState(svm, payer, baseMint.publicKey); // grow partial -> 71168 bytes & flip to ACTIVE

    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createSetAuthorityInstruction(baseMint.publicKey, mintAuthority.publicKey, AuthorityType.MintTokens, null, [], TOKEN_2022_PROGRAM_ID),
        createSetAuthorityInstruction(baseMint.publicKey, payer.publicKey, AuthorityType.TransferHookProgramId, null, [], TOKEN_2022_PROGRAM_ID)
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

    const protocolFeeQuote = getOrCreateAssociatedTokenAccount(svm, payer, NATIVE_MINT, PROTOCOL_FEE_OWNER, TOKEN_PROGRAM_ID);

    return {
      amm,
      hook,
      pool,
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
      { pubkey: deriveTransferIntent(ctx.baseMint, srcToken, dstToken), isSigner: false, isWritable: true },
      { pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID, isSigner: false, isWritable: false },
    ];
  }

  function nextReceiptGeneration(ctx: Ctx, owner: PublicKey): bigint {
    const acc = svm.getAccount(deriveReceiptCounter(ctx.baseMint, owner));
    return acc && acc.data.length >= 80 ? Buffer.from(acc.data).readBigUInt64LE(72) : 0n;
  }
  function autoReceiptRemaining(ctx: Ctx, owner: PublicKey, generation: bigint) {
    const receiptCounter = deriveReceiptCounter(ctx.baseMint, owner);
    const receiptMint = deriveAutoReceiptMint(ctx.baseMint, owner, generation);
    const ownerReceipt = getAssociatedTokenAddressSync(receiptMint, owner, false, TOKEN_2022_PROGRAM_ID);
    const receipt = deriveReceipt(ctx.baseMint, receiptMint);
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner);
    const extraAccountMetaList = deriveExtraAccountMetaList(receiptMint);
    return [
      { pubkey: receiptCounter, isSigner: false, isWritable: true },
      { pubkey: receiptMint, isSigner: false, isWritable: true },
      { pubkey: ownerReceipt, isSigner: false, isWritable: true },
      { pubkey: receipt, isSigner: false, isWritable: true },
      { pubkey: ownerReceiptIndex, isSigner: false, isWritable: true },
      { pubkey: extraAccountMetaList, isSigner: false, isWritable: true },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];
  }
  function activeReceiptInfo(ctx: Ctx, owner: PublicKey): { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey } | null {
    const ownerReceiptIndex = deriveReceiptOwner(ctx.baseMint, owner);
    const acc = svm.getAccount(ownerReceiptIndex);
    if (!acc || acc.data.length < 105 || acc.data[104] !== 1) return null;
    const receiptMint = new PublicKey(Buffer.from(acc.data).subarray(72, 104));
    return {
      receiptMint,
      receipt: deriveReceipt(ctx.baseMint, receiptMint),
      ownerReceipt: getAssociatedTokenAddressSync(receiptMint, owner, false, TOKEN_2022_PROGRAM_ID),
    };
  }
  function sellReceiptRemaining(info: { receiptMint: PublicKey; receipt: PublicKey; ownerReceipt: PublicKey }, owner: PublicKey) {
    return [
      { pubkey: info.receiptMint, isSigner: false, isWritable: true },
      { pubkey: info.ownerReceipt, isSigner: false, isWritable: true },
      { pubkey: info.receipt, isSigner: false, isWritable: true },
      { pubkey: deriveReceiptOwner(ctx0!.baseMint, owner), isSigner: false, isWritable: true },
    ];
  }
  let ctx0: Ctx | null = null; // captured for sellReceiptRemaining convenience

  // Full buy WITH auto-receipt plumbing (matches exp_064 buyWithAutoReceipt) — required by the cohort AMM.
  async function buy(ctx: Ctx, actor: Keypair, sol: number): Promise<PublicKey> {
    ctx0 = ctx;
    const lamports = BigInt(sol * LAMPORTS_PER_SOL);
    const baseAta = getOrCreateAssociatedTokenAccount(svm, actor, ctx.baseMint, actor.publicKey, TOKEN_2022_PROGRAM_ID);
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, actor.publicKey);
    const gen = nextReceiptGeneration(ctx, actor.publicKey);
    const ix = await ctx.amm.methods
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
        ...autoReceiptRemaining(ctx, actor.publicKey, gen),
        { pubkey: ctx.protocolFeeQuote, isSigner: false, isWritable: true },
        { pubkey: deriveTradeState(ctx.baseMint, actor.publicKey), isSigner: false, isWritable: true },
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
    return baseAta;
  }

  // Sell that triggers the hook distribute over cohort buckets, including the receipt accounts when the
  // seller holds an active receipt NFT (exp_064 sell() behavior). Returns CU/bytes/accounts metrics.
  async function sellMetrics(ctx: Ctx, actor: Keypair, baseIn: bigint, label: string) {
    ctx0 = ctx;
    const baseAta = getAssociatedTokenAddressSync(ctx.baseMint, actor.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, actor.publicKey);
    const receiptInfo = activeReceiptInfo(ctx, actor.publicKey);
    const ix = await ctx.amm.methods
      .swap(false, new BN(baseIn.toString()), new BN(0))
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
        ...(receiptInfo ? sellReceiptRemaining(receiptInfo, actor.publicKey) : []),
        { pubkey: deriveTradeState(ctx.baseMint, actor.publicKey), isSigner: false, isWritable: true },
      ])
      .instruction();
    return sendMetrics(svm, new Transaction().add(ix), [actor], label);
  }

  async function claimMetrics(ctx: Ctx, holder: Keypair, label: string) {
    const ix = await ctx.amm.methods
      .claimReward()
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        rewardVault: ctx.rewardVault,
        holder: holder.publicKey,
        holderBase: getAssociatedTokenAddressSync(ctx.baseMint, holder.publicKey, true, TOKEN_2022_PROGRAM_ID),
        holderQuote: getAssociatedTokenAddressSync(NATIVE_MINT, holder.publicKey),
        transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        rewardState: ctx.rewardState,
        vintagePosition: deriveVintagePosition(ctx.baseMint, holder.publicKey),
        instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    return sendMetrics(svm, new Transaction().add(ix), [holder], label);
  }

  // ---- Build a worst-case dense reward_state buffer in place ----
  // Strategy: bucket i holds day = baseDay + i (baseDay a multiple of 366 so i == day % 366).
  // sellSlot chosen so now_day - day spans the full [0..365] range across the 366 buckets.
  // `fillFraction`: fraction of buckets that are non-empty. `keepActiveBucket`: a day index that
  // must stay ACTIVE (now-day<365) and is reserved for the live seller; never folded.
  function craftDenseRewardState(
    svm: LiteSVM,
    rewardState: PublicKey,
    opts: {
      baseDay: bigint;
      sellNowDay: bigint;
      sharesPerBucket: bigint;
      maturedShares: bigint;
      sellerDay?: bigint; // bucket the seller occupies, kept ACTIVE
    }
  ) {
    const acc = svm.getAccount(rewardState);
    if (!acc) throw new Error("reward state missing");
    const buf = Buffer.from(acc.data);
    if (buf.length < REWARD_STATE_LEN) throw new Error(`reward state too short: ${buf.length} < ${REWARD_STATE_LEN}`);

    // Preserve disc/version/phase/bump/mint (bytes 0..48). Zero the rest of the cohort region we manage.
    // matured globals
    writeU128LE(buf, REWARD_MATURED_ACC_OFF, 7_000_000_000_000n); // matured_acc > 0
    buf.writeBigUInt64LE(opts.maturedShares, REWARD_MATURED_SHARES_OFF); // matured_shares > 0
    buf.writeBigUInt64LE(0n, REWARD_VAULT_OFF);
    buf.writeBigUInt64LE(0n, REWARD_LEGACY_UNMIGRATED_SHARES_OFF);
    buf[REWARD_PHASE_OFF] = ACTIVE_PHASE;

    // Populate all 366 cohort buckets. Each bucket i: day = baseDay + i.
    for (let i = 0; i < COHORT_BUCKETS; i++) {
      const day = opts.baseDay + BigInt(i);
      // invariant: day % 366 must == i
      if (Number(day % BigInt(COHORT_BUCKETS)) !== i) {
        throw new Error(`bucket invariant broken at i=${i}: day%366=${day % BigInt(COHORT_BUCKETS)}`);
      }
      buf.writeBigUInt64LE(day, REWARD_COHORT_START_DAY_OFF + 8 * i);
      buf.writeBigUInt64LE(opts.sharesPerBucket, REWARD_COHORT_SHARES_OFF + 8 * i);
      // Give each bucket a non-trivial acc so add_u128_checked + reads exercise real values.
      writeU128LE(buf, REWARD_COHORT_ACC_OFF + 16 * i, 1_000_000_000n + BigInt(i));
    }

    // Fold-snapshot region: must be EMPTY (max) where not set so distribute's fold writes land cleanly.
    for (let f = 0; f < FOLD_SNAPSHOT_BUCKETS; f++) {
      buf.writeBigUInt64LE(EMPTY_DAY, REWARD_FOLD_DAY_OFF + 8 * f);
      writeU128LE(buf, REWARD_FOLD_MATURED_ACC_OFF + 16 * f, 0n);
      writeU128LE(buf, REWARD_FOLD_COHORT_ACC_OFF + 16 * f, 0n);
    }

    svm.setAccount(rewardState, { ...acc, data: buf });
  }

  // Count how many buckets distribute will FOLD (pass 1) vs keep for U256 work (pass 2&3) given a now_day.
  function classifyBuckets(baseDay: bigint, sellNowDay: bigint): { folds: number; active: number } {
    let folds = 0;
    let active = 0;
    for (let i = 0; i < COHORT_BUCKETS; i++) {
      const day = baseDay + BigInt(i);
      const ageBuckets = sellNowDay - day;
      if (ageBuckets >= MATURITY_DAYS) folds++;
      else if (ageBuckets >= 0n) active++;
    }
    return { folds, active };
  }

  it("PROBE A: worst-case dense-366 sell distribution CU + bytes + accounts", async () => {
    const ctx = await setup();
    const seller = freshActor();

    // Real buy → establishes pool reserves, seller BASE, and a legit seller vintage bucket (ACTIVE, slot~now).
    await buy(ctx, seller, 50);
    const sellerBase = getAssociatedTokenAddressSync(ctx.baseMint, seller.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const sellerBal = tokenAmount(svm, sellerBase);
    expect(sellerBal > 0n);

    // Decide the dense layout. We want now_day large enough that buckets span the full 0..365 age range.
    // baseDay multiple of 366. Buckets i: age = sellNowDay - (baseDay+i).
    // Pick sellNowDay = baseDay + 365 + (366-1)? No — keep within u64-day and SLOTS budget.
    // We choose baseDay and sellNowDay so the seller's own bucket (the one the buy created) stays ACTIVE.
    const buyDay = readU64(svm, ctx.rewardState, 0) >= 0n ? 0n : 0n; // placeholder (computed below)

    // The buy created a bucket at born_day = ceil(buyStartSlot / SLOTS_PER_DAY). Read seller position.
    const posBuf = readData(svm, deriveVintagePosition(ctx.baseMint, seller.publicKey));
    const sellerStartSlot = posBuf.readBigUInt64LE(VP_VINTAGE_START_SLOT_OFF);
    const sellerBornDay = (sellerStartSlot + SLOTS_PER_DAY - 1n) / SLOTS_PER_DAY;
    const sellerRecorded = posBuf[VP_RECORDED_TIER_OFF];

    // Choose baseDay so the WHOLE 366-window is "recent enough" that ~half fold and ~half stay active,
    // maximizing combined work. Center: sellNowDay = baseDay + 365 + K.
    // We want the seller's bucket (index sellerBornDay%366) to map to an ACTIVE day.
    // Set baseDay so seller bucket = (baseDay + i_seller) with age < 365.
    // Simplest: make sellNowDay = baseDay + (2*365), so:
    //   i in [0..365]: age = 2*365 - i. Buckets with i <= 365 => age in [365..730] (ALL fold) — too few active.
    // Instead set sellNowDay = baseDay + 365: age = 365 - i => i=0 ages 365 (fold), i>=1 ages<365 (active).
    //   That folds 1, keeps 365 active (max U256 work). We separately test a high-fold split.
    const baseDay = sellerBornDay - (sellerBornDay % BigInt(COHORT_BUCKETS));
    // Ensure seller bucket index falls in the active region for the chosen now_day below.
    const sellerIdx = Number(sellerBornDay % BigInt(COHORT_BUCKETS));

    // --- Variant 1: MAX-ACTIVE (365 buckets do U256 work in pass2&3, 1 folds) ---
    // sellNowDay = baseDay + 365 + sellerIdx  => seller bucket age = 365 - sellerIdx? compute to keep <365.
    // We just pick sellNowDay so the seller bucket stays active: age_seller = sellNowDay - sellerBornDay.
    // Use sellNowDay = baseDay + 365 (age of bucket i is 365 - i). seller bucket i=sellerIdx → age 365-sellerIdx.
    // If sellerIdx==0 it'd fold; bump baseDay down by 366 so sellerIdx maps with margin. Keep it robust:
    let sellNowDay = baseDay + MATURITY_DAYS; // bucket0 age=365 folds, others active
    // guarantee seller bucket active (age < 365): age_seller = sellNowDay - sellerBornDay
    if (sellNowDay - sellerBornDay >= MATURITY_DAYS) {
      sellNowDay = sellerBornDay + MATURITY_DAYS - 1n; // force seller active
    }

    const cls = classifyBuckets(baseDay, sellNowDay);
    craftDenseRewardState(svm, ctx.rewardState, {
      baseDay,
      sellNowDay,
      sharesPerBucket: 1_000_000n, // 1 token-unit each (realistic small)
      maturedShares: 5_000_000n,
      sellerDay: sellerBornDay,
    });
    // Re-write the seller's own bucket to the seller's ACTUAL born day & include the seller's share,
    // so reward_remove_share finds a consistent bucket (recorded_tier=254).
    {
      const acc = svm.getAccount(ctx.rewardState)!;
      const buf = Buffer.from(acc.data);
      const idx = sellerIdx;
      buf.writeBigUInt64LE(sellerBornDay, REWARD_COHORT_START_DAY_OFF + 8 * idx);
      // seller bucket shares = base fill + seller's actual share (so subtract leaves it non-negative)
      buf.writeBigUInt64LE(1_000_000n + sellerBal, REWARD_COHORT_SHARES_OFF + 8 * idx);
      svm.setAccount(ctx.rewardState, { ...acc, data: buf });
    }

    // Warp to the sell slot (a slot inside sellNowDay).
    const sellSlot = sellNowDay * SLOTS_PER_DAY + 1n;
    warpSlotBy(svm, new BN(sellSlot.toString()));

    // Sell a chunk of the seller's BASE → triggers reward_distribute over all 366 buckets.
    const m = await sellMetrics(ctx, seller, sellerBal / 4n, "dense-366 sell (max-active)");
    console.log(
      `\n[PROBE A: max-active] folds=${cls.folds} activeBuckets=${cls.active} ` +
        `=> CU=${m.cu} bytes=${m.bytes} accounts=${m.accounts}`
    );
    (globalThis as any).__exp065 = { ...(globalThis as any).__exp065, probeA_maxActive: { ...m, ...cls, pass: m.cu <= CU_LIMIT_MAINNET } };
  });

  it("PROBE A2: dense-366 sell with a heavy FOLD share (many buckets folding at once)", async () => {
    const ctx = await setup();
    const seller = freshActor();
    await buy(ctx, seller, 50);
    const sellerBase = getAssociatedTokenAddressSync(ctx.baseMint, seller.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const sellerBal = tokenAmount(svm, sellerBase);

    const posBuf = readData(svm, deriveVintagePosition(ctx.baseMint, seller.publicKey));
    const sellerStartSlot = posBuf.readBigUInt64LE(VP_VINTAGE_START_SLOT_OFF);
    const sellerBornDay = (sellerStartSlot + SLOTS_PER_DAY - 1n) / SLOTS_PER_DAY;
    const sellerIdx = Number(sellerBornDay % BigInt(COHORT_BUCKETS));

    // Layout to maximize TOTAL work: put now_day far enough that ~half the window folds (heavy U128 writes
    // in pass1 incl. matured_shares accumulation) AND ~half stays active (U256 mul/div in pass2&3).
    // sellNowDay = baseDay + 365 + H. age(i)=365+H-i. age>=365 <=> i<=H (folds). i>H active (366-1-H).
    // H≈183 splits ~half/half. But seller bucket must stay active -> sellerIdx > H. Pick H = min(sellerIdx-1,183).
    const baseDay = sellerBornDay - (sellerBornDay % BigInt(COHORT_BUCKETS));
    const Hraw = Math.min(sellerIdx - 1, 183);
    const H = BigInt(Math.max(Hraw, 0));
    const sellNowDay = baseDay + MATURITY_DAYS + H;

    const cls = classifyBuckets(baseDay, sellNowDay);
    craftDenseRewardState(svm, ctx.rewardState, {
      baseDay,
      sellNowDay,
      sharesPerBucket: 1_000_000n,
      maturedShares: 5_000_000n,
      sellerDay: sellerBornDay,
    });
    {
      const acc = svm.getAccount(ctx.rewardState)!;
      const buf = Buffer.from(acc.data);
      buf.writeBigUInt64LE(sellerBornDay, REWARD_COHORT_START_DAY_OFF + 8 * sellerIdx);
      buf.writeBigUInt64LE(1_000_000n + sellerBal, REWARD_COHORT_SHARES_OFF + 8 * sellerIdx);
      svm.setAccount(ctx.rewardState, { ...acc, data: buf });
    }

    const sellSlot = sellNowDay * SLOTS_PER_DAY + 1n;
    warpSlotBy(svm, new BN(sellSlot.toString()));
    const m = await sellMetrics(ctx, seller, sellerBal / 4n, "dense-366 sell (half-fold)");
    console.log(
      `\n[PROBE A2: half-fold] folds=${cls.folds} activeBuckets=${cls.active} ` +
        `=> CU=${m.cu} bytes=${m.bytes} accounts=${m.accounts}`
    );
    (globalThis as any).__exp065 = { ...(globalThis as any).__exp065, probeA2_halfFold: { ...m, ...cls, pass: m.cu <= CU_LIMIT_MAINNET } };
  });

  // One realistic data point: grow N distinct daily cohort buckets via real buys, then measure sell CU.
  // Each point runs on its OWN fresh SVM (separate it()) to avoid accumulating wallets across pools.
  async function realisticPoint(N: number) {
    const c = await setup();
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN((SLOTS_PER_DAY + 10n).toString())));
    const buyers: Keypair[] = [];
    for (let d = 0; d < N; d++) {
      const b = freshActor(50);
      buyers.push(b);
      await buy(c, b, 1); // small buy → plain cohort share (under NFT threshold)
      warpSlotBy(svm, getCurrentSlot(svm).add(new BN(SLOTS_PER_DAY.toString())));
    }
    let populated = 0;
    for (let i = 0; i < COHORT_BUCKETS; i++) {
      if (readU64(svm, c.rewardState, REWARD_COHORT_START_DAY_OFF + 8 * i) !== EMPTY_DAY) populated++;
    }
    const seller = buyers[0];
    const sellerBase = getAssociatedTokenAddressSync(c.baseMint, seller.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const sellerBal = tokenAmount(svm, sellerBase);
    const m = await sellMetrics(c, seller, sellerBal / 2n, `realistic ${populated}-bucket sell`);
    console.log(`\n[PROBE B] populatedBuckets=${populated} (N=${N}) => sell CU=${m.cu} bytes=${m.bytes} accounts=${m.accounts}`);
    const g = (globalThis as any).__exp065 ?? {};
    const points = g.probeBPoints ?? [];
    points.push({ buckets: populated, cu: m.cu });
    (globalThis as any).__exp065 = { ...g, probeBPoints: points };
  }

  it("PROBE B1: realistic sell CU at ~12 populated buckets", async function () {
    this.timeout(600000);
    await realisticPoint(12);
  });
  it("PROBE B2: realistic sell CU at ~30 populated buckets", async function () {
    this.timeout(600000);
    await realisticPoint(30);
  });
  it("PROBE B3: realistic sell CU at ~50 populated buckets", async function () {
    this.timeout(600000);
    await realisticPoint(50);
  });

  it("PROBE C: claim CU on a matured holder", async () => {
    const ctx = await setup();
    const holder = freshActor();
    // Buy enough to exceed NFT threshold so the position is a real NFT share holder (buy auto-creates it).
    await buy(ctx, holder, 300);
    // Force the holder's position to MATURED so claim takes the matured path, and seed matured_acc/vault.
    const posPda = deriveVintagePosition(ctx.baseMint, holder.publicKey);
    const posAcc = svm.getAccount(posPda);
    if (posAcc && posAcc.data.length >= NFT_POSITION_LEN) {
      const pbuf = Buffer.from(posAcc.data);
      const share = pbuf.readBigUInt64LE(VP_SHARE_AMOUNT_OFF);
      pbuf[VP_RECORDED_TIER_OFF] = MATURED_SENTINEL;
      writeU128LE(pbuf, VP_REWARD_DEBT_OFF, 0n);
      svm.setAccount(posPda, { ...posAcc, data: pbuf });
      // Pick matured_acc so owed = share*acc/ACC_SCALE is a small, vault-fundable amount (~1e6 lamports).
      const targetOwed = 1_000_000n;
      const acc = (targetOwed * ACC_SCALE) / share + 1n; // debt=0
      const rs = svm.getAccount(ctx.rewardState)!;
      const rbuf = Buffer.from(rs.data);
      writeU128LE(rbuf, REWARD_MATURED_ACC_OFF, acc);
      rbuf.writeBigUInt64LE(share + 1_000_000n, REWARD_MATURED_SHARES_OFF);
      svm.setAccount(ctx.rewardState, { ...rs, data: rbuf });
    }
    // Fund the reward vault (wSOL token account) so the claim can pay out (cover owed + margin).
    const rv = svm.getAccount(ctx.rewardVault)!;
    const rvBuf = Buffer.from(rv.data);
    const vaultAmt = 50_000_000n;
    rvBuf.writeBigUInt64LE(vaultAmt, 64); // token amount
    svm.setAccount(ctx.rewardVault, { ...rv, data: rvBuf, lamports: rv.lamports + Number(vaultAmt) });

    const m = await claimMetrics(ctx, holder, "claim (matured)");
    console.log(`\n[PROBE C] claim CU=${m.cu} bytes=${m.bytes} accounts=${m.accounts}`);
    (globalThis as any).__exp065 = { ...(globalThis as any).__exp065, probeC_claim: { ...m, pass: m.cu <= CU_LIMIT_MAINNET } };
  });

  after(() => {
    const r = (globalThis as any).__exp065 ?? {};
    const L = 1_400_000;
    const pct = (cu: number) => `${((cu / L) * 100).toFixed(1)}% of 1.4M`;
    // Fit per-bucket slope from the realistic data points (least squares).
    const pts: { buckets: number; cu: number }[] = r.probeBPoints ?? [];
    let slope = NaN,
      intercept = NaN,
      extrapolate365 = NaN;
    if (pts.length >= 2) {
      const n = pts.length;
      const sx = pts.reduce((a, p) => a + p.buckets, 0);
      const sy = pts.reduce((a, p) => a + p.cu, 0);
      const sxx = pts.reduce((a, p) => a + p.buckets * p.buckets, 0);
      const sxy = pts.reduce((a, p) => a + p.buckets * p.cu, 0);
      slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
      intercept = (sy - slope * sx) / n;
      extrapolate365 = intercept + slope * 365;
      r.probeB = { points: pts, slope, intercept, extrapolate365 };
    }
    console.log("\n================ EXP-065 COHORT CU AUDIT SUMMARY ================");
    if (r.probeA_maxActive)
      console.log(`A  dense-366 max-active sell : ${r.probeA_maxActive.cu} CU (${pct(r.probeA_maxActive.cu)}), ${r.probeA_maxActive.bytes}B, ${r.probeA_maxActive.accounts} accts | folds=${r.probeA_maxActive.folds} active=${r.probeA_maxActive.active}`);
    if (r.probeA2_halfFold)
      console.log(`A2 dense-366 half-fold sell : ${r.probeA2_halfFold.cu} CU (${pct(r.probeA2_halfFold.cu)}), ${r.probeA2_halfFold.bytes}B, ${r.probeA2_halfFold.accounts} accts | folds=${r.probeA2_halfFold.folds} active=${r.probeA2_halfFold.active}`);
    if (r.probeB) {
      const pts = r.probeB.points.map((p: any) => `${p.buckets}→${p.cu}`).join(", ");
      console.log(`B  realistic slope          : ${r.probeB.slope.toFixed(1)} CU/bucket; points[${pts}]`);
      console.log(`   extrapolate to 365 active : ≈ ${r.probeB.extrapolate365.toFixed(0)} CU (${pct(r.probeB.extrapolate365)})`);
    }
    if (r.probeC_claim) console.log(`C  claim (matured)          : ${r.probeC_claim.cu} CU (${pct(r.probeC_claim.cu)}), ${r.probeC_claim.bytes}B, ${r.probeC_claim.accounts} accts`);
    const gate = r.probeA_maxActive ? (r.probeA_maxActive.pass ? "PASS" : "FAIL") : "n/a";
    console.log(`\nDENSE-366 GATE (<=1.4M CU): ${gate}  (worst-case ${r.probeA_maxActive?.cu ?? "?"} CU)`);
    console.log("================================================================\n");
  });
});

// chai expect shim (the suite uses chai elsewhere; import here to keep file standalone)
import { expect } from "chai";

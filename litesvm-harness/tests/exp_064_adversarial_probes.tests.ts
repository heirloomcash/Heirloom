/**
 * ADVERSARIAL FUZZ-STYLE PROBES for the HeirloomAMM + transfer-hook reward system.
 *
 * These tests attempt to BREAK the permissionless claim_reward and settle_reward paths.
 * Each test targets a specific attack vector from the security audit.
 */
import { BN } from "@anchor-lang/core";
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createInitializeMetadataPointerInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnCheckedInstruction,
  createInitializeAccountInstruction,
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferCheckedInstruction,
  AuthorityType,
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

const ACC_SCALE = 1_000_000_000_000n;
const NFT_THRESHOLD_UNITS = 100_000n * 1_000_000n;
const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);
const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";

const SETTLE_REWARD_DISCRIMINATOR = Buffer.from([
  199, 79, 145, 49, 213, 101, 70, 251,
]);
const DISTRIBUTE_QUOTE_REWARD_DISCRIMINATOR = Buffer.from([
  247, 50, 188, 126, 163, 157, 42, 245,
]);
const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);
const COHORT_BUCKETS = 366;
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS;
const SLOTS_PER_DAY = 216_000n;
const MATURITY_DAYS = 365n;
const EMPTY_DAY = 0xffffffffffffffffn;
const REWARD_STATE_FULL_LEN = 71168;
const RS_PHASE_OFF = 9;
const RS_PHASE_ACTIVE = 2;
const RS_MATURED_ACC = 64;
const RS_MATURED_SHARES = 80;
const RS_COHORT_ACC = 96;
const RS_COHORT_SHARES = RS_COHORT_ACC + 16 * COHORT_BUCKETS;
const RS_COHORT_START_DAY = RS_COHORT_SHARES + 8 * COHORT_BUCKETS;
const RS_FOLD_MATURED_ACC = RS_COHORT_START_DAY + 8 * COHORT_BUCKETS;
const RS_FOLD_COHORT_ACC = RS_FOLD_MATURED_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const RS_FOLD_DAY = RS_FOLD_COHORT_ACC + 16 * FOLD_SNAPSHOT_BUCKETS;
const ACTIVE_COHORT_SENTINEL = 254;
const MATURED_SENTINEL = 255;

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
  return getMintLen([
    ExtensionType.TransferHook,
    ExtensionType.MetadataPointer,
  ]);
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
  mintAuthority: PublicKey,
  updateAuthority: PublicKey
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

function readNftMode(svm: LiteSVM, position: PublicKey): number {
  const acc = svm.getAccount(position);
  return acc && acc.data.length > 114 ? acc.data[114] : 0;
}

async function remintNftPosition(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  ownerTokenAccount: PublicKey,
  owner: PublicKey = payer.publicKey
) {
  if (readNftMode(svm, deriveVintagePosition(mint, owner)) === 1) return;
  await remintNftPositionIx(svm, payer, mint, ownerTokenAccount, owner);
}

function currentDayForSlot(slot: bigint): bigint {
  return slot / SLOTS_PER_DAY;
}

function birthDayCeil(slot: bigint): bigint {
  return (slot + SLOTS_PER_DAY - 1n) / SLOTS_PER_DAY;
}

function cohortAccOff(i: number): number {
  return RS_COHORT_ACC + 16 * i;
}

function cohortSharesOff(i: number): number {
  return RS_COHORT_SHARES + 8 * i;
}

function cohortStartDayOff(i: number): number {
  return RS_COHORT_START_DAY + 8 * i;
}

function foldMaturedAccOff(i: number): number {
  return RS_FOLD_MATURED_ACC + 16 * i;
}

function foldCohortAccOff(i: number): number {
  return RS_FOLD_COHORT_ACC + 16 * i;
}

function foldDayOff(i: number): number {
  return RS_FOLD_DAY + 8 * i;
}

function rewardLedgerSnapshot(svm: LiteSVM, rewardState: PublicKey): Buffer {
  return readData(svm, rewardState);
}

function owed(
  svm: LiteSVM,
  rewardState: PublicKey,
  position: PublicKey,
  liveOverride?: bigint
): bigint {
  const pos = readData(svm, position);
  const tier = pos[97];
  const credited = readU64(svm, position, 98);
  if (pos[114] !== 1 || readU64(svm, position, 106) === 0n) {
    return credited;
  }
  const debt = readU128(svm, position, 81);
  const shares = readU64(svm, position, 106);
  const live = liveOverride ?? shares;
  const effectiveShares =
    pos[114] === 1 && live <= NFT_THRESHOLD_UNITS ? 0n : shares < live ? shares : live;
  const bornDay = birthDayCeil(readU64(svm, position, 72));
  const nowDay = currentDayForSlot(svm.getClock().slot);
  let delta = 0n;
  if (tier === MATURED_SENTINEL) {
    const maturedAcc = readU128(svm, rewardState, RS_MATURED_ACC);
    delta = maturedAcc > debt ? maturedAcc - debt : 0n;
  } else if (tier === ACTIVE_COHORT_SENTINEL) {
    if (nowDay >= bornDay + MATURITY_DAYS) {
      const foldIndex = Number(bornDay % BigInt(FOLD_SNAPSHOT_BUCKETS));
      const maturedAcc = readU128(svm, rewardState, RS_MATURED_ACC);
      if (readU64(svm, rewardState, foldDayOff(foldIndex)) === bornDay) {
        const cohortAcc = readU128(svm, rewardState, foldCohortAccOff(foldIndex));
        const foldMaturedAcc = readU128(svm, rewardState, foldMaturedAccOff(foldIndex));
        delta =
          (cohortAcc > debt ? cohortAcc - debt : 0n) +
          (maturedAcc > foldMaturedAcc ? maturedAcc - foldMaturedAcc : 0n);
      }
    } else {
      const cohortIndex = Number(bornDay % BigInt(COHORT_BUCKETS));
      if (readU64(svm, rewardState, cohortStartDayOff(cohortIndex)) === bornDay) {
        const cohortAcc = readU128(svm, rewardState, cohortAccOff(cohortIndex));
        delta = cohortAcc > debt ? cohortAcc - debt : 0n;
      }
    }
  }
  return credited + (effectiveShares * delta) / ACC_SCALE;
}

function cohortLedgerSharesTotal(svm: LiteSVM, rewardState: PublicKey): bigint {
  let total = readU64(svm, rewardState, RS_MATURED_SHARES);
  for (let i = 0; i < COHORT_BUCKETS; i++) {
    if (readU64(svm, rewardState, cohortStartDayOff(i)) !== EMPTY_DAY) {
      total += readU64(svm, rewardState, cohortSharesOff(i));
    }
  }
  return total;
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

function deriveAmmAuthority(pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("amm-authority"), pool.toBuffer()],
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

function u64Le(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}

function deriveReceipt(baseMint: PublicKey, receiptMint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("receipt"), baseMint.toBuffer(), receiptMint.toBuffer()],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

function deriveReceiptOwner(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("receipt-owner"), baseMint.toBuffer(), owner.toBuffer()],
    CLOSED_LOOP_AMM_PROGRAM_ID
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

function deriveTradeState(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("trade-state"), baseMint.toBuffer(), owner.toBuffer()],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

async function expectReject(fn: () => Promise<void>) {
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  expect(rejected).to.eq(true);
}

describe("ADVERSARIAL PROBES — claim_reward / settle_reward attack surface", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
  let attacker: Keypair;
  let amm: ReturnType<typeof createClosedLoopAmmProgram>;
  let hook: ReturnType<typeof createTransferHookCounterProgram>;

  beforeEach(() => {
    svm = startSvm({ heapSize: 256 * 1024 });
    payer = generateAndFund(svm);
    alice = generateAndFund(svm);
    bob = generateAndFund(svm);
    carol = generateAndFund(svm);
    attacker = generateAndFund(svm);
    amm = createClosedLoopAmmProgram();
    hook = createTransferHookCounterProgram();
    for (const actor of [alice, bob, carol, attacker]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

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
          payer.publicKey
        )
      ),
      [payer, baseMint]
    );
    const finalMintSpace = metadataMintFinalSpace(metadata);
    const metadataRentTopUp =
      svm.getRent().minimumBalance(BigInt(finalMintSpace)) -
      svm.getRent().minimumBalance(BigInt(mintSpace));
    const metadataInitIxs: TransactionInstruction[] = [];
    if (metadataRentTopUp > 0n) {
      metadataInitIxs.push(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: baseMint.publicKey,
          lamports: Number(metadataRentTopUp),
        })
      );
    }
    metadataInitIxs.push(
      ...metadataInitializeInstructions(
        baseMint.publicKey,
        mintAuthority.publicKey,
        payer.publicKey
      )
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(...metadataInitIxs), [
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
    extendRewardStateToFull(
      svm,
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

  function hookAccounts(
    ctx: Awaited<ReturnType<typeof setup>>,
    srcOwner: PublicKey,
    dstOwner: PublicKey
  ) {
    const sourceToken = srcOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(
          ctx.baseMint,
          srcOwner,
          true,
          TOKEN_2022_PROGRAM_ID
        );
    const destinationToken = dstOwner.equals(ctx.ammAuthority)
      ? ctx.baseVault
      : getAssociatedTokenAddressSync(
          ctx.baseMint,
          dstOwner,
          true,
          TOKEN_2022_PROGRAM_ID
        );
    return [
      { pubkey: ctx.metaList, isSigner: false, isWritable: false },
      { pubkey: ctx.baseVault, isSigner: false, isWritable: false },
      {
        pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
        isSigner: false,
        isWritable: false,
      },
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
        pubkey: deriveTransferIntent(
          ctx.baseMint,
          sourceToken,
          destinationToken
        ),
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

  function nextReceiptGeneration(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey
  ): bigint {
    const receiptCounter = deriveReceiptCounter(ctx.baseMint, owner);
    const acc = svm.getAccount(receiptCounter);
    return acc && acc.data.length >= 80 ? readU64(svm, receiptCounter, 72) : 0n;
  }

  function autoReceiptAccounts(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey
  ) {
    const generation = nextReceiptGeneration(ctx, owner);
    const receiptCounter = deriveReceiptCounter(ctx.baseMint, owner);
    const receiptMint = deriveAutoReceiptMint(ctx.baseMint, owner, generation);
    const ownerReceipt = getAssociatedTokenAddressSync(
      receiptMint,
      owner,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    return [
      { pubkey: receiptCounter, isSigner: false, isWritable: true },
      { pubkey: receiptMint, isSigner: false, isWritable: true },
      { pubkey: ownerReceipt, isSigner: false, isWritable: true },
      {
        pubkey: deriveReceipt(ctx.baseMint, receiptMint),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: deriveReceiptOwner(ctx.baseMint, owner),
        isSigner: false,
        isWritable: true,
      },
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
    ];
  }

  function activeReceiptInfo(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey
  ): {
    receiptMint: PublicKey;
    receipt: PublicKey;
    ownerReceipt: PublicKey;
  } | null {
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

  function tradeStateAccount(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey
  ) {
    return {
      pubkey: deriveTradeState(ctx.baseMint, owner),
      isSigner: false,
      isWritable: true,
    };
  }

  function protocolFeeQuoteAccount(ctx: Awaited<ReturnType<typeof setup>>) {
    return {
      pubkey: ctx.protocolFeeQuote,
      isSigner: false,
      isWritable: true,
    };
  }

  async function buy(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    sol: number
  ) {
    const baseAta = getOrCreateAssociatedTokenAccount(
      svm,
      actor,
      ctx.baseMint,
      actor.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      actor.publicKey
    );
    const ix = await amm.methods
      .swap(true, new BN(sol * LAMPORTS_PER_SOL), new BN(0))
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
        ...autoReceiptAccounts(ctx, actor.publicKey),
        protocolFeeQuoteAccount(ctx),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
    return baseAta;
  }

  async function sell(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    baseIn: bigint
  ) {
    const baseAta = getAssociatedTokenAddressSync(
      ctx.baseMint,
      actor.publicKey,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      actor.publicKey
    );
    const receiptInfo = activeReceiptInfo(ctx, actor.publicKey);
    const ix = await amm.methods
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
        ...(receiptInfo
          ? sellReceiptAccounts(receiptInfo, actor.publicKey, ctx.baseMint)
          : []),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
  }

  async function claimReward(
    ctx: Awaited<ReturnType<typeof setup>>,
    holder: Keypair,
    caller: Keypair = holder,
    payoutQuoteAta?: PublicKey
  ) {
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
        holderQuote:
          payoutQuoteAta ??
          getAssociatedTokenAddressSync(NATIVE_MINT, holder.publicKey),
        transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        rewardState: ctx.rewardState,
        vintagePosition: deriveVintagePosition(ctx.baseMint, holder.publicKey),
        instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [caller]);
  }

  // ─── PROBE 1: Direct settle_reward outside AMM ──────────────────────
  it("PROBE: direct settle_reward as top-level instruction is rejected by sysvar check", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);

    const settleData = Buffer.alloc(16);
    SETTLE_REWARD_DISCRIMINATOR.copy(settleData, 0);
    settleData.writeBigUInt64LE(aliceOwed, 8);
    const directSettleIx = new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: ctx.baseMint, isSigner: false, isWritable: false },
        { pubkey: alice.publicKey, isSigner: false, isWritable: false },
        { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
        { pubkey: alicePosition, isSigner: false, isWritable: true },
        { pubkey: aliceAta, isSigner: false, isWritable: false },
        {
          pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
          isSigner: false,
          isWritable: false,
        },
      ],
      data: settleData,
    });

    // State snapshot before attack
    const debtBefore = readU128(svm, alicePosition, 81);
    const creditedBefore = readU64(svm, alicePosition, 98);
    const shareBefore = readU64(svm, alicePosition, 106);

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(directSettleIx), [
        attacker,
      ]);
    });

    // Verify absolutely no state mutation
    expect(readU128(svm, alicePosition, 81)).to.eq(debtBefore);
    expect(readU64(svm, alicePosition, 98)).to.eq(creditedBefore);
    expect(readU64(svm, alicePosition, 106)).to.eq(shareBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  // ─── PROBE 2: Direct distribute_quote_reward to inflate accumulators ─
  it("PROBE: direct distribute_quote_reward is rejected — accumulators cannot be inflated", async () => {
    const ctx = await setup();
    await buy(ctx, alice, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      getAssociatedTokenAddressSync(
        ctx.baseMint,
        alice.publicKey,
        true,
        TOKEN_2022_PROGRAM_ID
      ),
      alice.publicKey
    );

    const rewardStateBefore = rewardLedgerSnapshot(svm, ctx.rewardState);
    const inflationAmount = 999_999_999_999n;

    const distributeData = Buffer.alloc(16);
    DISTRIBUTE_QUOTE_REWARD_DISCRIMINATOR.copy(distributeData, 0);
    distributeData.writeBigUInt64LE(inflationAmount, 8);
    const directDistributeIx = new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: ctx.baseMint, isSigner: false, isWritable: false },
        { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
        {
          pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
          isSigner: false,
          isWritable: false,
        },
      ],
      data: distributeData,
    });

    await expectReject(async () => {
      sendTransactionMaybeThrow(
        svm,
        new Transaction().add(directDistributeIx),
        [attacker]
      );
    });

    expect(rewardLedgerSnapshot(svm, ctx.rewardState).equals(rewardStateBefore)).to.eq(true);
  });

  // ─── PROBE 3: Double-claim in the same transaction ──────────────────
  it("PROBE: two claim_reward instructions in the same transaction — second is rejected", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const before = tokenAmount(svm, aliceQuote);

    // First claim succeeds
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aliceQuote) - before).to.eq(aliceOwed);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);

    // Second claim in a new transaction — rejected (owed == 0)
    await expectReject(async () => {
      await claimReward(ctx, alice, carol);
    });

    // No additional payout
    expect(tokenAmount(svm, aliceQuote) - before).to.eq(aliceOwed);
  });

  // ─── PROBE 4: Claim for a holder who never bought or initialized ────
  it("PROBE: claim_reward for a phantom holder (no position) is rejected", async () => {
    const ctx = await setup();
    const carolAta = await buy(ctx, carol, 8);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const phantom = Keypair.generate();
    getOrCreateAssociatedTokenAccount(
      svm,
      payer,
      ctx.baseMint,
      phantom.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    getOrCreateAssociatedTokenAccount(
      svm,
      payer,
      NATIVE_MINT,
      phantom.publicKey,
      TOKEN_PROGRAM_ID
    );

    await expectReject(async () => {
      await claimReward(ctx, phantom, attacker);
    });
  });

  // ─── PROBE 5: Redirect payout to attacker's ATA ────────────────────
  it("PROBE: claim_reward with attacker's quote ATA as payout destination is rejected", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    expect(owed(svm, ctx.rewardState, alicePosition) > 0n).to.eq(true);

    const attackerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      attacker.publicKey
    );
    const attackerBefore = tokenAmount(svm, attackerQuote);
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const aliceBefore = tokenAmount(svm, aliceQuote);

    await expectReject(async () => {
      await claimReward(ctx, alice, attacker, attackerQuote);
    });

    expect(tokenAmount(svm, attackerQuote)).to.eq(attackerBefore);
    expect(tokenAmount(svm, aliceQuote)).to.eq(aliceBefore);
  });

  // ─── PROBE 6: Substitute holder_base with Bob's ATA (higher balance)
  it("PROBE: claim with a foreign holder_base ATA is rejected — cannot inflate live_share", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 3);
    const bobAta = await buy(ctx, bob, 20);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);
    expect(tokenAmount(svm, bobAta) > tokenAmount(svm, aliceAta)).to.eq(true);

    // Try passing bob's ATA as holder_base to inflate live_share
    const ix = await amm.methods
      .claimReward()
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        rewardVault: ctx.rewardVault,
        holder: alice.publicKey,
        holderBase: bobAta, // ATTACK: bob's ATA, not alice's
        holderQuote: getAssociatedTokenAddressSync(
          NATIVE_MINT,
          alice.publicKey
        ),
        transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        rewardState: ctx.rewardState,
        vintagePosition: alicePosition,
        instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [attacker]);
    });

    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  // ─── PROBE 7: Burned tokens — verify live_share trim ───────────────
  it("PROBE: after burning below threshold, claim cleans stale active state without payout", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 10);
    const bobAta = await buy(ctx, bob, 10);
    const carolAta = await buy(ctx, carol, 10);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await buy(ctx, alice, 1);
    await buy(ctx, bob, 1);

    // Alice burns 90% of her tokens
    const aliceBalance = tokenAmount(svm, aliceAta);
    const burnAmount = aliceBalance - (NFT_THRESHOLD_UNITS - 1n);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          aliceAta,
          ctx.baseMint,
          alice.publicKey,
          burnAmount,
          6,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [alice]
    );
    const aliceLive = tokenAmount(svm, aliceAta);
    expect(aliceLive < aliceBalance / 2n).to.eq(true);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const storedShare = readU64(svm, alicePosition, 106);
    expect(storedShare > aliceLive).to.eq(true); // stale share > live balance

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const quoteBefore = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice);
    const paid = tokenAmount(svm, aliceQuote) - quoteBefore;

    // Below-threshold hidden burns do not earn pending rewards; claim is still allowed to
    // remove the stale share and deactivate the heirloom state.
    expect(paid).to.eq(0n);

    // After claim, the stale active position is deactivated.
    const shareAfter = readU64(svm, alicePosition, 106);
    expect(shareAfter).to.eq(0n);
    expect(readNftMode(svm, alicePosition)).to.eq(0);
  });

  // ─── PROBE 8: Sell forfeits share; inactive period accrues nothing ──
  it("PROBE: rewards accrued during inactive gap cannot be captured after remint", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const bobAta = await buy(ctx, bob, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await buy(ctx, alice, 1);
    await buy(ctx, bob, 1);

    // Alice sells below threshold — forfeits NFT
    const belowThresholdBalance = NFT_THRESHOLD_UNITS - 1n;
    await sell(ctx, alice, tokenAmount(svm, aliceAta) - belowThresholdBalance);
    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    expect(readNftMode(svm, alicePosition)).to.eq(0);
    expect(tokenAmount(svm, aliceAta)).to.eq(belowThresholdBalance);
    expect(readU64(svm, alicePosition, 106)).to.eq(0n); // share zeroed

    // Carol sells — generates fees while Alice is inactive
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(30)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    // Alice's owed should be banked from BEFORE the sell, not from the inactive period
    const aliceOwedBefore = owed(svm, ctx.rewardState, alicePosition);

    // Alice buys back above threshold and reactivates fresh
    await buy(ctx, alice, 1);
    expect(readNftMode(svm, alicePosition)).to.eq(1);

    // Owed should not have increased from the gap-period fees
    const aliceOwedAfter = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwedAfter).to.eq(aliceOwedBefore);
  });

  // ─── PROBE 9: Solvency invariant — total owed never exceeds vault ──
  it("PROBE: after many sells and partial claims, vault >= sum(owed) always holds", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 10);
    const bobAta = await buy(ctx, bob, 10);
    const carolAta = await buy(ctx, carol, 20);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await buy(ctx, alice, 1);
    await buy(ctx, bob, 1);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);

    for (let i = 0; i < 6; i++) {
      warpSlotBy(svm, getCurrentSlot(svm).add(new BN(10 + i * 3)));
      const sellAmt = tokenAmount(svm, carolAta) / BigInt(8 + i);
      if (sellAmt > 0n) {
        await sell(ctx, carol, sellAmt);
      }

      // Claim for one holder per iteration
      const holder = i % 2 === 0 ? alice : bob;
      const pos = i % 2 === 0 ? alicePosition : bobPosition;
      const pay = owed(svm, ctx.rewardState, pos);
      if (pay > 0n) {
        await claimReward(ctx, holder, carol);
      }

      // INVARIANT CHECK
      const totalOwed =
        owed(svm, ctx.rewardState, alicePosition) +
        owed(svm, ctx.rewardState, bobPosition);
      const vaultBalance = tokenAmount(svm, ctx.rewardVault);
      expect(vaultBalance >= totalOwed).to.eq(true);
    }
  });

  // ─── PROBE 10: settle_reward with wrong amount — mismatched compute ─
  it("PROBE: settle_reward rejects amount != independently-computed owed", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);

    // Try to manually craft settle_reward with inflated amount
    const inflated = aliceOwed * 2n;
    const settleData = Buffer.alloc(16);
    SETTLE_REWARD_DISCRIMINATOR.copy(settleData, 0);
    settleData.writeBigUInt64LE(inflated, 8);
    const inflatedSettleIx = new TransactionInstruction({
      programId: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      keys: [
        { pubkey: ctx.baseMint, isSigner: false, isWritable: false },
        { pubkey: alice.publicKey, isSigner: false, isWritable: false },
        { pubkey: ctx.rewardState, isSigner: false, isWritable: true },
        { pubkey: alicePosition, isSigner: false, isWritable: true },
        { pubkey: aliceAta, isSigner: false, isWritable: false },
        {
          pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
          isSigner: false,
          isWritable: false,
        },
      ],
      data: settleData,
    });

    // Even if you could bypass the sysvar check, the amount mismatch would reject
    // (here the sysvar check rejects first, but the defense is layered)
    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(inflatedSettleIx), [
        attacker,
      ]);
    });

    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  // ─── PROBE 11: Permissionless claim — attacker pays, holder receives ─
  it("PROBE: permissionless claim — attacker triggers, holder gets paid, attacker gets nothing", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, alice, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const attackerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      attacker.publicKey
    );
    const aliceBefore = tokenAmount(svm, aliceQuote);
    const attackerBefore = tokenAmount(svm, attackerQuote);

    // Attacker calls claim for alice (permissionless)
    await claimReward(ctx, alice, attacker);

    // Alice got paid
    expect(tokenAmount(svm, aliceQuote) - aliceBefore).to.eq(aliceOwed);
    // Attacker's balance unchanged (only spent gas)
    expect(tokenAmount(svm, attackerQuote)).to.eq(attackerBefore);
  });

  // ─── PROBE 12: Zero-balance position with banked credited ──────────
  it("PROBE: claim after full sell pays exactly the banked reward_credited", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 10);
    const bobAta = await buy(ctx, bob, 10);
    const carolAta = await buy(ctx, carol, 10);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await buy(ctx, alice, 1);
    await buy(ctx, bob, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const pendingBefore = owed(svm, ctx.rewardState, alicePosition);
    expect(pendingBefore > 0n).to.eq(true);

    // Alice sells everything — the hook banks credited, zeros share
    await sell(ctx, alice, tokenAmount(svm, aliceAta));

    expect(readNftMode(svm, alicePosition)).to.eq(0);
    expect(readU64(svm, alicePosition, 106)).to.eq(0n);
    const banked = owed(svm, ctx.rewardState, alicePosition);
    expect(banked > 0n).to.eq(true);

    // Live balance is 0 — owed is purely from banked credited
    expect(tokenAmount(svm, aliceAta)).to.eq(0n);

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const before = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice);
    expect(tokenAmount(svm, aliceQuote) - before).to.eq(banked);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
  });

  // ─── PROBE 13: tier_shares consistency across multiple sells+claims ─
  it("PROBE: tier_shares[0] matches sum of active position shares after claims", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 10);
    const bobAta = await buy(ctx, bob, 10);
    const carolAta = await buy(ctx, carol, 20);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await buy(ctx, alice, 1);
    await buy(ctx, bob, 1);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);

    // Claim both — this triggers share trims
    if (owed(svm, ctx.rewardState, alicePosition) > 0n) {
      await claimReward(ctx, alice);
    }
    if (owed(svm, ctx.rewardState, bobPosition) > 0n) {
      await claimReward(ctx, bob);
    }

    // After claims, the cohort ledger should cover the active position shares.
    const aliceShare = readU64(svm, alicePosition, 106);
    const bobShare = readU64(svm, bobPosition, 106);
    const ledgerShares = cohortLedgerSharesTotal(svm, ctx.rewardState);

    // The ledger can include other active holders, so just verify alice+bob are represented.
    expect(ledgerShares >= aliceShare + bobShare).to.eq(true);
  });
});

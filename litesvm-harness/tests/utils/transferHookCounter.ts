import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import {
  createTransferHookCounterProgram,
  sendTransactionMaybeThrow,
  TRANSFER_HOOK_COUNTER_PROGRAM_ID,
} from "./closedLoopHarness";

export function deriveExtraAccountMetaList(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("extra-account-metas"), mint.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

export function deriveCounterAccount(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("counter"), mint.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

export function derivePressureAccount(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("pressure"), mint.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

export function deriveVintagePosition(
  mint: PublicKey,
  owner: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("vintage"), mint.toBuffer(), owner.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

// NFT-REWARD-SPEC §1 (#57) — mint the wallet's sticky-origin NFT position. The position PDA is the SAME
// as the legacy vintage position; the ix gates on ownerTokenAccount.amount > mint.supply / 1000 and writes
// the nft_mode flag. Throws (via sendTransactionMaybeThrow) when below the 0.1%-of-supply threshold.
export async function initializeNftPosition(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  ownerTokenAccount: PublicKey,
  owner: PublicKey = payer.publicKey
) {
  const vintagePosition = deriveVintagePosition(mint, owner);
  const rewardState = deriveRewardState(mint);
  const transaction = await createTransferHookCounterProgram()
    .methods.initializeNftPosition()
    .accountsPartial({
      payer: payer.publicKey,
      owner,
      mint,
      rewardState,
      ownerTokenAccount,
      vintagePosition,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  sendTransactionMaybeThrow(svm, transaction, [payer]);
}

// NFT-REWARD-SPEC §2 (#58a) — re-mint a DESTROYED NFT position (a sell cleared nft_mode). `mut` update of
// the existing 115-byte PDA: re-checks ownerTokenAccount.amount > mint.supply / 1000, stamps a FRESH origin
// and re-sets nft_mode. Throws when below threshold, or when the position is active / not a 115-byte NFT.
export async function remintNftPosition(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  ownerTokenAccount: PublicKey,
  owner: PublicKey = payer.publicKey
) {
  const vintagePosition = deriveVintagePosition(mint, owner);
  const rewardState = deriveRewardState(mint);
  const transaction = await createTransferHookCounterProgram()
    .methods.remintNftPosition()
    .accountsPartial({
      owner,
      mint,
      rewardState,
      ownerTokenAccount,
      vintagePosition,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    })
    .transaction();
  sendTransactionMaybeThrow(svm, transaction, [payer]);
}

// #58b (NFT-REWARD-SPEC §3) — create an EMPTY 115-byte host slot so a wallet can RECEIVE an NFT-bound
// atomic co-transfer. No 0.1% threshold; the recipient (owner) SIGNS to opt in. The position starts
// nft_mode=0 and only becomes an active NFT when a co-transfer carries an aged NFT into it.
export async function initializeNftHost(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  owner: Keypair = payer
) {
  const vintagePosition = deriveVintagePosition(mint, owner.publicKey);
  const transaction = await createTransferHookCounterProgram()
    .methods.initializeNftHost()
    .accountsPartial({
      payer: payer.publicKey,
      owner: owner.publicKey,
      mint,
      vintagePosition,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  const signers = owner.publicKey.equals(payer.publicKey)
    ? [payer]
    : [payer, owner];
  sendTransactionMaybeThrow(svm, transaction, signers);
}

export function deriveRewardState(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("reward"), mint.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

export async function initializeRewardState(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey
) {
  const rewardState = deriveRewardState(mint);
  const transaction = await createTransferHookCounterProgram()
    .methods.initializeRewardState()
    .accountsPartial({
      payer: payer.publicKey,
      mint,
      rewardState,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  sendTransactionMaybeThrow(svm, transaction, [payer]);
}

export async function registerRewardPosition(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  owner: Keypair | PublicKey
) {
  const ownerKey = owner instanceof Keypair ? owner.publicKey : owner;
  const counterAccount = deriveCounterAccount(mint);
  const vintagePosition = deriveVintagePosition(mint, ownerKey);
  const transaction = await (createTransferHookCounterProgram() as any)
    .methods.registerRewardPosition()
    .accountsPartial({
      owner: ownerKey,
      mint,
      counterAccount,
      vintagePosition,
    })
    .transaction();
  const signers =
    owner instanceof Keypair && !owner.publicKey.equals(payer.publicKey)
      ? [payer, owner]
      : [payer];
  sendTransactionMaybeThrow(svm, transaction, signers);
}

export function deriveRewardVault(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("reward-vault"), mint.toBuffer()],
    TRANSFER_HOOK_COUNTER_PROGRAM_ID
  );
  return pda;
}

export async function initializeExtraAccountMetaList(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  baseVault: PublicKey = PublicKey.default
) {
  const extraAccountMetaList = deriveExtraAccountMetaList(mint);

  const transaction = await createTransferHookCounterProgram()
    .methods.initializeExtraAccountMetaList(baseVault, SystemProgram.programId)
    .accountsPartial({
      payer: payer.publicKey,
      extraAccountMetaList,
      mint,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .transaction();

  sendTransactionMaybeThrow(svm, transaction, [payer]);
}

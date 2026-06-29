import type { Program } from "@anchor-lang/core";
import * as anchor from "@anchor-lang/core";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createInitializeAccountInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, sendAndConfirmTransaction, Transaction } from "@solana/web3.js";
import { expect } from "chai";
import type { TransferHook } from "../target/types/transfer_hook";

const NFT_MINT_THRESHOLD_UNITS = 100_000_000_000n;
const ACTIVE_COHORT_SENTINEL = 254;
const COHORT_BUCKETS = 366;
const EMPTY_DAY = 0xffff_ffff_ffff_ffffn;
const REWARD_VERSION_OFF = 8;
const REWARD_PHASE_OFF = 9;
const REWARD_MATURED_SHARES_OFF = 80;
const REWARD_COHORT_ACC_OFF = 96;
const REWARD_COHORT_SHARES_OFF = REWARD_COHORT_ACC_OFF + 16 * COHORT_BUCKETS;
const REWARD_COHORT_START_DAY_OFF = REWARD_COHORT_SHARES_OFF + 8 * COHORT_BUCKETS;
const VP_RECORDED_TIER_OFF = 97;
const VP_REWARD_CREDITED_OFF = 98;
const VP_SHARE_AMOUNT_OFF = 106;
const VP_NFT_MODE_OFF = 114;

const u64 = (data: Buffer | Uint8Array, offset: number): bigint => {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return dv.getBigUint64(offset, true);
};

const rewardStatePda = (programId: PublicKey, mint: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([Buffer.from("reward"), mint.toBuffer()], programId)[0];

const vintagePda = (programId: PublicKey, mint: PublicKey, owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([Buffer.from("vintage"), mint.toBuffer(), owner.toBuffer()], programId)[0];

const accounts = <T extends Record<string, unknown>>(value: T): any => value;

describe("cohort reward accounting", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.TransferHook as Program<TransferHook>;
  const wallet = provider.wallet as anchor.Wallet;
  const connection = provider.connection;
  const mint = Keypair.generate();
  const ownerTokenAccount = getAssociatedTokenAddressSync(
    mint.publicKey,
    wallet.publicKey,
    false,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  const rewardState = rewardStatePda(program.programId, mint.publicKey);
  const vintagePosition = vintagePda(program.programId, mint.publicKey, wallet.publicKey);
  const mintedAmount = NFT_MINT_THRESHOLD_UNITS + 1_000_000n;

  it("creates a Token-2022 mint and owner token account", async () => {
    const mintLen = 82;
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey,
        newAccountPubkey: mint.publicKey,
        space: mintLen,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeMintInstruction(mint.publicKey, 6, wallet.publicKey, null, TOKEN_2022_PROGRAM_ID),
      createAssociatedTokenAccountInstruction(
        wallet.publicKey,
        ownerTokenAccount,
        wallet.publicKey,
        mint.publicKey,
        TOKEN_2022_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
      createMintToInstruction(
        mint.publicKey,
        ownerTokenAccount,
        wallet.publicKey,
        mintedAmount,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    await sendAndConfirmTransaction(connection, tx, [wallet.payer, mint]);
  });

  it("initializes and extends packed reward state", async () => {
    await program.methods
      .initializeRewardState()
      .accounts(accounts({
        payer: wallet.publicKey,
        mint: mint.publicKey,
        rewardState,
        systemProgram: SystemProgram.programId,
      }))
      .rpc();

    const info = await connection.getAccountInfo(rewardState);
    expect(info, "reward state account").to.not.equal(null);
    expect(info!.data[REWARD_VERSION_OFF]).to.equal(1);
    expect(info!.data[REWARD_PHASE_OFF]).to.equal(0);

    let extended = info!;
    while (extended.data[REWARD_PHASE_OFF] !== 2) {
      await program.methods
        .extendRewardState()
        .accounts(accounts({
          payer: wallet.publicKey,
          mint: mint.publicKey,
          rewardState,
          systemProgram: SystemProgram.programId,
        }))
        .rpc();
      extended = (await connection.getAccountInfo(rewardState))!;
    }
    expect(extended.data[REWARD_PHASE_OFF]).to.equal(2);
    expect(u64(extended.data, REWARD_MATURED_SHARES_OFF)).to.equal(0n);
    expect(u64(extended.data, REWARD_COHORT_START_DAY_OFF)).to.equal(EMPTY_DAY);
  });

  it("rejects NFT enrollment with a non-canonical owner token account", async () => {
    const rogueOwner = Keypair.generate();
    const rogueOwnerTokenAccount = Keypair.generate();
    const rogueVintagePosition = vintagePda(program.programId, mint.publicKey, rogueOwner.publicKey);
    const tokenAccountLen = 165;
    const lamports = await connection.getMinimumBalanceForRentExemption(tokenAccountLen);
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey,
        newAccountPubkey: rogueOwnerTokenAccount.publicKey,
        space: tokenAccountLen,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(
        rogueOwnerTokenAccount.publicKey,
        mint.publicKey,
        rogueOwner.publicKey,
        TOKEN_2022_PROGRAM_ID,
      ),
      createMintToInstruction(
        mint.publicKey,
        rogueOwnerTokenAccount.publicKey,
        wallet.publicKey,
        mintedAmount,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    await sendAndConfirmTransaction(connection, tx, [wallet.payer, rogueOwnerTokenAccount]);

    let rejected = false;
    try {
      await program.methods
        .initializeNftPosition()
        .accounts(accounts({
          payer: wallet.publicKey,
          owner: rogueOwner.publicKey,
          mint: mint.publicKey,
          rewardState,
          ownerTokenAccount: rogueOwnerTokenAccount.publicKey,
          vintagePosition: rogueVintagePosition,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }))
        .signers([rogueOwner])
        .rpc();
    } catch (error) {
      rejected = true;
      expect(String(error)).to.contain("InvalidRewardState");
    }
    expect(rejected).to.equal(true);
  });

  it("enrolls an NFT position into exactly one cohort bucket", async () => {
    await program.methods
      .initializeNftPosition()
      .accounts(accounts({
        payer: wallet.publicKey,
        owner: wallet.publicKey,
        mint: mint.publicKey,
        rewardState,
        ownerTokenAccount,
        vintagePosition,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }))
      .rpc();

    const [positionInfo, rewardInfo] = await Promise.all([
      connection.getAccountInfo(vintagePosition),
      connection.getAccountInfo(rewardState),
    ]);
    expect(positionInfo, "position account").to.not.equal(null);
    expect(rewardInfo, "reward account").to.not.equal(null);
    expect(positionInfo!.data[VP_RECORDED_TIER_OFF]).to.equal(ACTIVE_COHORT_SENTINEL);
    expect(positionInfo!.data[VP_NFT_MODE_OFF]).to.equal(1);
    expect(u64(positionInfo!.data, VP_REWARD_CREDITED_OFF)).to.equal(0n);
    expect(u64(positionInfo!.data, VP_SHARE_AMOUNT_OFF)).to.equal(mintedAmount);

    let nonEmptyBuckets = 0;
    let totalShares = 0n;
    for (let i = 0; i < COHORT_BUCKETS; i++) {
      const startDay = u64(rewardInfo!.data, REWARD_COHORT_START_DAY_OFF + 8 * i);
      const shares = u64(rewardInfo!.data, REWARD_COHORT_SHARES_OFF + 8 * i);
      if (startDay !== EMPTY_DAY) nonEmptyBuckets += 1;
      totalShares += shares;
    }
    expect(nonEmptyBuckets).to.equal(1);
    expect(totalShares).to.equal(mintedAmount);
  });

  it("allows permissionless graduation check before maturity without changing banked rewards", async () => {
    await program.methods
      .graduatePosition()
      .accounts(accounts({
        mint: mint.publicKey,
        rewardState,
        owner: wallet.publicKey,
        vintagePosition,
        ownerBase: ownerTokenAccount,
      }))
      .rpc();

    const positionInfo = await connection.getAccountInfo(vintagePosition);
    expect(positionInfo, "position account").to.not.equal(null);
    expect(positionInfo!.data[VP_RECORDED_TIER_OFF]).to.equal(ACTIVE_COHORT_SENTINEL);
    expect(u64(positionInfo!.data, VP_REWARD_CREDITED_OFF)).to.equal(0n);
    expect(u64(positionInfo!.data, VP_SHARE_AMOUNT_OFF)).to.equal(mintedAmount);
  });

  it("rejects permissionless graduation with a non-canonical owner base account", async () => {
    const rogueOwnerBase = Keypair.generate();
    const tokenAccountLen = 165;
    const lamports = await connection.getMinimumBalanceForRentExemption(tokenAccountLen);
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: wallet.publicKey,
        newAccountPubkey: rogueOwnerBase.publicKey,
        space: tokenAccountLen,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(
        rogueOwnerBase.publicKey,
        mint.publicKey,
        wallet.publicKey,
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    await sendAndConfirmTransaction(connection, tx, [wallet.payer, rogueOwnerBase]);

    let rejected = false;
    try {
      await program.methods
        .graduatePosition()
        .accounts(accounts({
          mint: mint.publicKey,
          rewardState,
          owner: wallet.publicKey,
          vintagePosition,
          ownerBase: rogueOwnerBase.publicKey,
        }))
        .rpc();
    } catch (error) {
      rejected = true;
      expect(String(error)).to.contain("InvalidRewardState");
    }
    expect(rejected).to.equal(true);
  });
});

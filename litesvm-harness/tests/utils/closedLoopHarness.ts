import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import {
  createAssociatedTokenAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  clusterApiUrl,
  Connection,
  Keypair,
  PublicKey,
  Signer,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { ComputeBudget, FailedTransactionMetadata, LiteSVM, TransactionMetadata } from "litesvm";
import path from "path";
import { TransferHook as TransferHookCounter } from "./idl/transfer_hook_counter";
import TransferHookCounterIDL from "../../idls/transfer_hook_counter.json";
import ClosedLoopAmmIDL from "./idl/closed_loop_amm.json";

export const TRANSFER_HOOK_COUNTER_PROGRAM_ID = new PublicKey(
  "De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r"
);

export const CLOSED_LOOP_AMM_PROGRAM_ID = new PublicKey(
  "CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom"
);

export const CPI_SWAP_ROUTER_PROGRAM_ID = new PublicKey(
  "JTCCEW6d74gXe6JR2YSQHXSykh4PqgXUoeosssr91Lg"
);

export const JUPITER_LIKE_ROUTER_PROGRAM_ID = new PublicKey(
  "BLePUbUNPZjoqiuJ9n1HjV1EGW2JCBnSMpWP4mM82Bia"
);

export function startSvm(opts?: { heapSize?: number; computeUnitLimit?: number }) {
  let svm = new LiteSVM();
  if (opts?.heapSize !== undefined || opts?.computeUnitLimit !== undefined) {
    const cb = new ComputeBudget();
    if (opts?.heapSize !== undefined) cb.heapSize = opts.heapSize;
    // Raising the per-tx CU ceiling lets a probe MEASURE the true cost of an over-budget path
    // (otherwise the run aborts at the 1.4M meter and only reports "exceeded"). Audits compare the
    // measured number back against the real 1.4M mainnet limit.
    if (opts?.computeUnitLimit !== undefined) cb.computeUnitLimit = BigInt(opts.computeUnitLimit);
    svm = svm.withComputeBudget(cb);
  }

  svm.addProgramFromFile(
    TRANSFER_HOOK_COUNTER_PROGRAM_ID,
    path.resolve("./tests/fixtures/transfer_hook_counter.so")
  );
  svm.addProgramFromFile(
    CLOSED_LOOP_AMM_PROGRAM_ID,
    path.resolve("./tests/fixtures/closed_loop_amm.so")
  );
  svm.addProgramFromFile(
    CPI_SWAP_ROUTER_PROGRAM_ID,
    path.resolve("./tests/fixtures/cpi_swap_router.so")
  );
  svm.addProgramFromFile(
    JUPITER_LIKE_ROUTER_PROGRAM_ID,
    path.resolve("./tests/fixtures/jupiter_like_router.so")
  );
  setNativeMint(svm);
  return svm;
}

export function generateAndFund(svm: LiteSVM): Keypair {
  const kp = Keypair.generate();
  svm.airdrop(kp.publicKey, BigInt(10000 * 1_000_000_000));
  return kp;
}

export function createTransferHookCounterProgram() {
  const wallet = new Wallet(Keypair.generate());
  const provider = new AnchorProvider(
    new Connection(clusterApiUrl("devnet")),
    wallet,
    {}
  );
  return new Program<TransferHookCounter>(TransferHookCounterIDL, provider);
}

export function createClosedLoopAmmProgram() {
  const wallet = new Wallet(Keypair.generate());
  const provider = new AnchorProvider(
    new Connection(clusterApiUrl("devnet")),
    wallet,
    {}
  );
  return new Program<any>(ClosedLoopAmmIDL as any, provider);
}

export function sendTransactionMaybeThrow(
  svm: LiteSVM,
  transaction: Transaction,
  signers: Signer[],
  logs = false
) {
  transaction.recentBlockhash = svm.latestBlockhash();
  transaction.sign(...signers);

  const packetBytes = transaction.serialize({
    verifySignatures: false,
    requireAllSignatures: false,
  }).length;
  const accountKeys = transaction.compileMessage().accountKeys.length;
  if (packetBytes > 1232 || accountKeys > 64) {
    throw new Error(
      `Transaction exceeds mainnet limits: ${packetBytes} bytes (max 1232), ${accountKeys} accounts (max 64)`
    );
  }

  const transactionMeta = svm.sendTransaction(transaction);
  svm.expireBlockhash();
  if (transactionMeta instanceof FailedTransactionMetadata) {
    throw Error(transactionMeta.meta().logs().toString());
  }

  const cu = Number((transactionMeta as TransactionMetadata).computeUnitsConsumed());
  if (cu > 1_400_000) {
    throw new Error(`Transaction exceeds the 1.4M compute-unit limit: ${cu}`);
  }
  if (logs) {
    console.log((transactionMeta as TransactionMetadata).logs());
  }
}

export function getCurrentSlot(svm: LiteSVM): BN {
  return new BN(svm.getClock().slot.toString());
}

export function warpSlotBy(svm: LiteSVM, slots: BN) {
  svm.warpToSlot(BigInt(slots.toString()));
}

export function getOrCreateAssociatedTokenAccount(
  svm: LiteSVM,
  payer: Keypair,
  mint: PublicKey,
  owner: PublicKey,
  tokenProgram = TOKEN_PROGRAM_ID
) {
  const ataKey = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
  if (svm.getAccount(ataKey) === null) {
    const createAtaIx = createAssociatedTokenAccountInstruction(
      payer.publicKey,
      ataKey,
      owner,
      mint,
      tokenProgram
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(createAtaIx), [payer]);
  }
  return ataKey;
}

export function wrapSOL(svm: LiteSVM, payer: Keypair, amount: BN) {
  const solAta = getOrCreateAssociatedTokenAccount(
    svm,
    payer,
    NATIVE_MINT,
    payer.publicKey
  );
  sendTransactionMaybeThrow(
    svm,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: solAta,
        lamports: BigInt(amount.toString()),
      }),
      createSyncNativeInstruction(solAta)
    ),
    [payer]
  );
}

function setNativeMint(svm: LiteSVM) {
  svm.setAccount(NATIVE_MINT, {
    data: new Uint8Array([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 1, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0,
    ]),
    executable: false,
    lamports: 1390379946687,
    owner: TOKEN_PROGRAM_ID,
  });
}

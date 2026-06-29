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
  createBurnCheckedInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferCheckedInstruction,
  ExtensionType,
  getAccountLen,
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
import {
  FailedTransactionMetadata,
  LiteSVM,
  TransactionMetadata,
} from "litesvm";
import {
  CLOSED_LOOP_AMM_PROGRAM_ID,
  CPI_SWAP_ROUTER_PROGRAM_ID,
  createClosedLoopAmmProgram,
  createTransferHookCounterProgram,
  generateAndFund,
  getCurrentSlot,
  getOrCreateAssociatedTokenAccount,
  JUPITER_LIKE_ROUTER_PROGRAM_ID,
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
const LIFETIME_EARNED_OFF = 115;
const POOL_MODE_OFF = 9;
const POOL_QUOTE_RESERVE_OFF = 170;
const POOL_BASE_RESERVE_OFF = 178;
const INITIAL_BASE_RESERVE = 100_000_000n * 1_000_000n;
const LAUNCH_CURVE_PRICE_SCALE = 1_000_000_000_000_000_000n;
const LAUNCH_CURVE_START_PRICE_SCALED = 2_000_000_000_000_000n;
const LAUNCH_CURVE_MID_PRICE_SCALED = 10_444_000_000_000_000n;
const LAUNCH_CURVE_END_PRICE_SCALED = 10_444_000_000_000_000n;
const LAUNCH_CURVE_TARGET_SOLD_UNITS = 50_000_000n * 1_000_000n;
const LAUNCH_CURVE_SEGMENT_ONE_UNITS = LAUNCH_CURVE_TARGET_SOLD_UNITS;
const QUOTE_TARGET = 315_861_734_694n;
const NFT_THRESHOLD_UNITS = 100_000n * 1_000_000n;
const BUY_FEE_BPS = 200n;
const BUY_PROTOCOL_FEE_BPS = 50n;
const PROTOCOL_FEE_OWNER = new PublicKey(
  "KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T"
);
const HEIR_METADATA_URI =
  "ipfs://bafkreignoz6crbvel5nlgwz5rfz3wtvp26bfh67kk5e3stc3mxnf7b7j2a";
const TRADE_LAST_ACTIVITY_SLOT_OFF = 72;
const SELL_TAX_FLOOR_BPS = 200n;
const SELL_TAX_DECAY_MAX_BPS = 500n;
const SELL_TAX_DEPTH_MAX_BPS = 500n;
const SELL_TAX_DEPTH_FULL_IMPACT_BPS = 1_000n;
const SELL_TAX_MAX_BPS = 1_000n;
const SELL_TAX_DECAY_SLOTS = 9_000n;
const EXP064_FUZZ_ROUNDS = Number(process.env.EXP064_FUZZ_ROUNDS ?? "16");
const EXP064_FUZZ_SEED_OFFSET = Number(
  process.env.EXP064_FUZZ_SEED_OFFSET ?? "0"
);
const DISTRIBUTE_QUOTE_REWARD_DISCRIMINATOR = Buffer.from([
  247, 50, 188, 126, 163, 157, 42, 245,
]);
const BPF_UPGRADEABLE_LOADER_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);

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
  const instructions = [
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
    instructions.push(
      createUpdateTokenMetadataAuthorityInstruction({
        programId: TOKEN_2022_PROGRAM_ID,
        metadata: mint,
        oldAuthority: updateAuthority,
        newAuthority: null,
      })
    );
  }
  return instructions;
}

function readData(svm: LiteSVM, account: PublicKey): Buffer {
  const acc = svm.getAccount(account);
  if (!acc) throw new Error(`missing account ${account.toBase58()}`);
  return Buffer.from(acc.data);
}

function readU64(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  return readData(svm, account).readBigUInt64LE(offset);
}

function writeU64(
  svm: LiteSVM,
  account: PublicKey,
  offset: number,
  value: bigint
) {
  const acc = svm.getAccount(account);
  if (!acc) throw new Error(`missing account ${account.toBase58()}`);
  const data = Buffer.from(acc.data);
  data.writeBigUInt64LE(value, offset);
  svm.setAccount(account, { ...acc, data });
}

function readU128(svm: LiteSVM, account: PublicKey, offset: number): bigint {
  const buf = readData(svm, account);
  return buf.readBigUInt64LE(offset) + (buf.readBigUInt64LE(offset + 8) << 64n);
}

function tokenAmount(svm: LiteSVM, ata: PublicKey): bigint {
  const acc = svm.getAccount(ata);
  return acc && acc.data.length >= 72 ? readU64(svm, ata, 64) : 0n;
}

function minNftRailPrice(
  svm: LiteSVM,
  pool: PublicKey,
  baseAmount: bigint
): bigint {
  const poolData = readData(svm, pool);
  const mode = poolData[POOL_MODE_OFF];
  if (mode === 0) {
    const baseReserve = readU64(svm, pool, POOL_BASE_RESERVE_OFF);
    return ceilDiv(
      launchCurveQuoteOut(baseAmount, baseReserve) * 8_000n,
      10_000n
    );
  }
  const quoteReserve = readU64(svm, pool, POOL_QUOTE_RESERVE_OFF);
  const baseReserve = readU64(svm, pool, POOL_BASE_RESERVE_OFF);
  return ceilDiv(((baseAmount * quoteReserve) / baseReserve) * 8_000n, 10_000n);
}

function constantProductOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint
): bigint {
  return (reserveOut * amountIn) / (reserveIn + amountIn);
}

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
  const firstUnits =
    capped > LAUNCH_CURVE_SEGMENT_ONE_UNITS
      ? LAUNCH_CURVE_SEGMENT_ONE_UNITS
      : capped;
  let total = trapezoidScaledCost(
    firstUnits,
    LAUNCH_CURVE_START_PRICE_SCALED,
    LAUNCH_CURVE_MID_PRICE_SCALED,
    LAUNCH_CURVE_SEGMENT_ONE_UNITS
  );
  if (capped > LAUNCH_CURVE_SEGMENT_ONE_UNITS) {
    total += trapezoidScaledCost(
      capped - LAUNCH_CURVE_SEGMENT_ONE_UNITS,
      LAUNCH_CURVE_MID_PRICE_SCALED,
      LAUNCH_CURVE_END_PRICE_SCALED,
      LAUNCH_CURVE_TARGET_SOLD_UNITS - LAUNCH_CURVE_SEGMENT_ONE_UNITS
    );
  }
  return total;
}

function launchCurveCost(soldUnits: bigint, deltaUnits: bigint): bigint {
  if (soldUnits + deltaUnits > LAUNCH_CURVE_TARGET_SOLD_UNITS) {
    throw new Error("launch curve allocation exceeded");
  }
  return ceilDiv(
    launchCurveScaledIntegral(soldUnits + deltaUnits) -
      launchCurveScaledIntegral(soldUnits),
    LAUNCH_CURVE_PRICE_SCALE
  );
}

function launchCurveSpotPriceScaled(soldUnits: bigint): bigint {
  const capped =
    soldUnits > LAUNCH_CURVE_TARGET_SOLD_UNITS
      ? LAUNCH_CURVE_TARGET_SOLD_UNITS
      : soldUnits;
  if (capped <= LAUNCH_CURVE_SEGMENT_ONE_UNITS) {
    return (
      LAUNCH_CURVE_START_PRICE_SCALED +
      ((LAUNCH_CURVE_MID_PRICE_SCALED - LAUNCH_CURVE_START_PRICE_SCALED) *
        capped) /
        LAUNCH_CURVE_SEGMENT_ONE_UNITS
    );
  }
  return (
    LAUNCH_CURVE_MID_PRICE_SCALED +
    ((LAUNCH_CURVE_END_PRICE_SCALED - LAUNCH_CURVE_MID_PRICE_SCALED) *
      (capped - LAUNCH_CURVE_SEGMENT_ONE_UNITS)) /
      (LAUNCH_CURVE_TARGET_SOLD_UNITS - LAUNCH_CURVE_SEGMENT_ONE_UNITS)
  );
}

function launchCurveFdvSol(soldUnits: bigint): number {
  return (
    (((Number(launchCurveSpotPriceScaled(soldUnits)) /
      Number(LAUNCH_CURVE_PRICE_SCALE)) *
      1e6) /
      1e9) *
    100_000_000
  );
}

function postGraduationBaseReserveForQuote(quoteReserve: bigint): bigint {
  return (
    (quoteReserve * LAUNCH_CURVE_PRICE_SCALE) / LAUNCH_CURVE_END_PRICE_SCALED
  );
}

function expectedBaseReserveAfterPotentialGraduation(
  modeBefore: number,
  quoteReserveAfter: bigint,
  baseReserveAfter: bigint
): bigint {
  if (
    modeBefore === 0 &&
    INITIAL_BASE_RESERVE - baseReserveAfter >= LAUNCH_CURVE_TARGET_SOLD_UNITS
  ) {
    const postBaseReserve =
      postGraduationBaseReserveForQuote(quoteReserveAfter);
    if (postBaseReserve > 0n && postBaseReserve < baseReserveAfter) {
      return postBaseReserve;
    }
  }
  return baseReserveAfter;
}

function launchCurveQuoteOut(baseIn: bigint, baseReserve: bigint): bigint {
  const soldUnits = INITIAL_BASE_RESERVE - baseReserve;
  return launchCurveCost(soldUnits - baseIn, baseIn);
}

function launchCurveBaseOut(quoteIn: bigint, baseReserve: bigint): bigint {
  const soldUnits = INITIAL_BASE_RESERVE - baseReserve;
  const available = LAUNCH_CURVE_TARGET_SOLD_UNITS - soldUnits;
  let low = 0n;
  let high = baseReserve < available ? baseReserve : available;
  if (quoteIn > launchCurveCost(soldUnits, high)) return 0n;
  while (low < high) {
    const mid = low + (high - low + 1n) / 2n;
    if (launchCurveCost(soldUnits, mid) <= quoteIn) {
      low = mid;
    } else {
      high = mid - 1n;
    }
  }
  return low;
}

function launchCurveBaseOutCapped(
  quoteIn: bigint,
  baseReserve: bigint
): bigint {
  const soldUnits = INITIAL_BASE_RESERVE - baseReserve;
  const available = LAUNCH_CURVE_TARGET_SOLD_UNITS - soldUnits;
  let low = 0n;
  let high = baseReserve < available ? baseReserve : available;
  if (high === 0n) return 0n;
  if (quoteIn >= launchCurveCost(soldUnits, high)) return high;
  while (low < high) {
    const mid = low + (high - low + 1n) / 2n;
    if (launchCurveCost(soldUnits, mid) <= quoteIn) {
      low = mid;
    } else {
      high = mid - 1n;
    }
  }
  return low;
}

function nftSaleBuybackBaseOut(
  svm: LiteSVM,
  pool: PublicKey,
  feeLamports: bigint
): bigint {
  const baseReserve = readU64(svm, pool, POOL_BASE_RESERVE_OFF);
  if (feeLamports === 0n || baseReserve === 0n) return 0n;
  if (readPoolMode(svm, pool) === 0) {
    return launchCurveBaseOutCapped(feeLamports, baseReserve);
  }
  return constantProductOut(
    feeLamports,
    readU64(svm, pool, POOL_QUOTE_RESERVE_OFF),
    baseReserve
  );
}

function maxGrossBuyForNetAtMost(netQuoteIn: bigint): bigint {
  let gross = (netQuoteIn * 10_000n) / 9_800n;
  while (quoteAfterBuyFee(gross) > netQuoteIn) gross -= 1n;
  while (quoteAfterBuyFee(gross + 1n) <= netQuoteIn) gross += 1n;
  return gross;
}

function depthTaxBps(baseIn: bigint, poolBaseReserve: bigint): bigint {
  const denominator = poolBaseReserve + baseIn;
  if (denominator <= 0n) return 0n;
  const depth =
    (SELL_TAX_DEPTH_MAX_BPS * baseIn * 10_000n) /
    (denominator * SELL_TAX_DEPTH_FULL_IMPACT_BPS);
  return depth > SELL_TAX_DEPTH_MAX_BPS ? SELL_TAX_DEPTH_MAX_BPS : depth;
}

function expectedSellOutcome(
  svm: LiteSVM,
  ctx: { baseMint: PublicKey; pool: { publicKey: PublicKey } },
  owner: PublicKey,
  baseIn: bigint,
  baseBefore: bigint
) {
  if (baseBefore <= 0n || baseIn > baseBefore) {
    throw new Error("invalid sell amount");
  }
  const tradeState = deriveTradeState(ctx.baseMint, owner);
  const tradeInfo = svm.getAccount(tradeState);
  const lastActivity =
    tradeInfo && tradeInfo.data.length >= TRADE_LAST_ACTIVITY_SLOT_OFF + 8
      ? readU64(svm, tradeState, TRADE_LAST_ACTIVITY_SLOT_OFF)
      : BigInt(svm.getClock().slot);
  const age = BigInt(svm.getClock().slot) - lastActivity;
  const decayExtra = SELL_TAX_DECAY_MAX_BPS - SELL_TAX_FLOOR_BPS;
  const decayComponent =
    age >= SELL_TAX_DECAY_SLOTS
      ? SELL_TAX_FLOOR_BPS
      : SELL_TAX_FLOOR_BPS +
        (decayExtra * (SELL_TAX_DECAY_SLOTS - age)) / SELL_TAX_DECAY_SLOTS;
  const depthComponent = depthTaxBps(
    baseIn,
    readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)
  );
  const taxBps =
    decayComponent + depthComponent > SELL_TAX_MAX_BPS
      ? SELL_TAX_MAX_BPS
      : decayComponent + depthComponent;
  const totalTaxBase = (baseIn * taxBps) / 10_000n;
  const burnBase = totalTaxBase / 2n;
  const rewardTaxBase = totalTaxBase - burnBase;
  const effectiveBaseIn = baseIn - burnBase;
  const mode = readPoolMode(svm, ctx.pool.publicKey);
  const grossQuoteOut =
    mode === 0
      ? launchCurveQuoteOut(
          effectiveBaseIn,
          readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)
        )
      : constantProductOut(
          effectiveBaseIn,
          readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF),
          readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF)
        );
  const rewardFee =
    effectiveBaseIn === 0n
      ? 0n
      : (grossQuoteOut * rewardTaxBase) / effectiveBaseIn;
  return {
    taxBps,
    totalTaxBase,
    burnBase,
    rewardTaxBase,
    effectiveBaseIn,
    grossQuoteOut,
    rewardFee,
    netQuoteOut: grossQuoteOut - rewardFee,
  };
}

function accountClosed(svm: LiteSVM, account: PublicKey): boolean {
  const acc = svm.getAccount(account);
  return acc == null || BigInt(acc.lamports) === 0n;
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

function readVintageStartSlot(svm: LiteSVM, position: PublicKey): bigint {
  return readU64(svm, position, 72);
}

function readPoolMode(svm: LiteSVM, pool: PublicKey): number {
  return readData(svm, pool)[9];
}

function mintSupply(svm: LiteSVM, mint: PublicKey): bigint {
  return readU64(svm, mint, 36);
}

function currentDayForSlot(slot: bigint): bigint {
  return slot / SLOTS_PER_DAY;
}

function birthDayCeil(slot: bigint): bigint {
  return (slot + SLOTS_PER_DAY - 1n) / SLOTS_PER_DAY;
}

function cohortAccOff(i: number): number {
  return NEW_COHORT_ACC_OFF + 16 * i;
}

function cohortSharesOff(i: number): number {
  return NEW_COHORT_SHARES_OFF + 8 * i;
}

function cohortStartDayOff(i: number): number {
  return NEW_COHORT_START_DAY_OFF + 8 * i;
}

function foldMaturedAccOff(i: number): number {
  return NEW_FOLD_MATURED_ACC_OFF + 16 * i;
}

function foldCohortAccOff(i: number): number {
  return NEW_FOLD_COHORT_ACC_OFF + 16 * i;
}

function foldDayOff(i: number): number {
  return NEW_FOLD_DAY_OFF + 8 * i;
}

function rewardLedgerSnapshot(svm: LiteSVM, rewardState: PublicKey): Buffer {
  return readData(svm, rewardState);
}

function owed(
  svm: LiteSVM,
  rewardState: PublicKey,
  position: PublicKey
): bigint {
  return owedWithLive(svm, rewardState, position, readU64(svm, position, 106));
}

function owedWithLive(
  svm: LiteSVM,
  rewardState: PublicKey,
  position: PublicKey,
  live: bigint
): bigint {
  const pos = readData(svm, position);
  const tier = pos[97];
  const credited = readU64(svm, position, 98);
  if (pos[114] !== 1 || readU64(svm, position, 106) === 0n) {
    return credited;
  }
  const debt = readU128(svm, position, 81);
  const shares = readU64(svm, position, 106);
  const effectiveShares =
    pos[114] === 1 && live <= NFT_THRESHOLD_UNITS
      ? 0n
      : shares < live
      ? shares
      : live;
  const currentSlot = svm.getClock().slot;
  const bornDay = birthDayCeil(readU64(svm, position, 72));
  let delta = 0n;
  if (tier === MATURED_SENTINEL) {
    const maturedAcc = readU128(svm, rewardState, NEW_MATURED_ACC_OFF);
    delta = maturedAcc > debt ? maturedAcc - debt : 0n;
  } else if (tier === ACTIVE_COHORT_SENTINEL) {
    const nowDay = currentDayForSlot(currentSlot);
    if (nowDay >= bornDay + MATURITY_DAYS) {
      const foldIndex = Number(bornDay % BigInt(FOLD_SNAPSHOT_BUCKETS));
      const maturedAcc = readU128(svm, rewardState, NEW_MATURED_ACC_OFF);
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

function lifetimeEarned(svm: LiteSVM, position: PublicKey): bigint {
  return readU64(svm, position, LIFETIME_EARNED_OFF);
}

function tierSharesTotal(svm: LiteSVM, rewardState: PublicKey): bigint {
  return rsCohortSharesTotal(svm, rewardState) + rsMaturedShares(svm, rewardState);
}

function positionShare(svm: LiteSVM, position: PublicKey): bigint {
  const acc = svm.getAccount(position);
  return acc && acc.data.length >= 114 ? readU64(svm, position, 106) : 0n;
}

function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + (rng() % (max - min + 1));
}

function toLamports(value: number | bigint): bigint {
  return typeof value === "bigint"
    ? value
    : BigInt(value) * BigInt(LAMPORTS_PER_SOL);
}

function ceilDiv(num: bigint, denom: bigint): bigint {
  return (num + denom - 1n) / denom;
}

function quoteAfterBuyFee(grossQuote: bigint): bigint {
  return grossQuote - (grossQuote * BUY_FEE_BPS) / 10_000n;
}

function quoteToPoolAfterProtocolFee(grossQuote: bigint): bigint {
  return grossQuote - (grossQuote * BUY_PROTOCOL_FEE_BPS) / 10_000n;
}

function grossQuoteForCurveCost(curveCost: bigint): bigint {
  let low = curveCost;
  let high = ceilDiv(curveCost * 10_000n, 10_000n - BUY_FEE_BPS) + 100n;
  while (quoteAfterBuyFee(high) < curveCost) high *= 2n;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (quoteAfterBuyFee(mid) >= curveCost) {
      high = mid;
    } else {
      low = mid + 1n;
    }
  }
  if (quoteAfterBuyFee(low) !== curveCost) {
    throw new Error("gross quote cannot exactly match curve cost");
  }
  return low;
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

function u64Le(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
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
  generation: bigint = 0n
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

function deriveTradeState(baseMint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("trade-state"), baseMint.toBuffer(), owner.toBuffer()],
    CLOSED_LOOP_AMM_PROGRAM_ID
  )[0];
}

async function expectReject(fn: () => Promise<void>, expectedText?: string) {
  let rejected = false;
  let message = "";
  try {
    await fn();
  } catch (e) {
    rejected = true;
    message = e instanceof Error ? e.message : String(e);
  }
  expect(rejected).to.eq(true);
  if (expectedText) {
    expect(message).to.include(expectedText);
  }
}

// ===========================================================================
// MIGRATION AUDIT (legacy 50-tier -> cohort) helpers. Test-only; no .rs edits.
// ===========================================================================
const REWARD_DISCRIMINATOR = Buffer.from([86, 245, 149, 170, 90, 108, 31, 251]);
const OLD_N_TIERS = 50;
const OLD_ACC_OFF = 40;
const OLD_TIER_SHARES_OFF = OLD_ACC_OFF + 16 * OLD_N_TIERS; // 840
const OLD_VAULT_OFF = OLD_TIER_SHARES_OFF + 8 * OLD_N_TIERS; // 1240
const OLD_BUMP_OFF = OLD_VAULT_OFF + 8; // 1248
const OLD_REWARD_STATE_LEN = OLD_BUMP_OFF + 1; // 1249
const NEW_REWARD_STATE_LEN = 71168;
// New-layout offsets (post-migration cohort state)
const NEW_VERSION_OFF = 8;
const NEW_PHASE_OFF = 9;
const NEW_BUMP_OFF = 10;
const NEW_MINT_OFF = 16;
const NEW_VAULT_OFF = 48;
const NEW_LEGACY_UNMIGRATED_OFF = 56;
const NEW_MATURED_ACC_OFF = 64;
const NEW_MATURED_SHARES_OFF = 80;
const NEW_COHORT_ACC_OFF = 96;
const COHORT_BUCKETS = 366;
const FOLD_SNAPSHOT_BUCKETS = 4 * COHORT_BUCKETS;
const NEW_COHORT_SHARES_OFF = NEW_COHORT_ACC_OFF + 16 * COHORT_BUCKETS; // 5952
const NEW_COHORT_START_DAY_OFF = NEW_COHORT_SHARES_OFF + 8 * COHORT_BUCKETS; // 8880
const NEW_FOLD_MATURED_ACC_OFF = NEW_COHORT_START_DAY_OFF + 8 * COHORT_BUCKETS; // 11808
const NEW_FOLD_COHORT_ACC_OFF = NEW_FOLD_MATURED_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS; // 35232
const NEW_FOLD_DAY_OFF = NEW_FOLD_COHORT_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS; // 58656
const NEW_LEGACY_ACC_OFF = NEW_FOLD_DAY_OFF + 8 * FOLD_SNAPSHOT_BUCKETS; // 70368
const PHASE_MIGRATING = 1;
const PHASE_ACTIVE = 2;
const ACTIVE_COHORT_SENTINEL = 254;
const MATURED_SENTINEL = 255;
const SLOTS_PER_DAY = 216_000n;
const MATURITY_DAYS = 365n;
const EMPTY_DAY = 0xffffffffffffffffn;
const NFT_THRESHOLD = 100_000_000_000n;

function writeU128LE(buf: Buffer, off: number, value: bigint) {
  buf.writeBigUInt64LE(value & 0xffffffffffffffffn, off);
  buf.writeBigUInt64LE(value >> 64n, off + 8);
}
function readU128Buf(buf: Buffer, off: number): bigint {
  return buf.readBigUInt64LE(off) + (buf.readBigUInt64LE(off + 8) << 64n);
}


// Manual Anchor sighash discriminators (IDL is stale; these are sha256("global:<fn>")[..8]).
const EXTEND_REWARD_STATE_DISC = Buffer.from([165, 22, 81, 79, 100, 235, 19, 167]);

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

// Grow a freshly partial-initialized reward state to full ACTIVE (chunked).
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
    if (acc.data.length >= NEW_REWARD_STATE_LEN && acc.data[NEW_PHASE_OFF] === PHASE_ACTIVE) {
      return;
    }
  }
  throw new Error("extend_reward_state did not reach ACTIVE within 16 iterations");
}


function rsMaturedShares(svm: LiteSVM, rewardState: PublicKey): bigint {
  return readU64(svm, rewardState, NEW_MATURED_SHARES_OFF);
}
function rsCohortSharesTotal(svm: LiteSVM, rewardState: PublicKey): bigint {
  let total = 0n;
  for (let i = 0; i < COHORT_BUCKETS; i++) {
    total += readU64(svm, rewardState, NEW_COHORT_SHARES_OFF + 8 * i);
  }
  return total;
}

describe("EXP-064 HeirloomAMM reward mechanics across launch and post-bonding modes", () => {
  let svm: LiteSVM;
  let payer: Keypair;
  let alice: Keypair;
  let bob: Keypair;
  let carol: Keypair;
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
    saleSeller = generateAndFund(svm);
    nftBuyer = generateAndFund(svm);
    amm = createClosedLoopAmmProgram();
    hook = createTransferHookCounterProgram();
    for (const actor of [alice, bob, carol, saleSeller, nftBuyer]) {
      wrapSOL(svm, actor, new BN(700 * LAMPORTS_PER_SOL));
    }
  });

  function sendTransactionWithMetrics(
    transaction: Transaction,
    signers: Keypair[]
  ) {
    transaction.recentBlockhash = svm.latestBlockhash();
    transaction.sign(...signers);
    const packetBytes = transaction.serialize({
      verifySignatures: false,
      requireAllSignatures: false,
    }).length;
    const accountKeys = transaction.compileMessage().accountKeys.length;
    expect(packetBytes).to.be.lte(1232);
    expect(accountKeys).to.be.lte(64);

    const transactionMeta = svm.sendTransaction(transaction);
    svm.expireBlockhash();
    if (transactionMeta instanceof FailedTransactionMetadata) {
      throw Error(transactionMeta.meta().logs().toString());
    }

    const computeUnits = Number(
      (transactionMeta as TransactionMetadata).computeUnitsConsumed()
    );
    expect(computeUnits).to.be.lte(1_400_000);
    return { packetBytes, accountKeys, computeUnits };
  }

  function dustPda(pubkey: PublicKey, lamports = 1) {
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: pubkey,
          lamports,
        })
      ),
      [payer]
    );
  }

  async function setup(
    options: {
      extraBaseOutsideVault?: bigint;
      expectInitializePoolReject?: boolean;
      keepMetadataPointerAuthority?: boolean;
      keepMetadataUpdateAuthority?: boolean;
    } = {}
  ) {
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
    const createMintIx = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: baseMint.publicKey,
      lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
      space: mintSpace,
      programId: TOKEN_2022_PROGRAM_ID,
    });
    const createBaseVaultIx = createAssociatedTokenAccountIdempotentInstruction(
      payer.publicKey,
      baseVault,
      ammAuthority,
      baseMint.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const createQuoteVaultIx =
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        quoteVault,
        ammAuthority,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID
      );
    const createRewardVaultIx = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: rewardVault.publicKey,
      lamports: Number(svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    });
    const initRewardVaultIx = createInitializeAccountInstruction(
      rewardVault.publicKey,
      NATIVE_MINT,
      ammAuthority,
      TOKEN_PROGRAM_ID
    );
    const mintToVaultIx = createMintToInstruction(
      baseMint.publicKey,
      baseVault,
      mintAuthority.publicKey,
      100_000_000_000_000n,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createMintIx,
        ...metadataMintInitInstructions(
          baseMint.publicKey,
          payer.publicKey,
          mintAuthority.publicKey,
          options.keepMetadataPointerAuthority ? payer.publicKey : null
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
        payer.publicKey,
        !options.keepMetadataUpdateAuthority
      )
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(...metadataInitIxs), [
      payer,
      mintAuthority,
    ]);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBaseVaultIx,
        createQuoteVaultIx,
        createRewardVaultIx,
        initRewardVaultIx,
        mintToVaultIx
      ),
      [payer, mintAuthority, rewardVault]
    );

    if ((options.extraBaseOutsideVault ?? 0n) > 0n) {
      const outsideBase = getAssociatedTokenAddressSync(
        baseMint.publicKey,
        payer.publicKey,
        false,
        TOKEN_2022_PROGRAM_ID
      );
      sendTransactionMaybeThrow(
        svm,
        new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(
            payer.publicKey,
            outsideBase,
            payer.publicKey,
            baseMint.publicKey,
            TOKEN_2022_PROGRAM_ID
          ),
          createMintToInstruction(
            baseMint.publicKey,
            outsideBase,
            mintAuthority.publicKey,
            options.extraBaseOutsideVault!,
            [],
            TOKEN_2022_PROGRAM_ID
          )
        ),
        [payer, mintAuthority]
      );
    }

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
    // NEW hook: initialize_reward_state only creates a PARTIAL (phase=UNINITIALIZED)
    // state; it must be grown to full ACTIVE via extend_reward_state before the AMM's
    // validate_reward_state (requires phase==ACTIVE) will accept it at pool init.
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
    if (options.expectInitializePoolReject) {
      await expectReject(async () => {
        sendTransactionMaybeThrow(svm, new Transaction().add(initPoolIx), [
          payer,
          pool,
        ]);
      });
    } else {
      sendTransactionMaybeThrow(svm, new Transaction().add(initPoolIx), [
        payer,
        pool,
      ]);
    }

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
      {
        pubkey: SystemProgram.programId,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
    ];
  }

  function autoReceiptInfo(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey,
    generation: bigint = 0n
  ) {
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
    const extraAccountMetaList = deriveExtraAccountMetaList(receiptMint);
    return {
      receiptCounter,
      receiptMint,
      ownerReceipt,
      receipt,
      ownerReceiptIndex,
      extraAccountMetaList,
      remainingAccounts: [
        { pubkey: receiptCounter, isSigner: false, isWritable: true },
        { pubkey: receiptMint, isSigner: false, isWritable: true },
        { pubkey: ownerReceipt, isSigner: false, isWritable: true },
        { pubkey: receipt, isSigner: false, isWritable: true },
        { pubkey: ownerReceiptIndex, isSigner: false, isWritable: true },
        { pubkey: extraAccountMetaList, isSigner: false, isWritable: true },
        {
          pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
      ],
    };
  }

  function nextReceiptGeneration(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: PublicKey
  ): bigint {
    const receiptCounter = deriveReceiptCounter(ctx.baseMint, owner);
    const acc = svm.getAccount(receiptCounter);
    return acc && acc.data.length >= 80 ? readU64(svm, receiptCounter, 72) : 0n;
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

  // Permissionless O(1) reward claim. `caller` (anyone) signs; the wSOL is always paid to `holder`'s
  // own bound quote ATA. Same outcome the ring's auto-release produced (an idle holder is paid without
  // signing), with no ring, no 32 cap, and no per-swap coupling.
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

  async function buy(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    sol: number | bigint
  ) {
    return (await buyWithAutoReceipt(ctx, actor, sol)).baseAta;
  }

  async function completeLaunchWithAutoReceipt(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair
  ) {
    const baseReserve = readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF);
    const soldUnits = INITIAL_BASE_RESERVE - baseReserve;
    const remaining = LAUNCH_CURVE_TARGET_SOLD_UNITS - soldUnits;
    expect(remaining > 0n).to.eq(true);
    const remainingCost = launchCurveCost(soldUnits, remaining);
    return buyWithAutoReceipt(
      ctx,
      actor,
      grossQuoteForCurveCost(remainingCost)
    );
  }

  async function completeLaunch(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair
  ) {
    return (await completeLaunchWithAutoReceipt(ctx, actor)).baseAta;
  }

  async function buyWithoutAutoReceipt(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    sol: number | bigint
  ) {
    const lamports =
      typeof sol === "bigint" ? sol : BigInt(sol * LAMPORTS_PER_SOL);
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
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
    return baseAta;
  }

  async function buyWithAutoReceipt(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    sol: number | bigint,
    generation?: bigint
  ) {
    const lamports =
      typeof sol === "bigint" ? sol : BigInt(sol * LAMPORTS_PER_SOL);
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
    const receiptInfo = autoReceiptInfo(
      ctx,
      actor.publicKey,
      generation ?? nextReceiptGeneration(ctx, actor.publicKey)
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
    const metrics = sendTransactionWithMetrics(new Transaction().add(ix), [
      actor,
    ]);
    return { baseAta, ...receiptInfo, metrics };
  }

  async function sell(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    baseIn: bigint,
    minimumOut: bigint = 0n,
    includeReceipt: boolean = true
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
    const receiptInfo = includeReceipt
      ? activeReceiptInfo(ctx, actor.publicKey)
      : null;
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

  async function sellWithReceipt(
    ctx: Awaited<ReturnType<typeof setup>>,
    actor: Keypair,
    baseIn: bigint,
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    },
    minimumOut: bigint = 0n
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
        ...sellReceiptAccounts(receiptInfo, actor.publicKey, ctx.baseMint),
        tradeStateAccount(ctx, actor.publicKey),
      ])
      .instruction();
    return sendTransactionWithMetrics(new Transaction().add(ix), [actor]);
  }

  async function routerSell(
    ctx: Awaited<ReturnType<typeof setup>>,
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
    const quoteAta = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      actor.publicKey
    );
    const data = Buffer.alloc(17);
    data[0] = 0;
    data.writeBigUInt64LE(baseIn, 1);
    data.writeBigUInt64LE(minimumOut, 9);
    const ix = new TransactionInstruction({
      programId: CPI_SWAP_ROUTER_PROGRAM_ID,
      keys: [
        {
          pubkey: CLOSED_LOOP_AMM_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
        { pubkey: ctx.pool.publicKey, isSigner: false, isWritable: true },
        { pubkey: ctx.ammAuthority, isSigner: false, isWritable: false },
        { pubkey: actor.publicKey, isSigner: true, isWritable: true },
        { pubkey: ctx.baseMint, isSigner: false, isWritable: true },
        { pubkey: NATIVE_MINT, isSigner: false, isWritable: false },
        { pubkey: ctx.baseVault, isSigner: false, isWritable: true },
        { pubkey: ctx.quoteVault, isSigner: false, isWritable: true },
        { pubkey: ctx.rewardVault, isSigner: false, isWritable: true },
        { pubkey: baseAta, isSigner: false, isWritable: true },
        { pubkey: quoteAta, isSigner: false, isWritable: true },
        { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ...hookAccounts(ctx, actor.publicKey, ctx.ammAuthority),
        tradeStateAccount(ctx, actor.publicKey),
      ],
      data,
    });
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
  }

  async function jupiterLikeRouterSell(
    ctx: Awaited<ReturnType<typeof setup>>,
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
    const quoteAta = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      actor.publicKey
    );
    const data = Buffer.alloc(17);
    data[0] = 0;
    data.writeBigUInt64LE(baseIn, 1);
    data.writeBigUInt64LE(minimumOut, 9);
    const ix = new TransactionInstruction({
      programId: JUPITER_LIKE_ROUTER_PROGRAM_ID,
      keys: [
        {
          pubkey: CPI_SWAP_ROUTER_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
        {
          pubkey: CLOSED_LOOP_AMM_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
        { pubkey: ctx.pool.publicKey, isSigner: false, isWritable: true },
        { pubkey: ctx.ammAuthority, isSigner: false, isWritable: false },
        { pubkey: actor.publicKey, isSigner: true, isWritable: true },
        { pubkey: ctx.baseMint, isSigner: false, isWritable: true },
        { pubkey: NATIVE_MINT, isSigner: false, isWritable: false },
        { pubkey: ctx.baseVault, isSigner: false, isWritable: true },
        { pubkey: ctx.quoteVault, isSigner: false, isWritable: true },
        { pubkey: ctx.rewardVault, isSigner: false, isWritable: true },
        { pubkey: baseAta, isSigner: false, isWritable: true },
        { pubkey: quoteAta, isSigner: false, isWritable: true },
        { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ...hookAccounts(ctx, actor.publicKey, ctx.ammAuthority),
        tradeStateAccount(ctx, actor.publicKey),
      ],
      data,
    });
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [actor]);
  }

  async function createReceiptNft(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: Keypair,
    ownerBase: PublicKey
  ) {
    return (
      activeReceiptInfo(ctx, owner.publicKey) ??
      (await createManualReceiptNft(ctx, owner, ownerBase))
    );
  }

  async function createManualReceiptNft(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: Keypair,
    ownerBase: PublicKey
  ) {
    const receiptMint = Keypair.generate();
    const ownerReceipt = getAssociatedTokenAddressSync(
      receiptMint.publicKey,
      owner.publicKey,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    const mintSpace = getMintLen([ExtensionType.TransferHook]);
    const createMintIx = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: receiptMint.publicKey,
      lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
      space: mintSpace,
      programId: TOKEN_2022_PROGRAM_ID,
    });
    const initHookIx = createInitializeTransferHookInstruction(
      receiptMint.publicKey,
      payer.publicKey,
      TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID
    );
    const initMintIx = createInitializeMint2Instruction(
      receiptMint.publicKey,
      0,
      payer.publicKey,
      null,
      TOKEN_2022_PROGRAM_ID
    );
    const createOwnerAtaIx = createAssociatedTokenAccountIdempotentInstruction(
      payer.publicKey,
      ownerReceipt,
      owner.publicKey,
      receiptMint.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const mintReceiptIx = createMintToInstruction(
      receiptMint.publicKey,
      ownerReceipt,
      payer.publicKey,
      1,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    const revokeMintAuthorityIx = createSetAuthorityInstruction(
      receiptMint.publicKey,
      payer.publicKey,
      AuthorityType.MintTokens,
      null,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createMintIx,
        initHookIx,
        initMintIx,
        createOwnerAtaIx,
        mintReceiptIx,
        revokeMintAuthorityIx
      ),
      [payer, receiptMint]
    );
    const initReceiptMetaIx = await hook.methods
      .initializeExtraAccountMetaList(
        SystemProgram.programId,
        SystemProgram.programId
      )
      .accountsPartial({
        payer: payer.publicKey,
        extraAccountMetaList: deriveExtraAccountMetaList(receiptMint.publicKey),
        mint: receiptMint.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(initReceiptMetaIx), [
      payer,
    ]);
    const revokeHookAuthorityIx = createSetAuthorityInstruction(
      receiptMint.publicKey,
      payer.publicKey,
      AuthorityType.TransferHookProgramId,
      null,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(revokeHookAuthorityIx),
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

  async function initializeReceiptHost(
    ctx: Awaited<ReturnType<typeof setup>>,
    owner: Keypair
  ) {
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
    ctx: Awaited<ReturnType<typeof setup>>,
    seller: Keypair,
    sellerBase: PublicKey,
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    },
    price: number | bigint
  ) {
    const listing = deriveListing(
      ctx.pool.publicKey,
      receiptInfo.receiptMint,
      seller.publicKey
    );
    const ix = await amm.methods
      .createListing(new BN(toLamports(price).toString()))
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

  async function cancelListing(
    ctx: Awaited<ReturnType<typeof setup>>,
    seller: Keypair,
    sellerBase: PublicKey,
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    }
  ) {
    const listing = deriveListing(
      ctx.pool.publicKey,
      receiptInfo.receiptMint,
      seller.publicKey
    );
    const ix = await amm.methods
      .cancelListing()
      .accountsPartial({
        seller: seller.publicKey,
        listing,
        baseMint: ctx.baseMint,
        receiptMint: receiptInfo.receiptMint,
        sellerBase,
        sellerReceipt: receiptInfo.ownerReceipt,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        receiptTokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [seller]);
    return listing;
  }

  async function buyListing(
    ctx: Awaited<ReturnType<typeof setup>>,
    seller: Keypair,
    buyer: Keypair,
    sellerBase: PublicKey,
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    },
    maxPrice: number | bigint = 10
  ) {
    if (!svm.getAccount(deriveVintagePosition(ctx.baseMint, buyer.publicKey))) {
      await initializeNftHost(svm, payer, ctx.baseMint, buyer);
    }
    await initializeReceiptHost(ctx, buyer);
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
    const listing = deriveListing(
      ctx.pool.publicKey,
      receiptInfo.receiptMint,
      seller.publicKey
    );
    const priceLamports = readU64(svm, listing, 232);
    const fee = (priceLamports * 500n) / 10_000n;
    const modeBefore = readPoolMode(svm, ctx.pool.publicKey);
    const buybackBase = nftSaleBuybackBaseOut(svm, ctx.pool.publicKey, fee);
    const quoteVaultBefore = tokenAmount(svm, ctx.quoteVault);
    const baseVaultBefore = tokenAmount(svm, ctx.baseVault);
    const quoteReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF
    );
    const baseReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    const supplyBefore = mintSupply(svm, ctx.baseMint);
    const ix = await amm.methods
      .buyListing(new BN(toLamports(maxPrice).toString()))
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
        sellerQuote: getAssociatedTokenAddressSync(
          NATIVE_MINT,
          seller.publicKey
        ),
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
    expect(tokenAmount(svm, ctx.quoteVault) - quoteVaultBefore).to.eq(fee);
    expect(baseVaultBefore - tokenAmount(svm, ctx.baseVault)).to.eq(
      buybackBase
    );
    const quoteReserveAfter = quoteReserveBefore + fee;
    const baseReserveAfterBuyback = baseReserveBefore - buybackBase;
    expect(readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF)).to.eq(
      quoteReserveAfter
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)).to.eq(
      expectedBaseReserveAfterPotentialGraduation(
        modeBefore,
        quoteReserveAfter,
        baseReserveAfterBuyback
      )
    );
    expect(supplyBefore - mintSupply(svm, ctx.baseMint)).to.eq(buybackBase);
    return { buyerBase, buyerReceipt };
  }

  async function executeNftSale(
    ctx: Awaited<ReturnType<typeof setup>>,
    seller: Keypair,
    buyer: Keypair,
    sale: number | bigint,
    receiptInfo: {
      receiptMint: PublicKey;
      receipt: PublicKey;
      ownerReceipt: PublicKey;
    }
  ) {
    const sellerBase = getAssociatedTokenAddressSync(
      ctx.baseMint,
      seller.publicKey,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const buyerBase = getOrCreateAssociatedTokenAccount(
      svm,
      buyer,
      ctx.baseMint,
      buyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const buyerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      buyer.publicKey
    );
    const sellerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      seller.publicKey
    );
    if (!svm.getAccount(deriveVintagePosition(ctx.baseMint, buyer.publicKey))) {
      await initializeNftHost(svm, payer, ctx.baseMint, buyer);
    }
    await initializeReceiptHost(ctx, buyer);
    const buyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      buyer,
      receiptInfo.receiptMint,
      buyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );

    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      seller.publicKey
    );
    const buyerPosition = deriveVintagePosition(ctx.baseMint, buyer.publicKey);
    const sellerOrigin = readVintageStartSlot(svm, sellerPosition);
    const sellerBalance = tokenAmount(svm, sellerBase);
    const buyerBalanceBefore = tokenAmount(svm, buyerBase);
    const quoteVaultBefore = tokenAmount(svm, ctx.quoteVault);
    const baseVaultBefore = tokenAmount(svm, ctx.baseVault);
    const quoteReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF
    );
    const baseReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    const supplyBefore = mintSupply(svm, ctx.baseMint);
    const sellerQuoteBefore = tokenAmount(svm, sellerQuote);
    const saleLamports = toLamports(sale);
    const fee = (saleLamports * 500n) / 10_000n;
    const modeBefore = readPoolMode(svm, ctx.pool.publicKey);
    const buybackBase = nftSaleBuybackBaseOut(svm, ctx.pool.publicKey, fee);

    const ix = await amm.methods
      .executeNftSale(new BN(saleLamports.toString()))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        buyer: buyer.publicKey,
        seller: seller.publicKey,
        baseMint: ctx.baseMint,
        receiptMint: receiptInfo.receiptMint,
        receipt: receiptInfo.receipt,
        sellerReceiptIndex: deriveReceiptOwner(ctx.baseMint, seller.publicKey),
        buyerReceiptIndex: deriveReceiptOwner(ctx.baseMint, buyer.publicKey),
        quoteVault: ctx.quoteVault,
        buyerBase,
        sellerBase,
        buyerQuote,
        sellerQuote,
        sellerReceipt: receiptInfo.ownerReceipt,
        buyerReceipt,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        ammAuthority: ctx.ammAuthority,
      })
      .remainingAccounts([
        ...receiptHookAccounts(receiptInfo.receiptMint),
        ...hookAccounts(ctx, seller.publicKey, buyer.publicKey),
        tradeStateAccount(ctx, buyer.publicKey),
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ])
      .instruction();
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [buyer, seller]);

    expect(tokenAmount(svm, sellerBase)).to.eq(0n);
    expect(tokenAmount(svm, buyerBase)).to.eq(
      buyerBalanceBefore + sellerBalance
    );
    expect(tokenAmount(svm, receiptInfo.ownerReceipt)).to.eq(0n);
    expect(tokenAmount(svm, buyerReceipt)).to.eq(1n);
    expect(tokenAmount(svm, ctx.quoteVault) - quoteVaultBefore).to.eq(fee);
    expect(baseVaultBefore - tokenAmount(svm, ctx.baseVault)).to.eq(
      buybackBase
    );
    const quoteReserveAfter = quoteReserveBefore + fee;
    const baseReserveAfterBuyback = baseReserveBefore - buybackBase;
    expect(readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF)).to.eq(
      quoteReserveAfter
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)).to.eq(
      expectedBaseReserveAfterPotentialGraduation(
        modeBefore,
        quoteReserveAfter,
        baseReserveAfterBuyback
      )
    );
    expect(supplyBefore - mintSupply(svm, ctx.baseMint)).to.eq(buybackBase);
    expect(tokenAmount(svm, sellerQuote) - sellerQuoteBefore).to.eq(
      saleLamports - fee
    );
    expect(readNftMode(svm, sellerPosition)).to.eq(0);
    expect(readNftMode(svm, buyerPosition)).to.eq(1);
    expect(readVintageStartSlot(svm, buyerPosition)).to.eq(sellerOrigin);
    return { buyerBase, buyerReceipt };
  }

  async function exerciseMode(label: "launch" | "post") {
    const ctx = await setup();
    if (label === "post") {
      await completeLaunch(ctx, alice);
      expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    }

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

    const saleSellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      saleSellerAta,
      saleSeller.publicKey
    );
    const saleReceipt = await createReceiptNft(ctx, saleSeller, saleSellerAta);
    await buy(ctx, saleSeller, 1);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    const saleToBuyer = await executeNftSale(
      ctx,
      saleSeller,
      nftBuyer,
      10,
      saleReceipt
    );
    await executeNftSale(ctx, nftBuyer, saleSeller, 12, {
      ...saleReceipt,
      ownerReceipt: saleToBuyer.buyerReceipt,
    });

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    const carolSell = tokenAmount(svm, carolAta) / 5n;
    await sell(ctx, carol, carolSell);
    expect(tokenAmount(svm, ctx.rewardVault) > 0n).to.eq(true);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    // Both aged holders accrued from carol's sell; nobody is paid until a claim (no auto-release).
    const aliceOwedBefore = owed(svm, ctx.rewardState, alicePosition);
    const bobOwedBefore = owed(svm, ctx.rewardState, bobPosition);
    expect(aliceOwedBefore > 0n).to.eq(true);
    expect(bobOwedBefore > 0n).to.eq(true);

    // Permissionless claim: carol pays alice's owed into ALICE's own ATA; alice never signs.
    const aliceBefore = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aliceQuote) - aliceBefore).to.eq(aliceOwedBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);

    // Holder self-claim.
    const bobQuote = getAssociatedTokenAddressSync(NATIVE_MINT, bob.publicKey);
    const bobBefore = tokenAmount(svm, bobQuote);
    await claimReward(ctx, bob);
    expect(tokenAmount(svm, bobQuote) - bobBefore).to.eq(bobOwedBefore);
    expect(owed(svm, ctx.rewardState, bobPosition)).to.eq(0n);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 8n, 0n);
    expect(
      tokenAmount(svm, ctx.rewardVault) >=
        owed(svm, ctx.rewardState, alicePosition)
    ).to.eq(true);
  }

  async function exerciseFuzzMode(label: "launch" | "post") {
    const ctx = await setup();
    if (label === "post") {
      await completeLaunch(ctx, carol);
      expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    }

    const aliceAta = await buy(ctx, alice, 8);
    const bobAta = await buy(ctx, bob, 9);
    const carolAta = await buy(ctx, carol, 10);
    const sellerAta = await buy(ctx, saleSeller, 8);
    for (const [actor, ata] of [
      [alice, aliceAta],
      [bob, bobAta],
      [saleSeller, sellerAta],
    ] as [Keypair, PublicKey][]) {
      await remintNftPosition(svm, actor, ctx.baseMint, ata, actor.publicKey);
      await buy(ctx, actor, 1);
    }
    const saleReceipt = await createReceiptNft(ctx, saleSeller, sellerAta);

    const saleBuyerAta = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      ctx.baseMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    await initializeNftHost(svm, payer, ctx.baseMint, nftBuyer);
    await initializeReceiptHost(ctx, nftBuyer);
    const buyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      saleReceipt.receiptMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    await expectReject(async () => {
      const ix = await amm.methods
        .executeNftSale(new BN(10 * LAMPORTS_PER_SOL))
        .accountsPartial({
          pool: ctx.pool.publicKey,
          buyer: nftBuyer.publicKey,
          seller: saleSeller.publicKey,
          baseMint: ctx.baseMint,
          receiptMint: saleReceipt.receiptMint,
          receipt: saleReceipt.receipt,
          sellerReceiptIndex: deriveReceiptOwner(
            ctx.baseMint,
            saleSeller.publicKey
          ),
          buyerReceiptIndex: deriveReceiptOwner(
            ctx.baseMint,
            nftBuyer.publicKey
          ),
          quoteVault: ctx.quoteVault,
          buyerBase: aliceAta,
          sellerBase: sellerAta,
          buyerQuote: getAssociatedTokenAddressSync(
            NATIVE_MINT,
            nftBuyer.publicKey
          ),
          sellerQuote: getAssociatedTokenAddressSync(
            NATIVE_MINT,
            saleSeller.publicKey
          ),
          sellerReceipt: saleReceipt.ownerReceipt,
          buyerReceipt,
          baseTokenProgram: TOKEN_2022_PROGRAM_ID,
          ammAuthority: ctx.ammAuthority,
        })
        .remainingAccounts([
          ...receiptHookAccounts(saleReceipt.receiptMint),
          ...hookAccounts(ctx, saleSeller.publicKey, alice.publicKey),
          tradeStateAccount(ctx, nftBuyer.publicKey),
          {
            pubkey: SystemProgram.programId,
            isSigner: false,
            isWritable: false,
          },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ])
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [
        nftBuyer,
        saleSeller,
      ]);
    });
    const firstSale = await executeNftSale(
      ctx,
      saleSeller,
      nftBuyer,
      10,
      saleReceipt
    );
    expect(tokenAmount(svm, saleBuyerAta) > 0n).to.eq(true);
    let receiptSeller = nftBuyer;
    let receiptBuyer = saleSeller;
    let receiptOwnerAccount = firstSale.buyerReceipt;

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const carolPosition = deriveVintagePosition(ctx.baseMint, carol.publicKey);
    const saleSellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const nftBuyerPosition = deriveVintagePosition(
      ctx.baseMint,
      nftBuyer.publicKey
    );
    const claimPositions = [
      [alice, aliceAta, alicePosition],
      [bob, bobAta, bobPosition],
      [carol, carolAta, carolPosition],
      [saleSeller, sellerAta, saleSellerPosition],
      [nftBuyer, saleBuyerAta, nftBuyerPosition],
    ] as [Keypair, PublicKey, PublicKey][];
    const trackedPositions = claimPositions.map(([, , position]) => position);
    const rng = seededRng(
      (label === "launch" ? 0x6401 : 0x6402) ^ EXP064_FUZZ_SEED_OFFSET
    );

    for (let i = 0; i < EXP064_FUZZ_ROUNDS; i++) {
      warpSlotBy(svm, getCurrentSlot(svm).add(new BN(randInt(rng, 5, 40))));
      const sellAmount =
        tokenAmount(svm, carolAta) / BigInt(randInt(rng, 5, 11));
      let floorLoweredThisSlot = false;
      if (sellAmount > 0n) {
        await sell(ctx, carol, sellAmount, 0n);
        floorLoweredThisSlot = label === "post";
      }
      if (randInt(rng, 0, 2) === 0) {
        await buy(ctx, carol, randInt(rng, 1, 2));
      }
      if (floorLoweredThisSlot) {
        warpSlotBy(svm, getCurrentSlot(svm).add(new BN(1)));
      }
      const resaleBase = getAssociatedTokenAddressSync(
        ctx.baseMint,
        receiptSeller.publicKey,
        true,
        TOKEN_2022_PROGRAM_ID
      );
      const resaleFloor = minNftRailPrice(
        svm,
        ctx.pool.publicKey,
        tokenAmount(svm, resaleBase)
      );
      const resale = await executeNftSale(
        ctx,
        receiptSeller,
        receiptBuyer,
        resaleFloor + BigInt(randInt(rng, 1, 3)) * BigInt(LAMPORTS_PER_SOL),
        {
          ...saleReceipt,
          ownerReceipt: receiptOwnerAccount,
        }
      );
      receiptOwnerAccount = resale.buyerReceipt;
      [receiptSeller, receiptBuyer] = [receiptBuyer, receiptSeller];

      const head = claimPositions[randInt(rng, 0, claimPositions.length - 1)];
      const pay = owed(svm, ctx.rewardState, head[2]);
      await buy(ctx, carol, randInt(rng, 1, 2));
      if (pay > 0n) {
        const quoteAta = getAssociatedTokenAddressSync(
          NATIVE_MINT,
          head[0].publicKey
        );
        const before = tokenAmount(svm, quoteAta);
        await claimReward(ctx, head[0], carol);
        expect(tokenAmount(svm, quoteAta) - before).to.eq(pay);
        expect(owed(svm, ctx.rewardState, head[2])).to.eq(0n);
      }

      const totalOwed = trackedPositions.reduce(
        (sum, position) => sum + owed(svm, ctx.rewardState, position),
        0n
      );
      const totalShares = trackedPositions.reduce(
        (sum, position) => sum + positionShare(svm, position),
        0n
      );
      expect(tokenAmount(svm, ctx.rewardVault) >= totalOwed).to.eq(true);
      expect(totalShares).to.eq(tierSharesTotal(svm, ctx.rewardState));
      expect(tokenAmount(svm, ctx.quoteVault) > 0n).to.eq(true);
    }
  }

  it("works in launch/bonding-curve mode", async () => {
    await exerciseMode("launch");
  });

  it("works after internal graduation", async () => {
    await exerciseMode("post");
  });

  it("fuzzes mixed mechanics in launch/bonding-curve mode", async () => {
    await exerciseFuzzMode("launch");
  });

  it("fuzzes mixed mechanics after internal graduation", async () => {
    await exerciseFuzzMode("post");
  });

  it("rejects duplicate receipts and keeps a partial-sell receipt sellable with fresh age", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);

    await expectReject(async () => {
      await createManualReceiptNft(ctx, saleSeller, sellerAta);
    });

    const sellerReceiptBefore = tokenAmount(svm, receipt.ownerReceipt);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const originBeforeSell = readVintageStartSlot(svm, sellerPosition);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, saleSeller, tokenAmount(svm, sellerAta) / 100n, 0n);
    const originAfterSell = readVintageStartSlot(svm, sellerPosition);
    expect(readNftMode(svm, sellerPosition)).to.eq(1);
    expect(positionShare(svm, sellerPosition)).to.eq(
      tokenAmount(svm, sellerAta)
    );
    expect(originAfterSell > originBeforeSell).to.eq(true);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(sellerReceiptBefore);

    await executeNftSale(ctx, saleSeller, nftBuyer, 10, receipt);

    const buyerPosition = deriveVintagePosition(
      ctx.baseMint,
      nftBuyer.publicKey
    );
    expect(readVintageStartSlot(svm, buyerPosition)).to.eq(originAfterSell);
  });

  it("auto-mints a wallet-visible receipt NFT inside a threshold-crossing buy", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 3);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);

    expect(tokenAmount(svm, created.baseAta) > NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readNftMode(svm, bobPosition)).to.eq(1);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, created.receiptCounter, 72)).to.eq(1n);
    expect(readData(svm, created.receipt)[104]).to.eq(1);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(1);
    expect(
      readData(svm, created.ownerReceiptIndex)
        .subarray(72, 104)
        .equals(created.receiptMint.toBuffer())
    ).to.eq(true);
    expect(created.metrics.packetBytes).to.be.lte(1232);
    expect(created.metrics.accountKeys).to.be.lte(64);
    expect(created.metrics.computeUnits).to.be.lte(1_400_000);

    const directBuyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      created.receiptMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    await expectReject(async () => {
      const ix = createTransferCheckedInstruction(
        created.ownerReceipt,
        created.receiptMint,
        directBuyerReceipt,
        bob.publicKey,
        1,
        0,
        [],
        TOKEN_2022_PROGRAM_ID
      );
      ix.keys.push(...receiptHookAccounts(created.receiptMint));
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [bob]);
    });
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
    expect(tokenAmount(svm, directBuyerReceipt)).to.eq(0n);

    const listing = await createListing(ctx, bob, created.baseAta, created, 10);
    expect(accountClosed(svm, listing)).to.eq(false);
  });

  it("routes 0.5% of buy input to the protocol fee wallet and leaves 1.5% in LP", async () => {
    const ctx = await setup();
    const quoteIn = 2n * BigInt(LAMPORTS_PER_SOL);
    const totalFee = (quoteIn * BUY_FEE_BPS) / 10_000n;
    const protocolFee = (quoteIn * BUY_PROTOCOL_FEE_BPS) / 10_000n;
    const quoteAfterFee = quoteIn - totalFee;
    const expectedBaseOut = launchCurveBaseOut(
      quoteAfterFee,
      readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)
    );
    const quoteVaultBefore = tokenAmount(svm, ctx.quoteVault);
    const protocolBefore = tokenAmount(svm, ctx.protocolFeeQuote);
    const quoteReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF
    );

    const created = await buyWithAutoReceipt(ctx, bob, quoteIn);

    expect(tokenAmount(svm, created.baseAta)).to.eq(expectedBaseOut);
    expect(tokenAmount(svm, ctx.protocolFeeQuote) - protocolBefore).to.eq(
      protocolFee
    );
    expect(tokenAmount(svm, ctx.quoteVault) - quoteVaultBefore).to.eq(
      quoteIn - protocolFee
    );
    expect(
      readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF) -
        quoteReserveBefore
    ).to.eq(quoteIn - protocolFee);
  });

  it("AUDIT FIX: threshold-crossing buys reject malformed hook account tails", async () => {
    const ctx = await setup();
    const baseAta = getOrCreateAssociatedTokenAccount(
      svm,
      bob,
      ctx.baseMint,
      bob.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, bob.publicKey);
    const receiptInfo = autoReceiptInfo(ctx, bob.publicKey);
    const malformedHook = hookAccounts(ctx, ctx.ammAuthority, bob.publicKey);
    malformedHook[4] = {
      pubkey: ctx.rewardState,
      isSigner: false,
      isWritable: true,
    };

    await expectReject(async () => {
      const ix = await amm.methods
        .swap(true, new BN(3 * LAMPORTS_PER_SOL), new BN(0))
        .accountsPartial({
          pool: ctx.pool.publicKey,
          ammAuthority: ctx.ammAuthority,
          user: bob.publicKey,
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
          ...malformedHook,
          ...receiptInfo.remainingAccounts,
          protocolFeeQuoteAccount(ctx),
          tradeStateAccount(ctx, bob.publicKey),
        ])
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [bob]);
    });

    expect(tokenAmount(svm, baseAta)).to.eq(0n);
    expect(accountClosed(svm, receiptInfo.receiptMint)).to.eq(true);
  });

  it("AUDIT FIX: sells reject malformed hook account tails before receipt decisions", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 8);
    const quoteAta = getAssociatedTokenAddressSync(NATIVE_MINT, bob.publicKey);
    const sellAmount = tokenAmount(svm, created.baseAta) / 5n;
    const malformedHook = hookAccounts(ctx, bob.publicKey, ctx.ammAuthority);
    malformedHook[3] = {
      pubkey: ctx.rewardState,
      isSigner: false,
      isWritable: true,
    };
    const quoteBefore = tokenAmount(svm, quoteAta);

    await expectReject(async () => {
      const ix = await amm.methods
        .swap(false, new BN(sellAmount.toString()), new BN(0))
        .accountsPartial({
          pool: ctx.pool.publicKey,
          ammAuthority: ctx.ammAuthority,
          user: bob.publicKey,
          baseMint: ctx.baseMint,
          quoteMint: NATIVE_MINT,
          baseVault: ctx.baseVault,
          quoteVault: ctx.quoteVault,
          rewardVault: ctx.rewardVault,
          userBase: created.baseAta,
          userQuote: quoteAta,
          baseTokenProgram: TOKEN_2022_PROGRAM_ID,
          quoteTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .remainingAccounts([
          ...malformedHook,
          ...sellReceiptAccounts(created, bob.publicKey, ctx.baseMint),
          tradeStateAccount(ctx, bob.publicKey),
        ])
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [bob]);
    });

    expect(tokenAmount(svm, created.baseAta) > NFT_THRESHOLD_UNITS).to.eq(true);
    expect(tokenAmount(svm, quoteAta)).to.eq(quoteBefore);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
  });

  it("does not mint a receipt below threshold, then mints one on the crossing buy", async () => {
    const ctx = await setup();
    const baseAta = (await buyWithAutoReceipt(ctx, bob, 0.1)).baseAta;
    const first = autoReceiptInfo(ctx, bob.publicKey);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);

    expect(tokenAmount(svm, baseAta) < NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readNftMode(svm, bobPosition)).to.eq(0);
    expect(accountClosed(svm, first.receiptCounter)).to.eq(true);
    expect(accountClosed(svm, first.receiptMint)).to.eq(true);
    expect(tokenAmount(svm, first.ownerReceipt)).to.eq(0n);

    await expectReject(async () => {
      await buyWithoutAutoReceipt(ctx, bob, 0.2);
    });
    expect(tokenAmount(svm, baseAta) < NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readNftMode(svm, bobPosition)).to.eq(0);
    expect(tokenAmount(svm, first.ownerReceipt)).to.eq(0n);

    const second = await buyWithAutoReceipt(ctx, bob, 0.2);
    expect(second.receiptMint.equals(first.receiptMint)).to.eq(true);
    expect(tokenAmount(svm, second.baseAta) > NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readNftMode(svm, bobPosition)).to.eq(1);
    expect(tokenAmount(svm, second.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, second.receiptCounter, 72)).to.eq(1n);
  });

  it("applies short-term sell tax separately from sticky heirloom age", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 1);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const tradeState = deriveTradeState(ctx.baseMint, bob.publicKey);
    const heirloomOrigin = readVintageStartSlot(svm, bobPosition);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(100)));
    await buyWithAutoReceipt(ctx, bob, 0.1);
    expect(readVintageStartSlot(svm, bobPosition)).to.eq(heirloomOrigin);
    const addBuyTradeSlot = readU64(
      svm,
      tradeState,
      TRADE_LAST_ACTIVITY_SLOT_OFF
    );
    expect(addBuyTradeSlot).to.eq(BigInt(svm.getClock().slot));

    const balanceBefore = tokenAmount(svm, created.baseAta);
    const poolBaseReserve = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    const smallSell = balanceBefore / 20n;
    const immediate = expectedSellOutcome(
      svm,
      ctx,
      bob.publicKey,
      smallSell,
      balanceBefore
    );
    const fullExit = expectedSellOutcome(
      svm,
      ctx,
      bob.publicKey,
      balanceBefore,
      balanceBefore
    );
    expect(fullExit.taxBps).to.eq(
      SELL_TAX_DECAY_MAX_BPS + depthTaxBps(balanceBefore, poolBaseReserve)
    );
    expect(fullExit.taxBps < SELL_TAX_MAX_BPS).to.eq(true);

    warpSlotBy(
      svm,
      getCurrentSlot(svm).add(new BN(SELL_TAX_DECAY_SLOTS.toString()))
    );
    const decayed = expectedSellOutcome(
      svm,
      ctx,
      bob.publicKey,
      smallSell,
      balanceBefore
    );
    expect(immediate.taxBps > decayed.taxBps).to.eq(true);
    expect(decayed.taxBps).to.eq(
      SELL_TAX_FLOOR_BPS + depthTaxBps(smallSell, poolBaseReserve)
    );

    const rewardBefore = tokenAmount(svm, ctx.rewardVault);
    const baseReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    await sell(ctx, bob, smallSell, decayed.netQuoteOut);
    expect(tokenAmount(svm, ctx.rewardVault) - rewardBefore).to.eq(
      decayed.rewardFee
    );
    expect(
      readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF) -
        baseReserveBefore
    ).to.eq(decayed.effectiveBaseIn);
    expect(readVintageStartSlot(svm, bobPosition) > heirloomOrigin).to.eq(true);
    expect(readU64(svm, tradeState, TRADE_LAST_ACTIVITY_SLOT_OFF)).to.eq(
      BigInt(svm.getClock().slot)
    );
  });

  it("caps depth tax at 5% once a sell reaches 10% LP price impact", async () => {
    const ctx = await setup();
    const created = await completeLaunchWithAutoReceipt(ctx, bob);
    const balanceBefore = tokenAmount(svm, created.baseAta);
    const poolBaseReserve = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    const capSell = (poolBaseReserve + 8n) / 9n;
    expect(capSell < balanceBefore).to.eq(true);

    warpSlotBy(
      svm,
      getCurrentSlot(svm).add(new BN(SELL_TAX_DECAY_SLOTS.toString()))
    );
    const expected = expectedSellOutcome(
      svm,
      ctx,
      bob.publicKey,
      capSell,
      balanceBefore
    );
    expect(depthTaxBps(capSell, poolBaseReserve)).to.eq(SELL_TAX_DEPTH_MAX_BPS);
    expect(expected.taxBps).to.eq(SELL_TAX_FLOOR_BPS + SELL_TAX_DEPTH_MAX_BPS);

    const metrics = await sellWithReceipt(
      ctx,
      bob,
      capSell,
      created,
      expected.netQuoteOut
    );
    expect(metrics.packetBytes).to.be.lte(1232);
    expect(metrics.accountKeys).to.be.lte(64);
    expect(metrics.computeUnits).to.be.lte(1_400_000);
  });

  it("NFT sale acquisition resets the short-term sell-tax clock while carrying heirloom age", async () => {
    const ctx = await setup();
    const seller = await buyWithAutoReceipt(ctx, saleSeller, 1);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const sellerOrigin = readVintageStartSlot(svm, sellerPosition);

    await buyWithAutoReceipt(ctx, bob, 0.1);
    const buyerTradeState = deriveTradeState(ctx.baseMint, bob.publicKey);
    const buyerTradeBefore = readU64(
      svm,
      buyerTradeState,
      TRADE_LAST_ACTIVITY_SLOT_OFF
    );
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(200)));

    const sold = await executeNftSale(ctx, saleSeller, bob, 10, seller);
    const buyerPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    expect(readVintageStartSlot(svm, buyerPosition)).to.eq(sellerOrigin);
    expect(tokenAmount(svm, sold.buyerReceipt)).to.eq(1n);
    expect(readU64(svm, buyerTradeState, TRADE_LAST_ACTIVITY_SLOT_OFF)).to.eq(
      BigInt(svm.getClock().slot)
    );
    expect(
      readU64(svm, buyerTradeState, TRADE_LAST_ACTIVITY_SLOT_OFF) >
        buyerTradeBefore
    ).to.eq(true);
  });

  it("keeps one receipt through add buys and burns it when a sell drops below threshold", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 3);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const originBeforeAdd = readVintageStartSlot(svm, bobPosition);

    const add = await buyWithAutoReceipt(ctx, bob, 1);
    expect(
      activeReceiptInfo(ctx, bob.publicKey)?.receiptMint.equals(
        created.receiptMint
      )
    ).to.eq(true);
    expect(accountClosed(svm, add.receiptMint)).to.eq(true);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, created.receiptCounter, 72)).to.eq(1n);
    expect(readVintageStartSlot(svm, bobPosition)).to.eq(originBeforeAdd);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    const originBeforePartialSell = readVintageStartSlot(svm, bobPosition);
    const partialSell = tokenAmount(svm, created.baseAta) / 10n;
    await sellWithReceipt(ctx, bob, partialSell, created);
    const originAfterPartialSell = readVintageStartSlot(svm, bobPosition);
    expect(readNftMode(svm, bobPosition)).to.eq(1);
    expect(originAfterPartialSell > originBeforePartialSell).to.eq(true);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(1);

    const sellToBelowThreshold =
      tokenAmount(svm, created.baseAta) - (NFT_THRESHOLD_UNITS - 1n);
    await expectReject(() => sell(ctx, bob, sellToBelowThreshold, 0n, false));
    await sellWithReceipt(ctx, bob, sellToBelowThreshold, created);
    expect(tokenAmount(svm, created.baseAta)).to.eq(NFT_THRESHOLD_UNITS - 1n);
    expect(readNftMode(svm, bobPosition)).to.eq(0);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(0n);
    expect(readData(svm, created.receipt)[104]).to.eq(0);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(0);

    const recreated = await buyWithAutoReceipt(ctx, bob, 1, 1n);
    expect(recreated.receiptMint.equals(created.receiptMint)).to.eq(false);
    expect(tokenAmount(svm, recreated.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, recreated.receiptCounter, 72)).to.eq(2n);
    expect(readNftMode(svm, bobPosition)).to.eq(1);
  });

  it("AUDIT FIX: below-threshold sells clean a directly burned receipt NFT", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 3);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);

    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          created.ownerReceipt,
          created.receiptMint,
          bob.publicKey,
          1,
          0,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [bob]
    );
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(0n);
    expect(readData(svm, created.receipt)[104]).to.eq(1);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(1);

    const sellToBelowThreshold =
      tokenAmount(svm, created.baseAta) - (NFT_THRESHOLD_UNITS - 1n);
    await sellWithReceipt(ctx, bob, sellToBelowThreshold, created);

    expect(tokenAmount(svm, created.baseAta)).to.eq(NFT_THRESHOLD_UNITS - 1n);
    expect(readNftMode(svm, bobPosition)).to.eq(0);
    expect(readData(svm, created.receipt)[104]).to.eq(0);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(0);

    const recreated = await buyWithAutoReceipt(ctx, bob, 1, 1n);
    expect(recreated.receiptMint.equals(created.receiptMint)).to.eq(false);
    expect(tokenAmount(svm, recreated.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, recreated.receiptCounter, 72)).to.eq(2n);
  });

  it("AUDIT FIX: direct BASE burns below threshold block heirloom listings and sales", async () => {
    const ctx = await setup();
    const seller = await buyWithAutoReceipt(ctx, saleSeller, 3);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const burnToBelow =
      tokenAmount(svm, seller.baseAta) - (NFT_THRESHOLD_UNITS - 1n);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          seller.baseAta,
          ctx.baseMint,
          saleSeller.publicKey,
          burnToBelow,
          6,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [saleSeller]
    );

    expect(tokenAmount(svm, seller.baseAta)).to.eq(NFT_THRESHOLD_UNITS - 1n);
    expect(readNftMode(svm, sellerPosition)).to.eq(1);
    expect(tokenAmount(svm, seller.ownerReceipt)).to.eq(1n);

    await expectReject(async () => {
      await createListing(ctx, saleSeller, seller.baseAta, seller, 10);
    });
    await expectReject(async () => {
      await executeNftSale(ctx, saleSeller, nftBuyer, 10, seller);
    });
  });

  it("AUDIT FIX: above-threshold direct BASE burns cannot launder old heirloom age into sales", async () => {
    const ctx = await setup();
    const seller = await buyWithAutoReceipt(ctx, saleSeller, 3);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const liveAfterBurn = NFT_THRESHOLD_UNITS + 1n;
    const burnAmount = tokenAmount(svm, seller.baseAta) - liveAfterBurn;

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          seller.baseAta,
          ctx.baseMint,
          saleSeller.publicKey,
          burnAmount,
          6,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [saleSeller]
    );

    expect(tokenAmount(svm, seller.baseAta)).to.eq(liveAfterBurn);
    expect(readNftMode(svm, sellerPosition)).to.eq(1);
    expect(positionShare(svm, sellerPosition) > liveAfterBurn).to.eq(true);

    await expectReject(async () => {
      await createListing(ctx, saleSeller, seller.baseAta, seller, 10);
    }, "ListingStale");
    await expectReject(async () => {
      await executeNftSale(ctx, saleSeller, nftBuyer, 10, seller);
    }, "ListingStale");

    const listedSeller = await buyWithAutoReceipt(ctx, carol, 3);
    await createListing(ctx, carol, listedSeller.baseAta, listedSeller, 10);
    const listedLiveAfterBurn = NFT_THRESHOLD_UNITS + 1n;
    const listedBurnAmount =
      tokenAmount(svm, listedSeller.baseAta) - listedLiveAfterBurn;
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          listedSeller.baseAta,
          ctx.baseMint,
          carol.publicKey,
          listedBurnAmount,
          6,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [carol]
    );
    await expectReject(async () => {
      await buyListing(
        ctx,
        carol,
        nftBuyer,
        listedSeller.baseAta,
        listedSeller
      );
    }, "ListingStale");
  });

  it("AUDIT FIX: prefunded trade-state PDA does not block a wallet's first swap", async () => {
    const ctx = await setup();
    const tradeState = deriveTradeState(ctx.baseMint, bob.publicKey);
    dustPda(tradeState);

    const { baseAta: bobAta } = await buyWithAutoReceipt(
      ctx,
      bob,
      100_000_000n
    );

    expect(tokenAmount(svm, bobAta) > 0n).to.eq(true);
    expect(readU64(svm, tradeState, TRADE_LAST_ACTIVITY_SLOT_OFF)).to.eq(
      BigInt(getCurrentSlot(svm).toString())
    );
  });

  it("AUDIT FIX: prefunded receipt PDAs do not block threshold-crossing auto receipt creation", async () => {
    const ctx = await setup();
    const receiptInfo = autoReceiptInfo(ctx, bob.publicKey, 0n);
    for (const pda of [
      receiptInfo.receiptCounter,
      receiptInfo.receiptMint,
      receiptInfo.receipt,
      receiptInfo.ownerReceiptIndex,
      receiptInfo.extraAccountMetaList,
    ]) {
      dustPda(pda);
    }

    const created = await buyWithAutoReceipt(ctx, bob, 3, 0n);

    expect(created.receiptMint.equals(receiptInfo.receiptMint)).to.eq(true);
    expect(tokenAmount(svm, created.ownerReceipt)).to.eq(1n);
    expect(readU64(svm, created.receiptCounter, 72)).to.eq(1n);
    expect(readData(svm, created.receipt)[104]).to.eq(1);
    expect(readData(svm, created.ownerReceiptIndex)[104]).to.eq(1);
  });

  it("AUDIT FIX: direct BASE burn followed by a buy reactivates with fresh age", async () => {
    const ctx = await setup();
    const created = await buyWithAutoReceipt(ctx, bob, 3);
    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const originBeforeBurn = readVintageStartSlot(svm, bobPosition);
    const burnToBelow =
      tokenAmount(svm, created.baseAta) - (NFT_THRESHOLD_UNITS - 1n);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createBurnCheckedInstruction(
          created.baseAta,
          ctx.baseMint,
          bob.publicKey,
          burnToBelow,
          6,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [bob]
    );
    expect(tokenAmount(svm, created.baseAta)).to.eq(NFT_THRESHOLD_UNITS - 1n);

    const reactivated = await buyWithAutoReceipt(ctx, bob, 1);
    expect(
      activeReceiptInfo(ctx, bob.publicKey)?.receiptMint.equals(
        created.receiptMint
      )
    ).to.eq(true);
    expect(accountClosed(svm, reactivated.receiptMint)).to.eq(true);
    expect(readNftMode(svm, bobPosition)).to.eq(1);
    expect(readVintageStartSlot(svm, bobPosition) > originBeforeBurn).to.eq(
      true
    );
    expect(positionShare(svm, bobPosition)).to.eq(
      tokenAmount(svm, created.baseAta)
    );
  });

  it("keeps already-earned rewards with the seller after a receipt NFT sale", async () => {
    const ctx = await setup();
    const seller = await buyWithAutoReceipt(ctx, saleSeller, 8);
    const carolAta = await buy(ctx, carol, 8);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const buyerPosition = deriveVintagePosition(
      ctx.baseMint,
      nftBuyer.publicKey
    );

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n, 0n);
    const sellerOwedBeforeSale = owed(svm, ctx.rewardState, sellerPosition);
    expect(sellerOwedBeforeSale > 0n).to.eq(true);

    const purchased = await executeNftSale(
      ctx,
      saleSeller,
      nftBuyer,
      10,
      seller
    );
    expect(tokenAmount(svm, purchased.buyerReceipt)).to.eq(1n);
    expect(owed(svm, ctx.rewardState, sellerPosition)).to.eq(
      sellerOwedBeforeSale
    );
    expect(owed(svm, ctx.rewardState, buyerPosition)).to.eq(0n);

    const sellerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      saleSeller.publicKey
    );
    const beforeClaim = tokenAmount(svm, sellerQuote);
    await claimReward(ctx, saleSeller, carol);
    expect(tokenAmount(svm, sellerQuote) - beforeClaim).to.eq(
      sellerOwedBeforeSale
    );
    expect(owed(svm, ctx.rewardState, sellerPosition)).to.eq(0n);
  });

  it("AUDIT FIX: pool initialization rejects a base vault not baked into the hook meta list", async () => {
    const ctx = await setup();
    const roguePool = Keypair.generate();
    const rogueAuthority = deriveAmmAuthority(roguePool.publicKey);
    const rogueBaseVault = getAssociatedTokenAddressSync(
      ctx.baseMint,
      rogueAuthority,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const rogueQuoteVault = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      rogueAuthority,
      true,
      TOKEN_PROGRAM_ID
    );
    const rogueRewardVault = Keypair.generate();
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          rogueBaseVault,
          rogueAuthority,
          ctx.baseMint,
          TOKEN_2022_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          rogueQuoteVault,
          rogueAuthority,
          NATIVE_MINT,
          TOKEN_PROGRAM_ID
        ),
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: rogueRewardVault.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
          space: ACCOUNT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeAccountInstruction(
          rogueRewardVault.publicKey,
          NATIVE_MINT,
          rogueAuthority,
          TOKEN_PROGRAM_ID
        )
      ),
      [payer, rogueRewardVault]
    );

    await expectReject(async () => {
      const ix = await amm.methods
        .initializePool()
        .accountsPartial({
          payer: payer.publicKey,
          pool: roguePool.publicKey,
          ammAuthority: rogueAuthority,
          baseMint: ctx.baseMint,
          quoteMint: NATIVE_MINT,
          baseVault: rogueBaseVault,
          quoteVault: rogueQuoteVault,
          rewardVault: rogueRewardVault.publicKey,
          extraAccountMetaList: ctx.metaList,
          rewardState: ctx.rewardState,
          systemProgram: SystemProgram.programId,
        })
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [
        payer,
        roguePool,
      ]);
    });
  });

  it("AUDIT FIX: pool initialization rejects preminted BASE outside the AMM vault", async () => {
    await setup({
      extraBaseOutsideVault: 1n,
      expectInitializePoolReject: true,
    });
  });

  it("AUDIT FIX: pool initialization rejects mutable HEIR metadata pointer authority", async () => {
    await setup({
      keepMetadataPointerAuthority: true,
      expectInitializePoolReject: true,
    });
  });

  it("AUDIT FIX: pool initialization rejects mutable HEIR metadata update authority", async () => {
    await setup({
      keepMetadataUpdateAuthority: true,
      expectInitializePoolReject: true,
    });
  });

  it("blocks direct receipt NFT transfers but allows buyer-only listed purchases", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);

    const directBuyerReceipt = getOrCreateAssociatedTokenAccount(
      svm,
      nftBuyer,
      receipt.receiptMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    await expectReject(async () => {
      const ix = createTransferCheckedInstruction(
        receipt.ownerReceipt,
        receipt.receiptMint,
        directBuyerReceipt,
        saleSeller.publicKey,
        1,
        0,
        [],
        TOKEN_2022_PROGRAM_ID
      );
      ix.keys.push(...receiptHookAccounts(receipt.receiptMint));
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [saleSeller]);
    });
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);
    expect(tokenAmount(svm, directBuyerReceipt)).to.eq(0n);

    const listing = await createListing(
      ctx,
      saleSeller,
      sellerAta,
      receipt,
      10
    );
    expect(readU64(svm, listing, 232)).to.eq(10n * BigInt(LAMPORTS_PER_SOL));
    expect(readU64(svm, listing, 240)).to.eq(tokenAmount(svm, sellerAta));
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const buyerPosition = deriveVintagePosition(
      ctx.baseMint,
      nftBuyer.publicKey
    );
    const sellerOrigin = readVintageStartSlot(svm, sellerPosition);
    expect(readU64(svm, listing, 248)).to.eq(sellerOrigin);

    const sellerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      saleSeller.publicKey
    );
    const sellerQuoteBefore = tokenAmount(svm, sellerQuote);
    const sellerBalance = tokenAmount(svm, sellerAta);
    const purchased = await buyListing(
      ctx,
      saleSeller,
      nftBuyer,
      sellerAta,
      receipt
    );
    expect(tokenAmount(svm, sellerAta)).to.eq(0n);
    expect(tokenAmount(svm, purchased.buyerBase)).to.eq(sellerBalance);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(0n);
    expect(tokenAmount(svm, purchased.buyerReceipt)).to.eq(1n);
    expect(accountClosed(svm, listing)).to.eq(true);
    expect(tokenAmount(svm, sellerQuote) - sellerQuoteBefore).to.eq(
      (10n * BigInt(LAMPORTS_PER_SOL) * 9_500n) / 10_000n
    );
    expect(readNftMode(svm, buyerPosition)).to.eq(1);
    expect(readVintageStartSlot(svm, buyerPosition)).to.eq(sellerOrigin);
    expect(positionShare(svm, buyerPosition)).to.eq(sellerBalance);
    expect(positionShare(svm, sellerPosition)).to.eq(0n);

    const buyerOwedBeforeReward = owed(svm, ctx.rewardState, buyerPosition);
    const sellerOwedBeforeReward = owed(svm, ctx.rewardState, sellerPosition);
    const carolAta = await buy(ctx, carol, 4);
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 2n, 0n);
    expect(
      owed(svm, ctx.rewardState, buyerPosition) > buyerOwedBeforeReward
    ).to.eq(true);
    expect(owed(svm, ctx.rewardState, sellerPosition)).to.eq(
      sellerOwedBeforeReward
    );
  });

  it("folds buyer loose balance into a listed heirloom age without a second heirloom", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    const sellerPosition = deriveVintagePosition(
      ctx.baseMint,
      saleSeller.publicKey
    );
    const sellerOrigin = readVintageStartSlot(svm, sellerPosition);
    const sellerBalance = tokenAmount(svm, sellerAta);

    const buyerAta = (await buyWithAutoReceipt(ctx, bob, 0.1)).baseAta;
    const buyerPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const looseBalance = tokenAmount(svm, buyerAta);
    expect(looseBalance < NFT_THRESHOLD_UNITS).to.eq(true);
    expect(readNftMode(svm, buyerPosition)).to.eq(0);

    await createListing(ctx, saleSeller, sellerAta, receipt, 10);
    const purchased = await buyListing(
      ctx,
      saleSeller,
      bob,
      sellerAta,
      receipt
    );

    expect(purchased.buyerBase.equals(buyerAta)).to.eq(true);
    expect(tokenAmount(svm, purchased.buyerBase)).to.eq(
      looseBalance + sellerBalance
    );
    expect(readNftMode(svm, buyerPosition)).to.eq(1);
    expect(readVintageStartSlot(svm, buyerPosition)).to.eq(sellerOrigin);
    expect(positionShare(svm, buyerPosition)).to.eq(
      looseBalance + sellerBalance
    );
    expect(positionShare(svm, sellerPosition)).to.eq(0n);
  });

  it("rejects heirloom purchases when the buyer already has an active receipt", async () => {
    const ctx = await setup();
    const buyerAta = await buy(ctx, nftBuyer, 8);
    await remintNftPosition(
      svm,
      nftBuyer,
      ctx.baseMint,
      buyerAta,
      nftBuyer.publicKey
    );
    await createReceiptNft(ctx, nftBuyer, buyerAta);

    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    await createListing(ctx, saleSeller, sellerAta, receipt, 10);

    await expectReject(async () => {
      await buyListing(ctx, saleSeller, nftBuyer, sellerAta, receipt);
    });
    await expectReject(async () => {
      await executeNftSale(ctx, saleSeller, nftBuyer, 10, receipt);
    });

    expect(tokenAmount(svm, sellerAta) > 0n).to.eq(true);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);
    expect(
      readNftMode(svm, deriveVintagePosition(ctx.baseMint, nftBuyer.publicKey))
    ).to.eq(1);
  });

  it("AUDIT: unhooked receipt mints cannot register for the NFT rail", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );

    const plainReceiptMint = Keypair.generate();
    const ownerReceipt = getAssociatedTokenAddressSync(
      plainReceiptMint.publicKey,
      saleSeller.publicKey,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    const mintSpace = getMintLen([]);
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: plainReceiptMint.publicKey,
          lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
          space: mintSpace,
          programId: TOKEN_2022_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(
          plainReceiptMint.publicKey,
          0,
          payer.publicKey,
          null,
          TOKEN_2022_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          ownerReceipt,
          saleSeller.publicKey,
          plainReceiptMint.publicKey,
          TOKEN_2022_PROGRAM_ID
        ),
        createMintToInstruction(
          plainReceiptMint.publicKey,
          ownerReceipt,
          payer.publicKey,
          1,
          [],
          TOKEN_2022_PROGRAM_ID
        ),
        createSetAuthorityInstruction(
          plainReceiptMint.publicKey,
          payer.publicKey,
          AuthorityType.MintTokens,
          null,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [payer, plainReceiptMint]
    );

    await expectReject(async () => {
      const ix = await amm.methods
        .initializeReceiptRegistry()
        .accountsPartial({
          payer: payer.publicKey,
          owner: saleSeller.publicKey,
          baseMint: ctx.baseMint,
          receiptMint: plainReceiptMint.publicKey,
          ownerBase: sellerAta,
          ownerReceipt,
          receipt: deriveReceipt(ctx.baseMint, plainReceiptMint.publicKey),
          ownerReceiptIndex: deriveReceiptOwner(
            ctx.baseMint,
            saleSeller.publicKey
          ),
          systemProgram: SystemProgram.programId,
        })
        .remainingAccounts([
          {
            pubkey: deriveVintagePosition(ctx.baseMint, saleSeller.publicKey),
            isSigner: false,
            isWritable: false,
          },
        ])
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [
        payer,
        saleSeller,
      ]);
    });
  });

  it("AUDIT FIX: NFT rail direct sales reject below 80% of pool-priced base value", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    const sellerBaseBefore = tokenAmount(svm, sellerAta);
    const floor = minNftRailPrice(svm, ctx.pool.publicKey, sellerBaseBefore);
    expect(floor > 1n).to.eq(true);

    await expectReject(async () => {
      await executeNftSale(ctx, saleSeller, nftBuyer, floor - 1n, receipt);
    });

    expect(tokenAmount(svm, sellerAta)).to.eq(sellerBaseBefore);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);

    const sold = await executeNftSale(
      ctx,
      saleSeller,
      nftBuyer,
      floor,
      receipt
    );
    expect(tokenAmount(svm, sold.buyerBase)).to.eq(sellerBaseBefore);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(0n);
  });

  it("AUDIT FIX: listed NFT purchases re-check the current pool-price floor", async () => {
    const ctx = await setup();
    await completeLaunch(ctx, carol);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);

    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    const initialFloor = minNftRailPrice(
      svm,
      ctx.pool.publicKey,
      tokenAmount(svm, sellerAta)
    );

    await expectReject(async () => {
      await createListing(
        ctx,
        saleSeller,
        sellerAta,
        receipt,
        initialFloor - 1n
      );
    });

    await createListing(ctx, saleSeller, sellerAta, receipt, initialFloor);
    await buy(ctx, carol, 40);
    const currentFloor = minNftRailPrice(
      svm,
      ctx.pool.publicKey,
      tokenAmount(svm, sellerAta)
    );
    expect(currentFloor > initialFloor).to.eq(true);

    await expectReject(async () => {
      await buyListing(
        ctx,
        saleSeller,
        nftBuyer,
        sellerAta,
        receipt,
        currentFloor
      );
    });
    expect(tokenAmount(svm, sellerAta) > 0n).to.eq(true);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);
  });

  it("AUDIT FIX: post-bonding listings cannot fill in the same slot as a floor-lowering sell", async () => {
    const ctx = await setup();
    const carolAta = await completeLaunch(ctx, carol);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);

    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    const initialFloor = minNftRailPrice(
      svm,
      ctx.pool.publicKey,
      tokenAmount(svm, sellerAta)
    );
    await createListing(ctx, saleSeller, sellerAta, receipt, initialFloor);

    const sellAmount = tokenAmount(svm, carolAta) / 2n;
    const expectedSell = expectedSellOutcome(
      svm,
      ctx,
      carol.publicKey,
      sellAmount,
      tokenAmount(svm, carolAta)
    );
    const quoteReserveAfterSell =
      readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF) -
      expectedSell.grossQuoteOut;
    const baseReserveAfterSell =
      readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF) +
      expectedSell.effectiveBaseIn;
    const loweredFloor =
      (((tokenAmount(svm, sellerAta) * quoteReserveAfterSell) /
        baseReserveAfterSell) *
        8_000n +
        9_999n) /
      10_000n;
    expect(loweredFloor < initialFloor).to.eq(true);

    if (
      !svm.getAccount(deriveVintagePosition(ctx.baseMint, nftBuyer.publicKey))
    ) {
      await initializeNftHost(svm, payer, ctx.baseMint, nftBuyer);
    }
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
      receipt.receiptMint,
      nftBuyer.publicKey,
      TOKEN_2022_PROGRAM_ID
    );
    const sellIx = await amm.methods
      .swap(false, new BN(sellAmount.toString()), new BN(0))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        user: carol.publicKey,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        baseVault: ctx.baseVault,
        quoteVault: ctx.quoteVault,
        rewardVault: ctx.rewardVault,
        userBase: carolAta,
        userQuote: getAssociatedTokenAddressSync(NATIVE_MINT, carol.publicKey),
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts([
        ...hookAccounts(ctx, carol.publicKey, ctx.ammAuthority),
        tradeStateAccount(ctx, carol.publicKey),
      ])
      .instruction();
    const fillIx = await amm.methods
      .buyListing(new BN(initialFloor.toString()))
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        buyer: nftBuyer.publicKey,
        seller: saleSeller.publicKey,
        baseMint: ctx.baseMint,
        receiptMint: receipt.receiptMint,
        receipt: receipt.receipt,
        sellerReceiptIndex: deriveReceiptOwner(
          ctx.baseMint,
          saleSeller.publicKey
        ),
        buyerReceiptIndex: deriveReceiptOwner(ctx.baseMint, nftBuyer.publicKey),
        listing: deriveListing(
          ctx.pool.publicKey,
          receipt.receiptMint,
          saleSeller.publicKey
        ),
        quoteVault: ctx.quoteVault,
        sellerBase: sellerAta,
        buyerBase,
        sellerReceipt: receipt.ownerReceipt,
        buyerReceipt,
        buyerQuote: getAssociatedTokenAddressSync(
          NATIVE_MINT,
          nftBuyer.publicKey
        ),
        sellerQuote: getAssociatedTokenAddressSync(
          NATIVE_MINT,
          saleSeller.publicKey
        ),
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([
        ...receiptHookAccounts(receipt.receiptMint),
        ...hookAccounts(ctx, saleSeller.publicKey, nftBuyer.publicKey),
        tradeStateAccount(ctx, nftBuyer.publicKey),
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ])
      .instruction();

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(sellIx, fillIx), [
        carol,
        nftBuyer,
      ]);
    });
    expect(tokenAmount(svm, sellerAta) > 0n).to.eq(true);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);
  });

  it("AUDIT FIX: listed purchases reject stale buyer price caps after relist", async () => {
    const ctx = await setup();
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);

    const listing = await createListing(
      ctx,
      saleSeller,
      sellerAta,
      receipt,
      10
    );
    await cancelListing(ctx, saleSeller, sellerAta, receipt);
    expect(accountClosed(svm, listing)).to.eq(true);
    const relisted = await createListing(
      ctx,
      saleSeller,
      sellerAta,
      receipt,
      20
    );
    expect(relisted.equals(listing)).to.eq(true);

    const buyerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      nftBuyer.publicKey
    );
    const sellerQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      saleSeller.publicKey
    );
    const buyerQuoteBefore = tokenAmount(svm, buyerQuote);
    const sellerQuoteBefore = tokenAmount(svm, sellerQuote);
    const sellerBaseBefore = tokenAmount(svm, sellerAta);
    const receiptBefore = tokenAmount(svm, receipt.ownerReceipt);

    await expectReject(async () => {
      await buyListing(ctx, saleSeller, nftBuyer, sellerAta, receipt, 10);
    });

    expect(tokenAmount(svm, buyerQuote)).to.eq(buyerQuoteBefore);
    expect(tokenAmount(svm, sellerQuote)).to.eq(sellerQuoteBefore);
    expect(tokenAmount(svm, sellerAta)).to.eq(sellerBaseBefore);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(receiptBefore);
    expect(readU64(svm, listing, 232)).to.eq(20n * BigInt(LAMPORTS_PER_SOL));

    const purchased = await buyListing(
      ctx,
      saleSeller,
      nftBuyer,
      sellerAta,
      receipt,
      20
    );
    expect(tokenAmount(svm, sellerAta)).to.eq(0n);
    expect(tokenAmount(svm, purchased.buyerBase)).to.eq(sellerBaseBefore);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(0n);
    expect(tokenAmount(svm, purchased.buyerReceipt)).to.eq(1n);
    expect(accountClosed(svm, listing)).to.eq(true);
    expect(tokenAmount(svm, sellerQuote) - sellerQuoteBefore).to.eq(
      (20n * BigInt(LAMPORTS_PER_SOL) * 9_500n) / 10_000n
    );
  });

  it("AUDIT FIX: inactive receipt owner indexes can register a later receipt", async () => {
    const ctx = await setup();
    const buyerAta = await buy(ctx, nftBuyer, 8);
    await remintNftPosition(
      svm,
      nftBuyer,
      ctx.baseMint,
      buyerAta,
      nftBuyer.publicKey
    );
    await initializeReceiptHost(ctx, nftBuyer);

    const receipt = await createReceiptNft(ctx, nftBuyer, buyerAta);
    expect(tokenAmount(svm, receipt.ownerReceipt)).to.eq(1n);

    const ownerIndex = deriveReceiptOwner(ctx.baseMint, nftBuyer.publicKey);
    expect(
      readData(svm, ownerIndex).subarray(8, 40).equals(ctx.baseMint.toBuffer())
    ).to.eq(true);
    expect(readData(svm, ownerIndex)[104]).to.eq(1);
  });

  it("AUDIT FIX: a reward claim cannot be redirected to a non-owner payout account", async () => {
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
    await buy(ctx, bob, 1);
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
      carol.publicKey
    );
    const aliceBefore = tokenAmount(svm, aliceQuote);
    const attackerBefore = tokenAmount(svm, attackerQuote);

    // Carol claims FOR alice but points the payout at her own wSOL ATA — rejected by token::authority.
    await expectReject(async () => {
      await claimReward(ctx, alice, carol, attackerQuote);
    });

    expect(tokenAmount(svm, aliceQuote)).to.eq(aliceBefore);
    expect(tokenAmount(svm, attackerQuote)).to.eq(attackerBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);

    const auxAliceQuote = Keypair.generate();
    const createAuxQuoteIx = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: auxAliceQuote.publicKey,
      lamports: Number(svm.getRent().minimumBalance(BigInt(ACCOUNT_SIZE))),
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    });
    const initAuxQuoteIx = createInitializeAccountInstruction(
      auxAliceQuote.publicKey,
      NATIVE_MINT,
      alice.publicKey,
      TOKEN_PROGRAM_ID
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(createAuxQuoteIx, initAuxQuoteIx),
      [payer, auxAliceQuote]
    );

    await expectReject(async () => {
      await claimReward(ctx, alice, carol, auxAliceQuote.publicKey);
    });
    expect(tokenAmount(svm, auxAliceQuote.publicKey)).to.eq(0n);
    expect(tokenAmount(svm, aliceQuote)).to.eq(aliceBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  it("AUDIT FIX: lifetime earned is monotonic across repeated claims", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 12);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    expect(lifetimeEarned(svm, alicePosition)).to.eq(0n);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);
    const firstOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(firstOwed > 0n).to.eq(true);
    await claimReward(ctx, alice, carol);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
    expect(lifetimeEarned(svm, alicePosition)).to.eq(firstOwed);

    await buy(ctx, carol, 2);
    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 6n);
    const secondOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(secondOwed > 0n).to.eq(true);
    await claimReward(ctx, alice, carol);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
    expect(lifetimeEarned(svm, alicePosition)).to.eq(firstOwed + secondOwed);
  });

  it("AUDIT: hook reward settlement and distribution cannot be called as standalone cranks", async () => {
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

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    const rewardStateBefore = rewardLedgerSnapshot(svm, ctx.rewardState);
    const creditedBefore = readU64(svm, alicePosition, 98);
    const shareBefore = readU64(svm, alicePosition, 106);
    expect(aliceOwed > 0n).to.eq(true);

    const settleData = Buffer.alloc(16);
    Buffer.from([199, 79, 145, 49, 213, 101, 70, 251]).copy(settleData, 0);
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
    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(directSettleIx), [
        carol,
      ]);
    });

    const distributeData = Buffer.alloc(16);
    DISTRIBUTE_QUOTE_REWARD_DISCRIMINATOR.copy(distributeData, 0);
    distributeData.writeBigUInt64LE(1_000_000n, 8);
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
        [carol]
      );
    });

    expect(rewardLedgerSnapshot(svm, ctx.rewardState).equals(rewardStateBefore)).to.eq(true);
    expect(readU64(svm, alicePosition, 98)).to.eq(creditedBefore);
    expect(readU64(svm, alicePosition, 106)).to.eq(shareBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  it("AUDIT FIX: only the mint hook authority can initialize hook meta accounts", async () => {
    const baseMint = Keypair.generate();
    const mintSpace = getMintLen([ExtensionType.TransferHook]);
    const createMintIx = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: baseMint.publicKey,
      lamports: Number(svm.getRent().minimumBalance(BigInt(mintSpace))),
      space: mintSpace,
      programId: TOKEN_2022_PROGRAM_ID,
    });
    const initHookIx = createInitializeTransferHookInstruction(
      baseMint.publicKey,
      payer.publicKey,
      TRANSFER_HOOK_COUNTER_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID
    );
    const initMintIx = createInitializeMint2Instruction(
      baseMint.publicKey,
      6,
      payer.publicKey,
      null,
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(
      svm,
      new Transaction().add(createMintIx, initHookIx, initMintIx),
      [payer, baseMint]
    );

    const metaList = deriveExtraAccountMetaList(baseMint.publicKey);
    await expectReject(async () => {
      const ix = await hook.methods
        .initializeVintageExtraAccountMetaList(
          PublicKey.default,
          SystemProgram.programId
        )
        .accountsPartial({
          payer: alice.publicKey,
          extraAccountMetaList: metaList,
          mint: baseMint.publicKey,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction();
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [alice]);
    });
    expect(accountClosed(svm, metaList)).to.eq(true);

    const ix = await hook.methods
      .initializeVintageExtraAccountMetaList(
        PublicKey.default,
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
    sendTransactionMaybeThrow(svm, new Transaction().add(ix), [payer]);
    expect(accountClosed(svm, metaList)).to.eq(false);
  });

  it("AUDIT: claim rejects holder-base substitution and leaves owed state untouched", async () => {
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

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const aliceQuoteBefore = tokenAmount(svm, aliceQuote);
    expect(aliceOwed > 0n).to.eq(true);

    const ix = await amm.methods
      .claimReward()
      .accountsPartial({
        pool: ctx.pool.publicKey,
        ammAuthority: ctx.ammAuthority,
        baseMint: ctx.baseMint,
        quoteMint: NATIVE_MINT,
        rewardVault: ctx.rewardVault,
        holder: alice.publicKey,
        holderBase: bobAta,
        holderQuote: aliceQuote,
        transferHookProgram: TRANSFER_HOOK_COUNTER_PROGRAM_ID,
        rewardState: ctx.rewardState,
        vintagePosition: alicePosition,
        instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [carol]);
    });

    expect(tokenAmount(svm, aliceQuote)).to.eq(aliceQuoteBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(aliceOwed);
  });

  it("AUDIT FIX: a reminted NFT position accrues while holding without a second buy", async () => {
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

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    expect(readU64(svm, alicePosition, 106)).to.eq(tokenAmount(svm, aliceAta));

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const aliceOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(aliceOwed > 0n).to.eq(true);
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const before = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aliceQuote) - before).to.eq(aliceOwed);
  });

  it("AUDIT FIX: partial sell preserves banked rewards while resetting heirloom age fresh", async () => {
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

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const originBeforeAliceSell = readVintageStartSlot(svm, alicePosition);
    const pendingBeforeAliceSell = owed(svm, ctx.rewardState, alicePosition);
    expect(pendingBeforeAliceSell > 0n).to.eq(true);

    await sell(ctx, alice, tokenAmount(svm, aliceAta) / 100n);
    const originAfterAliceSell = readVintageStartSlot(svm, alicePosition);
    const bankedAfterSell = owed(svm, ctx.rewardState, alicePosition);
    expect(readNftMode(svm, alicePosition)).to.eq(1);
    expect(readU64(svm, alicePosition, 106)).to.eq(tokenAmount(svm, aliceAta));
    expect(originAfterAliceSell > originBeforeAliceSell).to.eq(true);
    expect(bankedAfterSell).to.eq(pendingBeforeAliceSell);

    await buy(ctx, alice, 1);
    expect(readNftMode(svm, alicePosition)).to.eq(1);
    expect(readVintageStartSlot(svm, alicePosition)).to.eq(
      originAfterAliceSell
    );
    expect(readU64(svm, alicePosition, 106)).to.eq(tokenAmount(svm, aliceAta));
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(bankedAfterSell);

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const before = tokenAmount(svm, aliceQuote);
    await claimReward(ctx, alice, carol);
    expect(tokenAmount(svm, aliceQuote) - before).to.eq(bankedAfterSell);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
  });

  it("AUDIT FIX: selling clears a holder's share; others keep accruing and can be paid", async () => {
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

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    await sell(ctx, alice, tokenAmount(svm, aliceAta));
    expect(readNftMode(svm, alicePosition)).to.eq(0);
    expect(positionShare(svm, alicePosition)).to.eq(0n);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n);

    const bobPosition = deriveVintagePosition(ctx.baseMint, bob.publicKey);
    const bobQuote = getAssociatedTokenAddressSync(NATIVE_MINT, bob.publicKey);
    const bobBefore = tokenAmount(svm, bobQuote);
    const bobOwed = owed(svm, ctx.rewardState, bobPosition);
    expect(bobOwed > 0n).to.eq(true);
    await claimReward(ctx, bob, carol);
    expect(tokenAmount(svm, bobQuote) - bobBefore).to.eq(bobOwed);
    expect(owed(svm, ctx.rewardState, bobPosition)).to.eq(0n);
    // Alice forfeited her share on sell, so carol's sell accrued nothing to her.
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
  });

  it("AUDIT FIX: sell minimum_out is checked against net seller proceeds", async () => {
    const ctx = await setup();
    const carolAta = await buy(ctx, carol, 8);
    const sellAmount = tokenAmount(svm, carolAta) / 5n;
    const expected = expectedSellOutcome(
      svm,
      ctx,
      carol.publicKey,
      sellAmount,
      tokenAmount(svm, carolAta)
    );
    const carolQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      carol.publicKey
    );
    const before = tokenAmount(svm, carolQuote);

    await expectReject(async () => {
      await sell(ctx, carol, sellAmount, expected.grossQuoteOut);
    });
    expect(tokenAmount(svm, carolQuote)).to.eq(before);

    await sell(ctx, carol, sellAmount, expected.netQuoteOut);
    const received = tokenAmount(svm, carolQuote) - before;
    expect(received).to.eq(expected.netQuoteOut);
    expect(received < expected.grossQuoteOut).to.eq(true);
  });

  it("AUDIT FIX: direct BASE transfer into the AMM vault is rejected outside closed_loop_amm::swap", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const amount = tokenAmount(svm, aliceAta) / 20n;
    const aliceBefore = tokenAmount(svm, aliceAta);
    const vaultBefore = tokenAmount(svm, ctx.baseVault);
    const ix = createTransferCheckedInstruction(
      aliceAta,
      ctx.baseMint,
      ctx.baseVault,
      alice.publicKey,
      amount,
      6,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    ix.keys.push(...hookAccounts(ctx, alice.publicKey, ctx.ammAuthority));

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [alice]);
    });

    expect(tokenAmount(svm, aliceAta)).to.eq(aliceBefore);
    expect(tokenAmount(svm, ctx.baseVault)).to.eq(vaultBefore);
  });

  it("AUDIT FIX: router CPI sells use hook-owned transfer intents without opening direct transfers", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const amount = tokenAmount(svm, aliceAta) / 20n;
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const quoteBefore = tokenAmount(svm, aliceQuote);

    await routerSell(ctx, alice, amount);

    expect(tokenAmount(svm, aliceQuote) > quoteBefore).to.eq(true);
    const aliceBefore = tokenAmount(svm, aliceAta);
    const vaultBefore = tokenAmount(svm, ctx.baseVault);
    const ix = createTransferCheckedInstruction(
      aliceAta,
      ctx.baseMint,
      ctx.baseVault,
      alice.publicKey,
      amount,
      6,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    ix.keys.push(...hookAccounts(ctx, alice.publicKey, ctx.ammAuthority));

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [alice]);
    });

    expect(tokenAmount(svm, aliceAta)).to.eq(aliceBefore);
    expect(tokenAmount(svm, ctx.baseVault)).to.eq(vaultBefore);
  });

  it("AUDIT: Jupiter-shaped nested CPI sells pass through AMM intents without opening direct transfers", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const amount = tokenAmount(svm, aliceAta) / 20n;
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const quoteBefore = tokenAmount(svm, aliceQuote);

    await jupiterLikeRouterSell(ctx, alice, amount);

    expect(tokenAmount(svm, aliceQuote) > quoteBefore).to.eq(true);
    const aliceBefore = tokenAmount(svm, aliceAta);
    const vaultBefore = tokenAmount(svm, ctx.baseVault);
    const ix = createTransferCheckedInstruction(
      aliceAta,
      ctx.baseMint,
      ctx.baseVault,
      alice.publicKey,
      amount,
      6,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    ix.keys.push(...hookAccounts(ctx, alice.publicKey, ctx.ammAuthority));

    await expectReject(async () => {
      sendTransactionMaybeThrow(svm, new Transaction().add(ix), [alice]);
    });

    expect(tokenAmount(svm, aliceAta)).to.eq(aliceBefore);
    expect(tokenAmount(svm, ctx.baseVault)).to.eq(vaultBefore);
  });

  it("AUDIT FIX: swaps never require reward accounts, so an owed holder cannot brick swaps", async () => {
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

    // A plain buy carries ONLY hook accounts (no reward/release metas) and still succeeds even though
    // alice is owed — payout is fully decoupled from swaps, so no holder state can ever block a swap.
    const bobAta = await buy(ctx, bob, 1);
    expect(tokenAmount(svm, bobAta) > 0n).to.eq(true);
    // Alice's accrual is untouched by the swap and remains claimable.
    expect(owed(svm, ctx.rewardState, alicePosition) > 0n).to.eq(true);
  });

  it("AUDIT FIX: burned BASE cannot retain stale reward shares", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 8);
    const bobAta = await buy(ctx, bob, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, bob, 1);
    await buy(ctx, alice, 1);

    const beforeBurn = tokenAmount(svm, aliceAta);
    const burnAmount = beforeBurn / 2n;
    const burnIx = createBurnCheckedInstruction(
      aliceAta,
      ctx.baseMint,
      alice.publicKey,
      burnAmount,
      6,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(burnIx), [alice]);
    expect(tokenAmount(svm, aliceAta)).to.eq(beforeBurn - burnAmount);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n, 0n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const staleOwed = owed(svm, ctx.rewardState, alicePosition);
    expect(staleOwed > 0n).to.eq(true);

    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const quoteBefore = tokenAmount(svm, aliceQuote);
    // Claim pays on the LIVE balance (live-share trim), not the larger stale recorded share.
    await claimReward(ctx, alice);
    const paid = tokenAmount(svm, aliceQuote) - quoteBefore;

    expect(paid > 0n).to.eq(true);
    expect(paid < staleOwed).to.eq(true);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
  });

  it("AUDIT FIX: transfer settlement cannot bank rewards on burned shares", async () => {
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

    const beforeBurn = tokenAmount(svm, aliceAta);
    const liveAfterBurn = NFT_THRESHOLD_UNITS - 1n;
    const burnIx = createBurnCheckedInstruction(
      aliceAta,
      ctx.baseMint,
      alice.publicKey,
      beforeBurn - liveAfterBurn,
      6,
      [],
      TOKEN_2022_PROGRAM_ID
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(burnIx), [alice]);
    expect(tokenAmount(svm, aliceAta)).to.eq(liveAfterBurn);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(20)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n, 0n);

    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    const oldLiveCappedOwed = owedWithLive(
      svm,
      ctx.rewardState,
      alicePosition,
      tokenAmount(svm, aliceAta)
    );
    expect(oldLiveCappedOwed).to.eq(0n);

    await sell(ctx, alice, liveAfterBurn, 0n);
    expect(readNftMode(svm, alicePosition)).to.eq(0);
    expect(readU64(svm, alicePosition, 106)).to.eq(0n);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
  });

  it("AUDIT FIX: inactive positions cannot accrue rewards then claim after remint", async () => {
    const ctx = await setup();
    const bobAta = await buy(ctx, bob, 8);
    const aliceAta = await buy(ctx, alice, 8);
    const carolAta = await buy(ctx, carol, 8);
    await remintNftPosition(svm, bob, ctx.baseMint, bobAta, bob.publicKey);
    await remintNftPosition(
      svm,
      alice,
      ctx.baseMint,
      aliceAta,
      alice.publicKey
    );
    await buy(ctx, bob, 1);
    await buy(ctx, alice, 1);

    const aliceBeforeSell = tokenAmount(svm, aliceAta);
    const belowThresholdBalance = NFT_THRESHOLD_UNITS - 1n;
    await sell(ctx, alice, aliceBeforeSell - belowThresholdBalance, 0n);
    const alicePosition = deriveVintagePosition(ctx.baseMint, alice.publicKey);
    expect(readNftMode(svm, alicePosition)).to.eq(0);
    expect(tokenAmount(svm, aliceAta)).to.eq(belowThresholdBalance);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);

    warpSlotBy(svm, getCurrentSlot(svm).add(new BN(30)));
    await sell(ctx, carol, tokenAmount(svm, carolAta) / 5n, 0n);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);

    await buy(ctx, alice, 1);
    expect(readNftMode(svm, alicePosition)).to.eq(1);
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const quoteBefore = tokenAmount(svm, aliceQuote);
    await buy(ctx, carol, 1);
    await buy(ctx, carol, 1);

    expect(tokenAmount(svm, aliceQuote)).to.eq(quoteBefore);
    expect(owed(svm, ctx.rewardState, alicePosition)).to.eq(0n);
    // A zero-owed freshly reactivated position has nothing to claim from its inactive window.
    await expectReject(async () => {
      await claimReward(ctx, alice);
    });
  });

  it("CURVE FIX: launch FDV ramps across the full 50M allocation", () => {
    const fdvAt5m = launchCurveFdvSol(5_000_000n * 1_000_000n);
    const fdvAt25m = launchCurveFdvSol(25_000_000n * 1_000_000n);
    const fdvAt50m = launchCurveFdvSol(LAUNCH_CURVE_TARGET_SOLD_UNITS);
    expect(fdvAt5m).to.be.lt(400);
    expect(fdvAt25m).to.be.gt(fdvAt5m);
    expect(fdvAt50m).to.be.gt(fdvAt25m);
    expect(fdvAt50m).to.be.closeTo(1044.4, 0.000001);

    const fullCurveCost = launchCurveCost(0n, LAUNCH_CURVE_TARGET_SOLD_UNITS);
    const grossQuote = grossQuoteForCurveCost(fullCurveCost);
    expect(fullCurveCost).to.eq(311_100_000_000n);
    expect(grossQuote).to.eq(317_448_979_591n);
    expect(quoteToPoolAfterProtocolFee(grossQuote)).to.eq(QUOTE_TARGET);
    expect(postGraduationBaseReserveForQuote(QUOTE_TARGET)).to.eq(
      30_243_367_933_167n
    );
  });

  it("CURVE FIX: launch cost rounds up so lamport dust cannot underpay atomic base units", () => {
    expect(launchCurveCost(0n, 999n)).to.eq(2n);
    expect(launchCurveBaseOut(1n, INITIAL_BASE_RESERVE)).to.eq(499n);
    expect(launchCurveCost(0n, 500n)).to.eq(2n);
  });

  it("AUDIT FIX: zero-output post-bonding sells reject instead of donating BASE", async () => {
    const ctx = await setup();
    const aliceAta = await completeLaunch(ctx, alice);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    expect(tokenAmount(svm, aliceAta) > 0n).to.eq(true);

    await expectReject(async () => {
      await sell(ctx, alice, 1n, 0n, false);
    });
  });

  it("CURVE FIX: tracked quote target alone cannot graduate launch mode", async () => {
    const ctx = await setup();
    await buy(ctx, alice, 20);
    writeU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF,
      QUOTE_TARGET + 100n * BigInt(LAMPORTS_PER_SOL)
    );
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);

    await buy(ctx, bob, 1);

    const baseReserve = readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF);
    expect(
      INITIAL_BASE_RESERVE - baseReserve < LAUNCH_CURVE_TARGET_SOLD_UNITS
    ).to.eq(true);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);
  });

  it("CURVE FIX: graduation rebaselines virtual base reserve to the endpoint spot", async () => {
    const ctx = await setup();
    const aliceAta = await completeLaunch(ctx, alice);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    expect(tokenAmount(svm, aliceAta)).to.eq(LAUNCH_CURVE_TARGET_SOLD_UNITS);
    expect(tokenAmount(svm, ctx.baseVault)).to.eq(
      INITIAL_BASE_RESERVE - LAUNCH_CURVE_TARGET_SOLD_UNITS
    );

    const quoteReserve = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF
    );
    const baseReserve = readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF);
    expect(quoteReserve).to.eq(QUOTE_TARGET);
    expect(baseReserve).to.eq(postGraduationBaseReserveForQuote(quoteReserve));
    expect(tokenAmount(svm, ctx.baseVault) > baseReserve).to.eq(true);

    const postFdvSol =
      (Number(quoteReserve) / 1e9 / (Number(baseReserve) / 1e6)) * 100_000_000;
    expect(postFdvSol).to.be.closeTo(
      launchCurveFdvSol(LAUNCH_CURVE_TARGET_SOLD_UNITS),
      0.000001
    );
  });

  it("CURVE FIX: oversized graduation buys continue into post-bonding", async () => {
    const ctx = await setup();
    const fullCurveCost = launchCurveCost(0n, LAUNCH_CURVE_TARGET_SOLD_UNITS);
    const exactGrossQuote = grossQuoteForCurveCost(fullCurveCost);
    const overfillGrossQuote = exactGrossQuote + 10n * BigInt(LAMPORTS_PER_SOL);
    const quoteReserveAfterCurve = quoteToPoolAfterProtocolFee(exactGrossQuote);
    const postBaseReserve = postGraduationBaseReserveForQuote(
      quoteReserveAfterCurve
    );
    const leftoverQuoteAfterFee =
      quoteAfterBuyFee(overfillGrossQuote) - fullCurveCost;
    const postBaseOut = constantProductOut(
      leftoverQuoteAfterFee,
      quoteReserveAfterCurve,
      postBaseReserve
    );
    const expectedBaseOut = LAUNCH_CURVE_TARGET_SOLD_UNITS + postBaseOut;
    const expectedQuoteReserve =
      quoteToPoolAfterProtocolFee(overfillGrossQuote);

    const aliceAta = (await buyWithAutoReceipt(ctx, alice, overfillGrossQuote))
      .baseAta;

    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    expect(tokenAmount(svm, aliceAta)).to.eq(expectedBaseOut);
    expect(expectedBaseOut > LAUNCH_CURVE_TARGET_SOLD_UNITS).to.eq(true);
    expect(readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF)).to.eq(
      expectedQuoteReserve
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)).to.eq(
      postBaseReserve - postBaseOut
    );
    expect(tokenAmount(svm, ctx.baseVault)).to.eq(
      INITIAL_BASE_RESERVE - expectedBaseOut
    );
  });

  it("CURVE FIX: overfill graduation cannot track more base than the vault holds", async () => {
    const ctx = await setup();
    const donatedQuote = 600n * BigInt(LAMPORTS_PER_SOL);
    const donateIx = createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey),
      NATIVE_MINT,
      ctx.quoteVault,
      alice.publicKey,
      donatedQuote,
      9,
      [],
      TOKEN_PROGRAM_ID
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(donateIx), [alice]);
    writeU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF, donatedQuote);

    const fullCurveCost = launchCurveCost(0n, LAUNCH_CURVE_TARGET_SOLD_UNITS);
    const overfillGrossQuote =
      grossQuoteForCurveCost(fullCurveCost) + 10n * BigInt(LAMPORTS_PER_SOL);
    const bobAta = (await buyWithAutoReceipt(ctx, bob, overfillGrossQuote))
      .baseAta;

    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    expect(tokenAmount(svm, bobAta) > LAUNCH_CURVE_TARGET_SOLD_UNITS).to.eq(
      true
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)).to.eq(
      tokenAmount(svm, ctx.baseVault)
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_QUOTE_RESERVE_OFF)).to.eq(
      tokenAmount(svm, ctx.quoteVault)
    );
  });

  it("NFT sale fee buybacks can fill the remaining launch allocation and burn it", async () => {
    const ctx = await setup();
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);

    await buy(ctx, alice, 60);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);
    const sellerAta = await buy(ctx, saleSeller, 8);
    await remintNftPosition(
      svm,
      saleSeller,
      ctx.baseMint,
      sellerAta,
      saleSeller.publicKey
    );
    const receipt = await createReceiptNft(ctx, saleSeller, sellerAta);
    wrapSOL(svm, nftBuyer, new BN(8_300 * LAMPORTS_PER_SOL));
    const before = tokenAmount(svm, ctx.quoteVault);
    const baseReserveBefore = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_BASE_RESERVE_OFF
    );
    const remainingBefore =
      LAUNCH_CURVE_TARGET_SOLD_UNITS -
      (INITIAL_BASE_RESERVE - baseReserveBefore);
    const supplyBefore = mintSupply(svm, ctx.baseMint);

    await executeNftSale(ctx, saleSeller, nftBuyer, 9_000, receipt);

    expect(tokenAmount(svm, ctx.quoteVault) - before).to.eq(
      (9_000n * BigInt(LAMPORTS_PER_SOL) * 500n) / 10_000n
    );
    expect(tokenAmount(svm, ctx.quoteVault) >= QUOTE_TARGET).to.eq(true);
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(1);
    const quoteReserveAfter = readU64(
      svm,
      ctx.pool.publicKey,
      POOL_QUOTE_RESERVE_OFF
    );
    expect(readU64(svm, ctx.pool.publicKey, POOL_BASE_RESERVE_OFF)).to.eq(
      expectedBaseReserveAfterPotentialGraduation(
        0,
        quoteReserveAfter,
        INITIAL_BASE_RESERVE - LAUNCH_CURVE_TARGET_SOLD_UNITS
      )
    );
    expect(supplyBefore - mintSupply(svm, ctx.baseMint)).to.eq(remainingBefore);
  });

  it("AUDIT FIX: a wSOL donation to the quote vault cannot force premature graduation", async () => {
    const ctx = await setup();
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);

    // Donate 600 SOL of wSOL straight into the pool quote vault (raw SPL transfer; wSOL has no hook).
    const donateIx = createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey),
      NATIVE_MINT,
      ctx.quoteVault,
      alice.publicKey,
      BigInt(600) * BigInt(LAMPORTS_PER_SOL),
      9,
      [],
      TOKEN_PROGRAM_ID
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(donateIx), [alice]);
    // The RAW vault balance now far exceeds the nominal fresh-fill reserve...
    expect(tokenAmount(svm, ctx.quoteVault) >= QUOTE_TARGET).to.eq(true);

    // ...but a swap must NOT graduate: reserves are tracked internally from swap deltas, so the
    // donation is invisible to graduation and to constant-product pricing.
    const bobAta = await buy(ctx, bob, 1);
    expect(tokenAmount(svm, bobAta)).to.eq(
      launchCurveBaseOut(
        (BigInt(LAMPORTS_PER_SOL) * 9_800n) / 10_000n,
        INITIAL_BASE_RESERVE
      )
    );
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);
  });

  it("AUDIT FIX: a raw wSOL donation cannot be drained by launch-mode sells", async () => {
    const ctx = await setup();
    const aliceAta = await buy(ctx, alice, 100);

    const donateIx = createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(NATIVE_MINT, alice.publicKey),
      NATIVE_MINT,
      ctx.quoteVault,
      alice.publicKey,
      BigInt(600) * BigInt(LAMPORTS_PER_SOL),
      9,
      [],
      TOKEN_PROGRAM_ID
    );
    sendTransactionMaybeThrow(svm, new Transaction().add(donateIx), [alice]);

    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);
    expect(tokenAmount(svm, ctx.quoteVault) >= QUOTE_TARGET).to.eq(true);
    const aliceQuote = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      alice.publicKey
    );
    const aliceQuoteBefore = tokenAmount(svm, aliceQuote);
    const rawQuoteVaultBefore = tokenAmount(svm, ctx.quoteVault);
    const sellAmount = tokenAmount(svm, aliceAta);
    const expected = expectedSellOutcome(
      svm,
      ctx,
      alice.publicKey,
      sellAmount,
      tokenAmount(svm, aliceAta)
    );

    await sell(ctx, alice, sellAmount);

    expect(tokenAmount(svm, aliceAta)).to.eq(0n);
    expect(tokenAmount(svm, aliceQuote) - aliceQuoteBefore).to.eq(
      expected.netQuoteOut
    );
    expect(rawQuoteVaultBefore - tokenAmount(svm, ctx.quoteVault)).to.eq(
      expected.grossQuoteOut
    );
    expect(readPoolMode(svm, ctx.pool.publicKey)).to.eq(0);
  });

});

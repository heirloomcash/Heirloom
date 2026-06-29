import { expect } from "chai";
import {
  baseAta,
  buy,
  buyHeirloomPosition,
  claimReward,
  createWorld,
  liveOf,
  owed,
  posOf,
  quoteAta,
  readRewardBookVault,
  sell,
  setupPool,
  tokenAmount,
  totalLedgerShares,
  totalOwedFor,
  warpForward,
} from "./utils/heirloomClosedLoop";

describe("EXP-077a current reward-vault solvency (closed-loop AMM + cohort rewards)", () => {
  it("backs independently computed owed with real quote-token custody and pays exactly on claim", async () => {
    const { world, actors } = createWorld(4);
    const [alice, carol, caller] = actors;
    const ctx = await setupPool(world);

    await buyHeirloomPosition(world, ctx, alice, 10);
    const carolBase = await buy(world, ctx, carol, 10);

    warpForward(world, 40);
    const vaultBefore = tokenAmount(world.svm, ctx.rewardVault);
    await sell(world, ctx, carol, tokenAmount(world.svm, carolBase) / 5n);
    const vaultAfter = tokenAmount(world.svm, ctx.rewardVault);
    expect(vaultAfter > vaultBefore, "seller reward fee funded the AMM reward vault").to.eq(true);

    const aliceOwed = owed(
      world.svm,
      ctx.rewardState,
      posOf(ctx, alice.publicKey),
      liveOf(world, ctx, alice.publicKey)
    );
    const totalOwed = totalOwedFor(world, ctx, [alice.publicKey, carol.publicKey]);
    expect(aliceOwed > 0n, `aliceOwed=${aliceOwed}`).to.eq(true);
    expect(totalOwed <= vaultAfter, `owed=${totalOwed} vault=${vaultAfter}`).to.eq(true);

    const aliceQuote = quoteAta(alice.publicKey);
    const aliceQuoteBefore = tokenAmount(world.svm, aliceQuote);
    const vaultPreClaim = tokenAmount(world.svm, ctx.rewardVault);
    await claimReward(world, ctx, alice, caller);
    const paid = tokenAmount(world.svm, aliceQuote) - aliceQuoteBefore;
    expect(paid).to.eq(aliceOwed);
    expect(vaultPreClaim - tokenAmount(world.svm, ctx.rewardVault)).to.eq(aliceOwed);
    expect(
      totalOwedFor(world, ctx, [alice.publicKey, carol.publicKey]) <=
        tokenAmount(world.svm, ctx.rewardVault)
    ).to.eq(true);
  });

  it("parks rewards in both SPL vault and RewardState.vault when the seller is the only holder", async () => {
    const { world, actors } = createWorld(2);
    const [alice] = actors;
    const ctx = await setupPool(world);

    await buyHeirloomPosition(world, ctx, alice, 10);
    const owedBefore = owed(
      world.svm,
      ctx.rewardState,
      posOf(ctx, alice.publicKey),
      liveOf(world, ctx, alice.publicKey)
    );
    const vaultBefore = tokenAmount(world.svm, ctx.rewardVault);
    const bookBefore = readRewardBookVault(world.svm, ctx.rewardState);

    warpForward(world, 40);
    await sell(world, ctx, alice, liveOf(world, ctx, alice.publicKey) / 10n);

    const owedAfter = owed(
      world.svm,
      ctx.rewardState,
      posOf(ctx, alice.publicKey),
      liveOf(world, ctx, alice.publicKey)
    );
    const vaultDelta = tokenAmount(world.svm, ctx.rewardVault) - vaultBefore;
    const bookDelta = readRewardBookVault(world.svm, ctx.rewardState) - bookBefore;

    expect(vaultDelta > 0n, "sell fee entered quote reward vault").to.eq(true);
    expect(bookDelta).to.eq(vaultDelta);
    expect(
      owedAfter <= owedBefore + 1n,
      `seller must not earn own sell fee: before=${owedBefore} after=${owedAfter}`
    ).to.eq(true);
    expect(totalLedgerShares(world.svm, ctx.rewardState)).to.eq(
      liveOf(world, ctx, alice.publicKey)
    );
    expect(tokenAmount(world.svm, baseAta(ctx, alice.publicKey)) > 0n).to.eq(true);
  });
});

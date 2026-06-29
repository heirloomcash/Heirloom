import { expect } from "chai";
import {
  buy,
  buyHeirloomPosition,
  claimReward,
  createWorld,
  liveOf,
  owed,
  posOf,
  quoteAta,
  sell,
  setupPool,
  tokenAmount,
  warpForward,
} from "./utils/heirloomClosedLoop";

async function expectReject(fn: () => Promise<void> | void, needle?: string) {
  let failed = false;
  try {
    await fn();
  } catch (err) {
    failed = true;
    if (needle) {
      expect(err instanceof Error ? err.message : String(err)).to.include(needle);
    }
  }
  expect(failed, "expected transaction to fail").to.eq(true);
}

describe("EXP-083 current AMM claim_reward rail", () => {
  async function stageOwed() {
    const { world, actors } = createWorld(4);
    const [alice, carol, caller, attacker] = actors;
    const ctx = await setupPool(world);
    await buyHeirloomPosition(world, ctx, alice, 10);
    const carolBase = await buy(world, ctx, carol, 10);
    warpForward(world, 40);
    await sell(world, ctx, carol, tokenAmount(world.svm, carolBase) / 5n);
    const aliceOwed = owed(
      world.svm,
      ctx.rewardState,
      posOf(ctx, alice.publicKey),
      liveOf(world, ctx, alice.publicKey)
    );
    expect(aliceOwed > 0n, `aliceOwed=${aliceOwed}`).to.eq(true);
    return { world, ctx, alice, caller, attacker, aliceOwed };
  }

  it("is permissionless but pays exactly to the holder's canonical wSOL ATA", async () => {
    const { world, ctx, alice, caller, aliceOwed } = await stageOwed();
    const aliceQuote = quoteAta(alice.publicKey);
    const callerQuote = quoteAta(caller.publicKey);
    const aliceBefore = tokenAmount(world.svm, aliceQuote);
    const callerBefore = tokenAmount(world.svm, callerQuote);
    const vaultBefore = tokenAmount(world.svm, ctx.rewardVault);

    await claimReward(world, ctx, alice, caller);

    expect(tokenAmount(world.svm, aliceQuote) - aliceBefore).to.eq(aliceOwed);
    expect(tokenAmount(world.svm, callerQuote)).to.eq(callerBefore);
    expect(vaultBefore - tokenAmount(world.svm, ctx.rewardVault)).to.eq(aliceOwed);
    expect(
      owed(world.svm, ctx.rewardState, posOf(ctx, alice.publicKey), liveOf(world, ctx, alice.publicKey))
    ).to.eq(0n);
  });

  it("rejects payout redirection to an attacker-owned quote ATA without mutating owed state", async () => {
    const { world, ctx, alice, caller, attacker, aliceOwed } = await stageOwed();
    const attackerQuote = quoteAta(attacker.publicKey);
    const aliceQuote = quoteAta(alice.publicKey);
    const attackerBefore = tokenAmount(world.svm, attackerQuote);
    const aliceBefore = tokenAmount(world.svm, aliceQuote);
    const vaultBefore = tokenAmount(world.svm, ctx.rewardVault);

    await expectReject(async () => {
      await claimReward(world, ctx, alice, caller, attackerQuote);
    });

    expect(tokenAmount(world.svm, attackerQuote)).to.eq(attackerBefore);
    expect(tokenAmount(world.svm, aliceQuote)).to.eq(aliceBefore);
    expect(tokenAmount(world.svm, ctx.rewardVault)).to.eq(vaultBefore);
    expect(
      owed(world.svm, ctx.rewardState, posOf(ctx, alice.publicKey), liveOf(world, ctx, alice.publicKey))
    ).to.eq(aliceOwed);
  });

  it("rejects replay after a full claim and does not double-pay", async () => {
    const { world, ctx, alice, caller, aliceOwed } = await stageOwed();
    const aliceQuote = quoteAta(alice.publicKey);
    const before = tokenAmount(world.svm, aliceQuote);
    await claimReward(world, ctx, alice, caller);
    expect(tokenAmount(world.svm, aliceQuote) - before).to.eq(aliceOwed);

    const afterFirst = tokenAmount(world.svm, aliceQuote);
    const vaultAfterFirst = tokenAmount(world.svm, ctx.rewardVault);
    await expectReject(async () => {
      await claimReward(world, ctx, alice, caller);
    });
    expect(tokenAmount(world.svm, aliceQuote)).to.eq(afterFirst);
    expect(tokenAmount(world.svm, ctx.rewardVault)).to.eq(vaultAfterFirst);
  });
});

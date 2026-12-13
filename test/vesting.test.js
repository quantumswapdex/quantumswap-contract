// QuantumSwapVesting against a live QuantumCoin devnet (scripts/devnet.js).
//
// The devnet clock cannot be moved forward, so month-by-month schedule checks
// live in test/offline/vesting.test.js. Here the contract runs on the real
// chain with 32-byte addresses and real signer wallets: deployment, the
// 3-of-5 flow, TGE, the TGE unlocks and the locks that must still hold.
const { test, before } = require("node:test");
const { assert, send, expectRevert, staticCall, scalar, newFundedWallet } = require("./helpers");
const {
  M,
  E18,
  SUPPLY,
  BUCKET,
  deployTokenAndVesting,
  propose,
  passAndExecute,
  setTgeAndWait,
  chainTime,
} = require("./fixtures");

let ctx;
let alice;
let outsider;
before(async () => {
  ctx = await deployTokenAndVesting();
  alice = await newFundedWallet();
  outsider = await newFundedWallet();
});

test("deployment: vesting holds the whole supply and knows its five signers", async () => {
  const { token, vesting, wallet, signers } = ctx;
  assert.equal(scalar(await token.balanceOf(vesting.target)), SUPPLY);
  assert.equal(scalar(await token.balanceOf(wallet.address)), 0n);
  assert.equal(scalar(await vesting.totalSupplyUnits()), SUPPLY);
  assert.equal(scalar(await vesting.THRESHOLD()), 3n);
  for (const signer of signers) assert.equal(scalar(await vesting.isSigner(signer.address)), true);
  assert.equal(scalar(await vesting.isSigner(outsider.address)), false);
});

test("multisig: outsiders are refused and two confirmations are not enough", async () => {
  const { vesting, signers } = ctx;
  const future = (await chainTime()) + 86_400n;
  await expectRevert(staticCall(vesting, "proposeSetTGE", [future], { from: outsider.address }), "Vesting: not signer");

  const id = await propose(vesting, signers[0], "proposeSetTGE", [future]);
  await send(vesting.connect(signers[1]).confirm(id, { gasLimit: 300_000n }));
  assert.equal(scalar(await vesting.confirmationCount(id)), 2n);
  await expectRevert(staticCall(vesting, "execute", [id], { from: signers[0].address }),
    "Vesting: not enough confirmations");
  await expectRevert(staticCall(vesting, "confirm", [id], { from: signers[1].address }), "Vesting: already confirmed");
  assert.equal(scalar(await vesting.tgeTime()), 0n);
});

test("allocations, TGE and TGE unlocks; locked buckets stay locked", async () => {
  const { token, vesting, signers } = ctx;
  await passAndExecute(vesting, signers, "proposeAddAllocations",
    [BUCKET.PUBLIC_T3, [alice.address], [100n * E18]]);
  await passAndExecute(vesting, signers, "proposeAddAllocations",
    [BUCKET.BOUNTIES, [alice.address], [5n * E18]]);
  await passAndExecute(vesting, signers, "proposeAddAllocations",
    [BUCKET.TEAM, [alice.address], [50n * E18]]);
  assert.equal(scalar(await vesting.allocationOf(BUCKET.PUBLIC_T3, alice.address)), 100n * E18);
  await expectRevert(staticCall(vesting, "claim", [BUCKET.BOUNTIES], { from: alice.address }),
    "Vesting: nothing to claim");

  const tge = await setTgeAndWait(vesting, signers);
  assert.equal(scalar(await vesting.tgeTime()), tge);

  // Tier 3: 20% at TGE; bounties: 100% at TGE; team: 12-month cliff.
  await send(vesting.connect(alice).claimAll({ gasLimit: 1_000_000n }));
  assert.equal(scalar(await token.balanceOf(alice.address)), 20n * E18 + 5n * E18);
  await expectRevert(staticCall(vesting, "claim", [BUCKET.TEAM], { from: alice.address }), "Vesting: nothing to claim");
  await expectRevert(staticCall(vesting, "claimAll", [], { from: alice.address }), "Vesting: nothing to claim");
});

test("treasury: liquidity releasable at TGE, reserves still locked", async () => {
  const { token, vesting, signers } = ctx;
  assert.equal(scalar(await vesting.treasuryAvailable(BUCKET.LIQUIDITY)), 2000n * M);
  assert.equal(scalar(await vesting.treasuryAvailable(BUCKET.RESERVES)), 0n);

  await passAndExecute(vesting, signers, "proposeTreasuryRelease", [BUCKET.LIQUIDITY, outsider.address, 580n * M]);
  assert.equal(scalar(await token.balanceOf(outsider.address)), 580n * M);

  const id = await propose(vesting, signers[0], "proposeTreasuryRelease", [BUCKET.RESERVES, outsider.address, 1n]);
  await send(vesting.connect(signers[3]).confirm(id, { gasLimit: 300_000n }));
  await send(vesting.connect(signers[4]).confirm(id, { gasLimit: 300_000n }));
  await expectRevert(staticCall(vesting, "execute", [id], { from: signers[3].address }), "Vesting: exceeds vested");
});

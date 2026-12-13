// End-to-end run of the production deployment flow on a QuantumCoin devnet:
//   1. deploy QuantumSwapToken ("QuantumSwap", "QS", 10B, 18)
//   2. deploy QuantumSwapVesting(token, 5 signers)
//   3. move the whole supply into vesting (deployer keeps 0)
//   4. 3-of-5 multisig: allocations, TGE, liquidity release, signer rotation
//   5. beneficiary claims the TGE unlocks; locked buckets stay locked
// Prints a JSON summary of addresses and results.
//
// Usage: node scripts/devnet.js ensure && node scripts/devnet-integration.js
//   (or: npm run test:integration)
// Uses the production artifacts in build/ when present (npm run compile).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const qcSolc = require("./qc-solc");

const {
  getContext,
  deploy,
  send,
  expectRevert,
  staticCall,
  scalar,
  newFundedWallet,
} = require("../test/helpers");
const { E18, M, SUPPLY, BUCKET, propose, passAndExecute, setTgeAndWait } = require("../test/fixtures");

const root = path.resolve(__dirname, "..");

function loadArtifact(name) {
  const dir = path.join(root, "build");
  const bin = path.join(dir, `${name}.bin`);
  const abi = path.join(dir, `${name}.abi`);
  if (fs.existsSync(bin) && fs.existsSync(abi)) {
    return {
      abi: JSON.parse(fs.readFileSync(abi, "utf8")),
      bytecode: `0x${fs.readFileSync(bin, "utf8").trim()}`,
    };
  }
  return qcSolc.compileContract(path.join(root, "contracts", `${name}.sol`), name);
}

async function main() {
  const { wallet } = await getContext();

  // --- 1-3: deploy and fund ---
  const token = await deploy(loadArtifact("QuantumSwapToken"), ["QuantumSwap", "QS", 10_000_000_000n, 18]);
  assert.equal(scalar(await token.totalSupply()), SUPPLY);
  assert.equal(scalar(await token.balanceOf(wallet.address)), SUPPLY);

  const signers = [];
  for (let i = 0; i < 5; i++) signers.push(await newFundedWallet());
  const vesting = await deploy(loadArtifact("QuantumSwapVesting"), [token.target, signers.map((s) => s.address)]);

  await send(token.transfer(vesting.target, SUPPLY, { gasLimit: 200_000n }));
  assert.equal(scalar(await token.balanceOf(vesting.target)), SUPPLY);
  assert.equal(scalar(await token.balanceOf(wallet.address)), 0n);

  // --- 4: multisig ---
  const buyer = await newFundedWallet();
  const lpWallet = await newFundedWallet();

  // Outsider and 2-of-5 are refused.
  await expectRevert(staticCall(vesting, "proposeSetTGE", [1n << 40n], { from: buyer.address }), "Vesting: not signer");
  const lonely = await propose(vesting, signers[0], "proposeAddAllocations", [BUCKET.TEAM, [buyer.address], [E18]]);
  await send(vesting.connect(signers[1]).confirm(lonely, { gasLimit: 300_000n }));
  await expectRevert(staticCall(vesting, "execute", [lonely], { from: signers[0].address }),
    "Vesting: not enough confirmations");

  await passAndExecute(vesting, signers, "proposeAddAllocations", [BUCKET.PUBLIC_T1, [buyer.address], [1000n * E18]]);
  await passAndExecute(vesting, signers, "proposeAddAllocations", [BUCKET.PUBLIC_T3, [buyer.address], [1000n * E18]]);
  await passAndExecute(vesting, signers, "proposeAddAllocations", [BUCKET.BOUNTIES, [buyer.address], [10n * E18]]);
  await passAndExecute(vesting, signers, "proposeRollPrivateAToB", [100n * M]);
  const tierB = await vesting.buckets(BUCKET.PRIVATE_B); // (amount, tgeBps, cliff, linear, treasury)
  assert.equal(BigInt(tierB[0]), 850n * M);

  const tge = await setTgeAndWait(vesting, signers);

  // --- 5: claims and releases ---
  await send(vesting.connect(buyer).claimAll({ gasLimit: 1_000_000n }));
  const expectedBuyer = 100n * E18 + 200n * E18 + 10n * E18; // T1 10% + T3 20% + bounties 100%
  assert.equal(scalar(await token.balanceOf(buyer.address)), expectedBuyer);

  await passAndExecute(vesting, signers, "proposeTreasuryRelease", [BUCKET.LIQUIDITY, lpWallet.address, 580n * M]);
  assert.equal(scalar(await token.balanceOf(lpWallet.address)), 580n * M);

  const lockedRelease = await propose(vesting, signers[0], "proposeTreasuryRelease",
    [BUCKET.FOUNDATION, lpWallet.address, 1n]);
  await send(vesting.connect(signers[1]).confirm(lockedRelease, { gasLimit: 300_000n }));
  await send(vesting.connect(signers[2]).confirm(lockedRelease, { gasLimit: 300_000n }));
  await expectRevert(staticCall(vesting, "execute", [lockedRelease], { from: signers[0].address }),
    "Vesting: exceeds vested");

  // Signer rotation: signers[4] out, newSigner in.
  const newSigner = await newFundedWallet();
  await passAndExecute(vesting, signers, "proposeReplaceSigner", [signers[4].address, newSigner.address]);
  assert.equal(scalar(await vesting.isSigner(signers[4].address)), false);
  assert.equal(scalar(await vesting.isSigner(newSigner.address)), true);

  // Accounting: everything is either still in vesting or paid out.
  const inVesting = scalar(await token.balanceOf(vesting.target));
  assert.equal(inVesting + expectedBuyer + 580n * M, SUPPLY);

  console.log(
    JSON.stringify(
      {
        deployer: wallet.address,
        token: token.target,
        vesting: vesting.target,
        signers: signers.map((s) => s.address),
        threshold: 3,
        tge: tge.toString(),
        vestingFundedWithFullSupply: true,
        twoOfFiveRefused: true,
        buyerClaimedAtTge: expectedBuyer.toString(),
        liquidityReleased: (580n * M).toString(),
        lockedBucketRefused: true,
        privateTierRolled: true,
        signerReplaced: true,
        remainingInVesting: inVesting.toString(),
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

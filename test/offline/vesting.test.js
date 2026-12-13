// Offline checks for QuantumSwapVesting (contracts/QuantumSwapVesting.sol):
// 3-of-5 multisig rules, every bucket's schedule month by month, claims,
// treasury releases, Tier A -> B roll, unsold public-tier release, and the
// circulating-supply table from the QuantumSwap project overview.
// Runs in an in-process EVM with a controllable block.timestamp:
// `npm run test:offline`. No devnet needed.

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Sandbox, account, artifact, str, word } = require("./harness");

const E18 = 10n ** 18n;
const M = 1_000_000n * E18; // one million QS
const SUPPLY = 10_000n * M;
const DAY = 86_400n;
const MONTH = 30n * DAY;

const tokenArtifact = () => artifact("contracts/QuantumSwapToken.sol", "QuantumSwapToken");
const vestingArtifact = () => artifact("contracts/QuantumSwapVesting.sol", "QuantumSwapVesting");

const B = {
  LIQUIDITY: 0n, PUBLIC_T1: 1n, PUBLIC_T2: 2n, PUBLIC_T3: 3n, PRIVATE_A: 4n, PRIVATE_B: 5n,
  RESERVES: 6n, PLATFORM: 7n, DEV_GRANTS: 8n, FOUNDATION: 9n, TEAM: 10n, PRE_SEED: 11n, BOUNTIES: 12n,
};

// amount, tgeBps, cliffMonths, linearMonths, treasury: the published schedule.
const SCHEDULE = {
  [B.LIQUIDITY]:  [2000n * M, 10000n, 0n, 0n, true],
  [B.PUBLIC_T1]:  [500n * M, 1000n, 3n, 9n, false],
  [B.PUBLIC_T2]:  [500n * M, 1500n, 0n, 8n, false],
  [B.PUBLIC_T3]:  [500n * M, 2000n, 0n, 6n, false],
  [B.PRIVATE_A]:  [750n * M, 0n, 12n, 18n, false],
  [B.PRIVATE_B]:  [750n * M, 0n, 6n, 18n, false],
  [B.RESERVES]:   [1000n * M, 0n, 12n, 24n, true],
  [B.PLATFORM]:   [1000n * M, 0n, 6n, 18n, true],
  [B.DEV_GRANTS]: [1000n * M, 0n, 6n, 18n, true],
  [B.FOUNDATION]: [1000n * M, 0n, 12n, 18n, true],
  [B.TEAM]:       [800n * M, 0n, 12n, 36n, false],
  [B.PRE_SEED]:   [100n * M, 0n, 12n, 24n, false],
  [B.BOUNTIES]:   [100n * M, 10000n, 0n, 0n, false],
};
const BENEFICIARY_BUCKETS = Object.keys(SCHEDULE).map(BigInt).filter((b) => !SCHEDULE[b][4]);
const TREASURY_BUCKETS = Object.keys(SCHEDULE).map(BigInt).filter((b) => SCHEDULE[b][4]);

// Reference model of the contract's vesting formula.
function expectedVested(bucket, total, monthsSinceTge) {
  const [, tgeBps, cliff, linear] = SCHEDULE[bucket];
  if (monthsSinceTge < 0n) return 0n;
  if (linear === 0n) return total;
  const atTge = (total * tgeBps) / 10000n;
  if (monthsSinceTge <= cliff) return atTge;
  const vested = monthsSinceTge - cliff;
  if (vested >= linear) return total;
  return atTge + ((total - atTge) * vested) / linear;
}

const DEPLOYER = account(0x11);
const SIGNERS = [account(0x21), account(0x22), account(0x23), account(0x24), account(0x25)];
const OUTSIDER = account(0x99);
const ALICE = account(0x41);
const BOB = account(0x42);
const TREASURY_WALLET = account(0x51);

let sandbox;
let token;
let vesting;
let tge;

async function deployTokenAndVesting({ fund = true } = {}) {
  sandbox = await Sandbox.create();
  sandbox.sender = DEPLOYER;
  token = await sandbox.deploy(tokenArtifact(), [str("QuantumSwap"), str("QS"), 10_000_000_000n, 18n]);
  vesting = await sandbox.deploy(vestingArtifact(), [token, ...SIGNERS]);
  if (fund) await sandbox.call(token, "transfer(address,uint256)", [vesting, SUPPLY]);
}

const balanceOf = (who) => sandbox.read(token, "balanceOf(address)", [who]);

// Proposes as SIGNERS[0], confirms with SIGNERS[1..2], executes. Returns the id.
async function propose(signature, args, from = SIGNERS[0]) {
  const [id] = await sandbox.call(vesting, signature, args, from);
  return id;
}
async function passAndExecute(signature, args) {
  const id = await propose(signature, args);
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[1]);
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[2]);
  await sandbox.call(vesting, "execute(uint256)", [id], SIGNERS[0]);
  return id;
}
async function executeExpectRevert(signature, args, reason) {
  const id = await propose(signature, args);
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[1]);
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[2]);
  await sandbox.expectRevert(vesting, "execute(uint256)", [id], SIGNERS[0], reason);
}

async function setTge(offset = DAY) {
  tge = sandbox.timestamp + offset;
  await passAndExecute("proposeSetTGE(uint256)", [tge]);
}
const atMonth = (months) => { sandbox.timestamp = tge + months * MONTH; };

const addAllocations = (bucket, who, amounts) =>
  passAndExecute("proposeAddAllocations(uint8,address[],uint256[])", [bucket, who, amounts]);

// ------------------------------------------------------------------ deployment

test("constructor: buckets match the published schedule and sum to the supply", async () => {
  await deployTokenAndVesting();
  let sum = 0n;
  for (const [bucket, [amount, tgeBps, cliff, linear, treasury]] of Object.entries(SCHEDULE)) {
    const [a, bps, c, l, t] = await sandbox.call(vesting, "buckets(uint256)", [BigInt(bucket)]);
    assert.deepEqual([a, bps, c, l, t === 1n], [amount, tgeBps, cliff, linear, treasury], `bucket ${bucket}`);
    sum += a;
  }
  assert.equal(sum, SUPPLY);
  assert.equal(await sandbox.read(vesting, "totalSupplyUnits()"), SUPPLY);
  assert.equal(await sandbox.read(vesting, "tgeTime()"), 0n);
  assert.equal(await balanceOf(vesting), SUPPLY);
  assert.equal(await balanceOf(DEPLOYER), 0n);
  const signers = await sandbox.call(vesting, "getSigners()");
  assert.deepEqual(signers, SIGNERS.map((s) => BigInt(word(s))));
  for (const s of SIGNERS) assert.equal(await sandbox.read(vesting, "isSigner(address)", [s]), 1n);
});

test("constructor: rejects bad signers and a token with the wrong supply", async () => {
  sandbox = await Sandbox.create();
  sandbox.sender = DEPLOYER;
  token = await sandbox.deploy(tokenArtifact(), [str("QuantumSwap"), str("QS"), 10_000_000_000n, 18n]);
  const vestingBytecode = vestingArtifact();
  await assert.rejects(sandbox.deploy(vestingBytecode, [token, SIGNERS[0], SIGNERS[0], ...SIGNERS.slice(2)]),
    /Vesting: duplicate signer/);
  await assert.rejects(sandbox.deploy(vestingBytecode, [token, word(0n), ...SIGNERS.slice(1)]),
    /Vesting: zero signer/);
  await assert.rejects(sandbox.deploy(vestingBytecode, [token, token, ...SIGNERS.slice(1)]),
    /Vesting: invalid signer/);
  await assert.rejects(sandbox.deploy(vestingBytecode, [word(0n), ...SIGNERS]), /Vesting: zero token/);
  const wrongToken = await sandbox.deploy(tokenArtifact(), [str("X"), str("X"), 1_000n, 18n]);
  await assert.rejects(sandbox.deploy(vestingBytecode, [wrongToken, ...SIGNERS]), /Vesting: unexpected supply/);
});

// ------------------------------------------------------------------ multisig

test("multisig: only signers act; 3 of 5 confirmations needed; no double confirm or execute", async () => {
  await deployTokenAndVesting();
  const tgeTime = sandbox.timestamp + DAY;
  await sandbox.expectRevert(vesting, "proposeSetTGE(uint256)", [tgeTime], OUTSIDER, "Vesting: not signer");

  const id = await propose("proposeSetTGE(uint256)", [tgeTime]);
  assert.equal(id, 1n);
  assert.equal(await sandbox.read(vesting, "confirmationCount(uint256)", [id]), 1n); // proposer auto-confirms

  await sandbox.expectRevert(vesting, "confirm(uint256)", [id], OUTSIDER, "Vesting: not signer");
  await sandbox.expectRevert(vesting, "confirm(uint256)", [id], SIGNERS[0], "Vesting: already confirmed");
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[1]);
  await sandbox.expectRevert(vesting, "execute(uint256)", [id], SIGNERS[0], "Vesting: not enough confirmations");

  // A revoked confirmation stops counting.
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[2]);
  await sandbox.call(vesting, "revoke(uint256)", [id], SIGNERS[2]);
  await sandbox.expectRevert(vesting, "revoke(uint256)", [id], SIGNERS[2], "Vesting: not confirmed");
  await sandbox.expectRevert(vesting, "execute(uint256)", [id], SIGNERS[1], "Vesting: not enough confirmations");

  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[4]);
  await sandbox.expectRevert(vesting, "execute(uint256)", [id], OUTSIDER, "Vesting: not signer");
  await sandbox.call(vesting, "execute(uint256)", [id], SIGNERS[3]); // any signer may execute
  assert.equal(await sandbox.read(vesting, "tgeTime()"), tgeTime);

  await sandbox.expectRevert(vesting, "execute(uint256)", [id], SIGNERS[0], "Vesting: already executed");
  await sandbox.expectRevert(vesting, "confirm(uint256)", [id], SIGNERS[3], "Vesting: already executed");
  await sandbox.expectRevert(vesting, "execute(uint256)", [99n], SIGNERS[0], "Vesting: no proposal");
  await sandbox.expectRevert(vesting, "proposeSetTGE(uint256)", [tgeTime + DAY], SIGNERS[0], "Vesting: TGE already set");
});

test("multisig: proposals expire after 30 days", async () => {
  await deployTokenAndVesting();
  const id = await propose("proposeSetTGE(uint256)", [sandbox.timestamp + 60n * DAY]);
  await sandbox.call(vesting, "confirm(uint256)", [id], SIGNERS[1]);
  sandbox.timestamp += 30n * DAY + 1n;
  await sandbox.expectRevert(vesting, "confirm(uint256)", [id], SIGNERS[2], "Vesting: proposal expired");
  await sandbox.expectRevert(vesting, "execute(uint256)", [id], SIGNERS[0], "Vesting: proposal expired");
});

test("multisig: replace signer; the removed signer's confirmations stop counting", async () => {
  await deployTokenAndVesting();
  const NEW = account(0x26);
  // Pending proposal confirmed by SIGNERS[0] (proposer), [1] and [4].
  const pending = await propose("proposeSetTGE(uint256)", [sandbox.timestamp + DAY]);
  await sandbox.call(vesting, "confirm(uint256)", [pending], SIGNERS[1]);
  await sandbox.call(vesting, "confirm(uint256)", [pending], SIGNERS[4]);

  await sandbox.expectRevert(vesting, "proposeReplaceSigner(address,address)", [OUTSIDER, NEW], SIGNERS[0],
    "Vesting: old not signer");
  await sandbox.expectRevert(vesting, "proposeReplaceSigner(address,address)", [SIGNERS[4], SIGNERS[1]], SIGNERS[0],
    "Vesting: bad new signer");
  await passAndExecute("proposeReplaceSigner(address,address)", [SIGNERS[4], NEW]);

  assert.equal(await sandbox.read(vesting, "isSigner(address)", [SIGNERS[4]]), 0n);
  assert.equal(await sandbox.read(vesting, "isSigner(address)", [NEW]), 1n);
  const signers = await sandbox.call(vesting, "getSigners()");
  assert.equal(signers[4], BigInt(word(NEW)));
  await sandbox.expectRevert(vesting, "confirm(uint256)", [pending], SIGNERS[4], "Vesting: not signer");

  assert.equal(await sandbox.read(vesting, "confirmationCount(uint256)", [pending]), 2n);
  await sandbox.expectRevert(vesting, "execute(uint256)", [pending], SIGNERS[0], "Vesting: not enough confirmations");
  await sandbox.call(vesting, "confirm(uint256)", [pending], NEW);
  await sandbox.call(vesting, "execute(uint256)", [pending], NEW);
});

// ------------------------------------------------------------------ TGE

test("TGE: must be in the future, needs the full 10B funded, and nothing vests before it", async () => {
  await deployTokenAndVesting({ fund: false });
  await sandbox.expectRevert(vesting, "proposeSetTGE(uint256)", [sandbox.timestamp - 1n], SIGNERS[0],
    "Vesting: TGE in past");
  await executeExpectRevert("proposeSetTGE(uint256)", [sandbox.timestamp + DAY], "Vesting: not fully funded");

  await sandbox.call(token, "transfer(address,uint256)", [vesting, SUPPLY]);
  await addAllocations(B.BOUNTIES, [ALICE], [M]);
  await sandbox.expectRevert(vesting, "claim(uint8)", [B.BOUNTIES], ALICE, "Vesting: nothing to claim");
  assert.equal(await sandbox.read(vesting, "treasuryAvailable(uint8)", [B.LIQUIDITY]), 0n);

  await setTge(DAY);
  sandbox.timestamp = tge - 1n;
  assert.equal(await sandbox.read(vesting, "claimableOf(uint8,address)", [B.BOUNTIES, ALICE]), 0n);
  sandbox.timestamp = tge;
  assert.equal(await sandbox.read(vesting, "claimableOf(uint8,address)", [B.BOUNTIES, ALICE]), M);
});

// ------------------------------------------------------------------ schedules

test("schedule: every bucket matches the reference model at every month 0-50", async () => {
  await deployTokenAndVesting();
  const amount = 1_234_567n * E18 + 89n; // odd amount to exercise rounding
  for (const bucket of BENEFICIARY_BUCKETS) await addAllocations(bucket, [ALICE], [amount]);
  await setTge();

  for (let month = 0n; month <= 50n; month++) {
    for (const offset of [0n, MONTH - 1n]) {
      sandbox.timestamp = tge + month * MONTH + offset;
      for (const bucket of BENEFICIARY_BUCKETS) {
        assert.equal(await sandbox.read(vesting, "vestedOf(uint8,address)", [bucket, ALICE]),
          expectedVested(bucket, amount, month), `bucket ${bucket} month ${month}`);
      }
      for (const bucket of TREASURY_BUCKETS) {
        assert.equal(await sandbox.read(vesting, "treasuryVested(uint8)", [bucket]),
          expectedVested(bucket, SCHEDULE[bucket][0], month), `treasury ${bucket} month ${month}`);
      }
    }
  }
});

test("schedule: spot values from the published vesting terms", async () => {
  await deployTokenAndVesting();
  for (const bucket of BENEFICIARY_BUCKETS) await addAllocations(bucket, [ALICE], [1000n * E18]);
  await setTge();
  const vested = (bucket) => sandbox.read(vesting, "vestedOf(uint8,address)", [bucket, ALICE]);
  const pct = (n) => n * 10n * E18; // n% of 1000 QS

  atMonth(0n);
  assert.equal(await vested(B.PUBLIC_T1), pct(10n));      // Tier 1: 10% at TGE
  assert.equal(await vested(B.PUBLIC_T2), pct(15n));      // Tier 2: 15% at TGE
  assert.equal(await vested(B.PUBLIC_T3), pct(20n));      // Tier 3: 20% at TGE
  assert.equal(await vested(B.BOUNTIES), pct(100n));      // bounties: all at TGE
  for (const b of [B.PRIVATE_A, B.PRIVATE_B, B.TEAM, B.PRE_SEED]) assert.equal(await vested(b), 0n);

  atMonth(3n);
  assert.equal(await vested(B.PUBLIC_T1), pct(10n));      // 3-month cliff: still 10%
  atMonth(4n);
  assert.equal(await vested(B.PUBLIC_T1), pct(20n));      // first of 9 monthly steps: 10% + 90%/9
  atMonth(6n);
  assert.equal(await vested(B.PUBLIC_T3), pct(100n));     // Tier 3 done after 6 months
  assert.equal(await vested(B.PRIVATE_B), 0n);            // Tier B cliff ends at month 6
  atMonth(8n);
  assert.equal(await vested(B.PUBLIC_T2), pct(100n));     // Tier 2 done after 8 months
  atMonth(12n);
  assert.equal(await vested(B.PUBLIC_T1), pct(100n));     // Tier 1 done at 3 + 9
  assert.equal(await vested(B.PRIVATE_A), 0n);            // 12-month cliffs
  assert.equal(await vested(B.TEAM), 0n);
  assert.equal(await vested(B.PRE_SEED), 0n);
  atMonth(24n);
  assert.equal(await vested(B.PRIVATE_B), pct(100n));     // 6 + 18
  assert.equal(await vested(B.PRE_SEED), pct(50n));       // 12 of 24 linear months
  atMonth(30n);
  assert.equal(await vested(B.PRIVATE_A), pct(100n));     // 12 + 18
  atMonth(36n);
  assert.equal(await vested(B.PRE_SEED), pct(100n));      // 12 + 24
  atMonth(47n);
  assert.ok((await vested(B.TEAM)) < pct(100n));
  atMonth(48n);
  assert.equal(await vested(B.TEAM), pct(100n));          // 12 + 36
});

test("schedule: reproduces the published circulating-supply table", async () => {
  await deployTokenAndVesting();
  // Fill every beneficiary bucket completely, as if all tiers sold out.
  for (const bucket of BENEFICIARY_BUCKETS) await addAllocations(bucket, [ALICE], [SCHEDULE[bucket][0]]);
  await setTge();

  // The published table counts only the 5.8% of liquidity paired at TGE; the
  // contract makes the whole 20% liquidity bucket available to the multisig.
  const LIQUIDITY_HELD_BACK = 1420n * M;
  // Percent of supply, in basis points: TGE, month 6, 12, 24, 36, 48.
  const published = { 0n: 905n, 6n: 1774n, 12n: 3097n, 24n: 6913n, 36n: 8313n, 48n: 8580n };
  for (const [month, bps] of Object.entries(published)) {
    atMonth(BigInt(month));
    let total = 0n;
    for (const bucket of BENEFICIARY_BUCKETS) {
      total += await sandbox.read(vesting, "vestedOf(uint8,address)", [bucket, ALICE]);
    }
    for (const bucket of TREASURY_BUCKETS) total += await sandbox.read(vesting, "treasuryVested(uint8)", [bucket]);
    const circulating = total - LIQUIDITY_HELD_BACK;
    // The table is rounded to 0.01%, so allow half a basis point either way.
    const diff = circulating * 10000n - bps * SUPPLY;
    const tolerance = SUPPLY / 2n;
    assert.ok(diff <= tolerance && diff >= -tolerance,
      `month ${month}: ${Number((circulating * 1000000n) / SUPPLY) / 10000}% vs published ${Number(bps) / 100}%`);
  }
});

// ------------------------------------------------------------------ allocations and claims

test("allocations: validated, capped by the bucket, additive, and only for beneficiary buckets", async () => {
  await deployTokenAndVesting();
  await sandbox.expectRevert(vesting, "proposeAddAllocations(uint8,address[],uint256[])",
    [B.RESERVES, [ALICE], [1n]], SIGNERS[0], "Vesting: not beneficiary bucket");
  await sandbox.expectRevert(vesting, "proposeAddAllocations(uint8,address[],uint256[])",
    [13n, [ALICE], [1n]], SIGNERS[0], "Vesting: not beneficiary bucket");
  await sandbox.expectRevert(vesting, "proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [ALICE, BOB], [1n]], SIGNERS[0], "Vesting: length mismatch");
  await sandbox.expectRevert(vesting, "proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [], []], SIGNERS[0], "Vesting: bad batch size");
  const tooMany = Array.from({ length: 101 }, () => ALICE);
  await sandbox.expectRevert(vesting, "proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, tooMany, tooMany.map(() => 1n)], SIGNERS[0], "Vesting: bad batch size");

  await executeExpectRevert("proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [ALICE, word(0n)], [1n, 1n]], "Vesting: zero beneficiary");
  await executeExpectRevert("proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [ALICE], [0n]], "Vesting: zero amount");
  await executeExpectRevert("proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [ALICE], [800n * M + 1n]], "Vesting: exceeds bucket");

  await addAllocations(B.TEAM, [ALICE, BOB], [300n * M, 200n * M]);
  await addAllocations(B.TEAM, [ALICE], [100n * M]);
  assert.equal(await sandbox.read(vesting, "allocationOf(uint8,address)", [B.TEAM, ALICE]), 400n * M);
  assert.equal(await sandbox.read(vesting, "allocatedTotal(uint8)", [B.TEAM]), 600n * M);
  assert.equal(await sandbox.read(vesting, "unallocated(uint8)", [B.TEAM]), 200n * M);
  await executeExpectRevert("proposeAddAllocations(uint8,address[],uint256[])",
    [B.TEAM, [BOB], [200n * M + 1n]], "Vesting: exceeds bucket");

  // A full batch of 100 fits.
  const many = Array.from({ length: 100 }, (_, i) => account(0x60 + (i % 0x90)));
  await addAllocations(B.BOUNTIES, many, many.map(() => E18));
});

test("claims: pay only what has vested, once, and claimAll sweeps every bucket", async () => {
  await deployTokenAndVesting();
  await addAllocations(B.PUBLIC_T3, [ALICE], [100n * E18]);
  await addAllocations(B.BOUNTIES, [ALICE], [7n * E18]);
  await addAllocations(B.TEAM, [BOB], [360n * E18]);
  await setTge();

  atMonth(0n);
  await sandbox.call(vesting, "claim(uint8)", [B.PUBLIC_T3], ALICE);
  assert.equal(await balanceOf(ALICE), 20n * E18);
  await sandbox.expectRevert(vesting, "claim(uint8)", [B.PUBLIC_T3], ALICE, "Vesting: nothing to claim");
  await sandbox.expectRevert(vesting, "claim(uint8)", [B.TEAM], BOB, "Vesting: nothing to claim");
  await sandbox.expectRevert(vesting, "claim(uint8)", [B.TEAM], OUTSIDER, "Vesting: nothing to claim");
  await sandbox.expectRevert(vesting, "claim(uint8)", [B.RESERVES], ALICE, "Vesting: not beneficiary bucket");

  atMonth(3n);
  await sandbox.call(vesting, "claimAll()", [], ALICE); // T3 months 1-3 + bounties
  assert.equal(await balanceOf(ALICE), 20n * E18 + 40n * E18 + 7n * E18);
  await sandbox.expectRevert(vesting, "claimAll()", [], ALICE, "Vesting: nothing to claim");

  atMonth(13n);
  await sandbox.call(vesting, "claim(uint8)", [B.TEAM], BOB);
  assert.equal(await balanceOf(BOB), 10n * E18); // 1 of 36 months
  atMonth(100n);
  await sandbox.call(vesting, "claimAll()", [], ALICE);
  await sandbox.call(vesting, "claimAll()", [], BOB);
  assert.equal(await balanceOf(ALICE), 107n * E18);
  assert.equal(await balanceOf(BOB), 360n * E18);
  assert.equal(await sandbox.read(vesting, "claimedTotal(uint8)", [B.TEAM]), 360n * E18);
});

// ------------------------------------------------------------------ treasury

test("treasury: multisig releases up to the vested amount, never more", async () => {
  await deployTokenAndVesting();
  await sandbox.expectRevert(vesting, "proposeTreasuryRelease(uint8,address,uint256)",
    [B.TEAM, TREASURY_WALLET, 1n], SIGNERS[0], "Vesting: not treasury bucket");
  await sandbox.expectRevert(vesting, "proposeTreasuryRelease(uint8,address,uint256)",
    [B.RESERVES, word(0n), 1n], SIGNERS[0], "Vesting: bad release");
  await sandbox.expectRevert(vesting, "proposeTreasuryRelease(uint8,address,uint256)",
    [B.RESERVES, TREASURY_WALLET, 0n], SIGNERS[0], "Vesting: bad release");
  await sandbox.expectRevert(vesting, "proposeTreasuryRelease(uint8,address,uint256)",
    [B.LIQUIDITY, TREASURY_WALLET, 1n], OUTSIDER, "Vesting: not signer");

  await executeExpectRevert("proposeTreasuryRelease(uint8,address,uint256)",
    [B.LIQUIDITY, TREASURY_WALLET, 1n], "Vesting: exceeds vested"); // before TGE
  await setTge();
  atMonth(0n);
  await passAndExecute("proposeTreasuryRelease(uint8,address,uint256)", [B.LIQUIDITY, TREASURY_WALLET, 580n * M]);
  assert.equal(await balanceOf(TREASURY_WALLET), 580n * M);
  await executeExpectRevert("proposeTreasuryRelease(uint8,address,uint256)",
    [B.RESERVES, TREASURY_WALLET, 1n], "Vesting: exceeds vested"); // 12-month lock

  atMonth(18n); // reserves: 12-month lock then 6 of 24 months
  const available = await sandbox.read(vesting, "treasuryAvailable(uint8)", [B.RESERVES]);
  assert.equal(available, 250n * M);
  await executeExpectRevert("proposeTreasuryRelease(uint8,address,uint256)",
    [B.RESERVES, TREASURY_WALLET, available + 1n], "Vesting: exceeds vested");
  await passAndExecute("proposeTreasuryRelease(uint8,address,uint256)", [B.RESERVES, TREASURY_WALLET, available]);
  assert.equal(await sandbox.read(vesting, "treasuryAvailable(uint8)", [B.RESERVES]), 0n);
  assert.equal(await sandbox.read(vesting, "treasuryReleased(uint8)", [B.RESERVES]), 250n * M);
});

// ------------------------------------------------------------------ roll and unsold

test("Private Tier A -> B roll: only before TGE and only unallocated tokens", async () => {
  await deployTokenAndVesting();
  await addAllocations(B.PRIVATE_A, [ALICE], [700n * M]);
  await executeExpectRevert("proposeRollPrivateAToB(uint256)", [50n * M + 1n], "Vesting: exceeds unallocated A");
  await passAndExecute("proposeRollPrivateAToB(uint256)", [50n * M]);
  assert.equal((await sandbox.call(vesting, "buckets(uint256)", [B.PRIVATE_A]))[0], 700n * M);
  assert.equal((await sandbox.call(vesting, "buckets(uint256)", [B.PRIVATE_B]))[0], 800n * M);
  assert.equal(await sandbox.read(vesting, "unallocated(uint8)", [B.PRIVATE_A]), 0n);

  // Rolled tokens follow Tier B's schedule.
  await addAllocations(B.PRIVATE_B, [BOB], [800n * M]);
  await setTge();
  await sandbox.expectRevert(vesting, "proposeRollPrivateAToB(uint256)", [1n], SIGNERS[0], "Vesting: TGE already set");
  atMonth(24n);
  await sandbox.call(vesting, "claim(uint8)", [B.PRIVATE_B], BOB);
  assert.equal(await balanceOf(BOB), 800n * M);
});

test("unsold public-tier tokens: locked for 12 months after TGE, then multisig-releasable", async () => {
  await deployTokenAndVesting();
  await addAllocations(B.PUBLIC_T2, [ALICE], [400n * M]);
  await sandbox.expectRevert(vesting, "proposeReleaseUnsold(uint8,address,uint256)",
    [B.TEAM, TREASURY_WALLET, 1n], SIGNERS[0], "Vesting: not public tier");
  await executeExpectRevert("proposeReleaseUnsold(uint8,address,uint256)",
    [B.PUBLIC_T2, TREASURY_WALLET, 1n], "Vesting: unsold still locked"); // no TGE yet
  await setTge();
  sandbox.timestamp = tge + 12n * MONTH - 1n;
  await executeExpectRevert("proposeReleaseUnsold(uint8,address,uint256)",
    [B.PUBLIC_T2, TREASURY_WALLET, 1n], "Vesting: unsold still locked");
  sandbox.timestamp = tge + 12n * MONTH;
  await executeExpectRevert("proposeReleaseUnsold(uint8,address,uint256)",
    [B.PUBLIC_T2, TREASURY_WALLET, 100n * M + 1n], "Vesting: exceeds unsold");
  await passAndExecute("proposeReleaseUnsold(uint8,address,uint256)", [B.PUBLIC_T2, TREASURY_WALLET, 100n * M]);
  assert.equal(await balanceOf(TREASURY_WALLET), 100n * M);
  // Buyers keep their full allocation.
  await sandbox.call(vesting, "claim(uint8)", [B.PUBLIC_T2], ALICE);
  assert.equal(await balanceOf(ALICE), 400n * M);
});

// ------------------------------------------------------------------ end to end

test("end to end: every token leaves the contract by month 48 and none is stranded", async () => {
  await deployTokenAndVesting();
  for (const bucket of BENEFICIARY_BUCKETS) {
    const half = SCHEDULE[bucket][0] / 2n;
    await addAllocations(bucket, [ALICE, BOB], [half, SCHEDULE[bucket][0] - half]);
  }
  await setTge();
  for (const month of [0n, 1n, 7n, 13n, 25n, 37n, 48n]) {
    atMonth(month);
    for (const who of [ALICE, BOB]) {
      const result = await sandbox.tryCall(vesting, "claimAll()", [], who);
      assert.ok(result.ok || result.reason === "Vesting: nothing to claim");
    }
    for (const bucket of TREASURY_BUCKETS) {
      const available = await sandbox.read(vesting, "treasuryAvailable(uint8)", [bucket]);
      if (available > 0n) {
        await passAndExecute("proposeTreasuryRelease(uint8,address,uint256)", [bucket, TREASURY_WALLET, available]);
      }
    }
  }
  assert.equal(await balanceOf(vesting), 0n);
  assert.equal((await balanceOf(ALICE)) + (await balanceOf(BOB)) + (await balanceOf(TREASURY_WALLET)), SUPPLY);
});

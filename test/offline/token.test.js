// Offline checks for QuantumSwapToken (contracts/QuantumSwapToken.sol).
// Runs in an in-process EVM: `npm run test:offline`. No devnet needed.

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Sandbox, account, artifact, str, word, MAX_UINT256 } = require("./harness");

const E18 = 10n ** 18n;
const SUPPLY = 10_000_000_000n * E18;
const tokenArtifact = () => artifact("contracts/QuantumSwapToken.sol", "QuantumSwapToken");

const OTHER = account(0x22);
const SPENDER = account(0x33);

let sandbox;
let token;
beforeEach(async () => {
  sandbox = await Sandbox.create();
  token = await sandbox.deploy(tokenArtifact(), [str("QuantumSwap"), str("QS"), 10_000_000_000n, 18n]);
});

function decodeString(words) {
  // words: [offset, length, data...]
  const length = Number(words[1]);
  const hex = words.slice(2).map((w) => w.toString(16).padStart(64, "0")).join("");
  return Buffer.from(hex.slice(0, length * 2), "hex").toString("utf8");
}

test("metadata and fixed supply minted to the deployer", async () => {
  assert.equal(decodeString(await sandbox.call(token, "name()")), "QuantumSwap");
  assert.equal(decodeString(await sandbox.call(token, "symbol()")), "QS");
  assert.equal(await sandbox.read(token, "decimals()"), 18n);
  assert.equal(await sandbox.read(token, "totalSupply()"), SUPPLY);
  assert.equal(await sandbox.read(token, "balanceOf(address)", [sandbox.sender]), SUPPLY);
});

test("transfer moves balance and rejects overdraft and the zero address", async () => {
  await sandbox.call(token, "transfer(address,uint256)", [OTHER, 5n * E18]);
  assert.equal(await sandbox.read(token, "balanceOf(address)", [OTHER]), 5n * E18);
  assert.equal(await sandbox.read(token, "balanceOf(address)", [sandbox.sender]), SUPPLY - 5n * E18);

  await sandbox.expectRevert(token, "transfer(address,uint256)", [sandbox.sender, 5n * E18 + 1n], OTHER,
    "ERC20: insufficient balance");
  await sandbox.expectRevert(token, "transfer(address,uint256)", [word(0n), 1n], undefined,
    "ERC20: transfer to zero address");
  assert.equal(await sandbox.read(token, "totalSupply()"), SUPPLY);
});

test("approve / transferFrom spend allowance, including a max allowance", async () => {
  await sandbox.call(token, "approve(address,uint256)", [SPENDER, 10n * E18]);
  assert.equal(await sandbox.read(token, "allowance(address,address)", [sandbox.sender, SPENDER]), 10n * E18);

  await sandbox.call(token, "transferFrom(address,address,uint256)", [sandbox.sender, OTHER, 4n * E18], SPENDER);
  assert.equal(await sandbox.read(token, "allowance(address,address)", [sandbox.sender, SPENDER]), 6n * E18);
  assert.equal(await sandbox.read(token, "balanceOf(address)", [OTHER]), 4n * E18);

  await sandbox.expectRevert(token, "transferFrom(address,address,uint256)", [sandbox.sender, OTHER, 6n * E18 + 1n],
    SPENDER, "ERC20: insufficient allowance");

  await sandbox.call(token, "approve(address,uint256)", [SPENDER, MAX_UINT256]);
  await sandbox.call(token, "transferFrom(address,address,uint256)", [sandbox.sender, OTHER, E18], SPENDER);
  // This token decrements even a max allowance (no infinite-approval special case).
  assert.equal(await sandbox.read(token, "allowance(address,address)", [sandbox.sender, SPENDER]), MAX_UINT256 - E18);
});

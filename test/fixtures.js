// Devnet fixtures for the QS token and vesting contracts.
const path = require("node:path");
const {
  assert,
  qc,
  getContext,
  compileContract,
  deploy,
  send,
  parseEvents,
  newFundedWallet,
  sleep,
} = require("./helpers");

const CONTRACTS = path.resolve(__dirname, "..", "contracts");
const RPC_URL = process.env.QC_RPC_URL || "http://127.0.0.1:18545";

const E18 = 10n ** 18n;
const M = 1_000_000n * E18;
const SUPPLY = 10_000n * M;

const BUCKET = {
  LIQUIDITY: 0, PUBLIC_T1: 1, PUBLIC_T2: 2, PUBLIC_T3: 3, PRIVATE_A: 4, PRIVATE_B: 5,
  RESERVES: 6, PLATFORM: 7, DEV_GRANTS: 8, FOUNDATION: 9, TEAM: 10, PRE_SEED: 11, BOUNTIES: 12,
};

function tokenArtifact() {
  return compileContract(path.join(CONTRACTS, "QuantumSwapToken.sol"), "QuantumSwapToken");
}

function vestingArtifact() {
  return compileContract(path.join(CONTRACTS, "QuantumSwapVesting.sol"), "QuantumSwapVesting");
}

async function deployToken(name = "QuantumSwap", symbol = "QS", wholeSupply = 10_000_000_000n, decimals = 18) {
  return deploy(tokenArtifact(), [name, symbol, wholeSupply, decimals]);
}

// Five freshly funded signer wallets (each pays its own gas on the devnet).
async function newSigners(count = 5) {
  const signers = [];
  for (let i = 0; i < count; i++) signers.push(await newFundedWallet());
  return signers;
}

// Deploys token + vesting and moves the full supply into the vesting contract.
async function deployTokenAndVesting({ fund = true } = {}) {
  const { wallet } = await getContext();
  const token = await deployToken();
  const signers = await newSigners();
  const vesting = await deploy(vestingArtifact(), [token.target, signers.map((s) => s.address)]);
  if (fund) await send(token.transfer(vesting.target, SUPPLY, { gasLimit: 200_000n }));
  return { wallet, token, vesting, signers };
}

// Sends a propose* call as signers[0] and returns the new proposal id.
async function propose(vesting, signer, method, args) {
  const receipt = await send(vesting.connect(signer)[method](...args, { gasLimit: 3_000_000n }));
  const [event] = parseEvents(receipt, vesting, "ProposalCreated");
  assert.ok(event, "ProposalCreated event missing");
  return BigInt(event.args[0]);
}

// Proposes as signers[0], confirms as signers[1] and [2], executes as signers[0].
async function passAndExecute(vesting, signers, method, args) {
  const id = await propose(vesting, signers[0], method, args);
  await send(vesting.connect(signers[1]).confirm(id, { gasLimit: 300_000n }));
  await send(vesting.connect(signers[2]).confirm(id, { gasLimit: 300_000n }));
  const receipt = await send(vesting.connect(signers[0]).execute(id, { gasLimit: 5_000_000n }));
  return { id, receipt };
}

// Latest block timestamp, read straight from the RPC.
async function chainTime() {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return BigInt(body.result.timestamp);
}

// Waits until the chain's latest block timestamp is at least `timestamp`.
async function waitForChainTime(timestamp, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainTime()) >= timestamp) return;
    await sleep(2000);
  }
  throw new Error(`chain time did not reach ${timestamp} within ${timeoutMs / 1000}s`);
}

// Sets TGE `leadSeconds` ahead of chain time through the multisig, then waits for it.
async function setTgeAndWait(vesting, signers, leadSeconds = 60n) {
  const tge = (await chainTime()) + leadSeconds;
  await passAndExecute(vesting, signers, "proposeSetTGE", [tge]);
  await waitForChainTime(tge);
  return tge;
}

module.exports = {
  qc,
  E18,
  M,
  SUPPLY,
  BUCKET,
  tokenArtifact,
  vestingArtifact,
  deployToken,
  newSigners,
  deployTokenAndVesting,
  propose,
  passAndExecute,
  chainTime,
  waitForChainTime,
  setTgeAndWait,
};

// QuantumSwapToken against a live QuantumCoin devnet (scripts/devnet.js).
const { test, before } = require("node:test");
const {
  assert,
  getContext,
  send,
  expectRevert,
  staticCall,
  scalar,
  parseEvents,
  newFundedWallet,
  MaxUint256,
} = require("./helpers");
const { E18, SUPPLY, deployToken, qc } = require("./fixtures");

const TEST_AMOUNT = 10n * E18;

let wallet;
let other;
before(async () => {
  ({ wallet } = await getContext());
  other = await newFundedWallet();
});

test("name, symbol, decimals, totalSupply, balanceOf", async () => {
  const token = await deployToken();
  assert.equal(scalar(await token.name()), "QuantumSwap");
  assert.equal(scalar(await token.symbol()), "QS");
  assert.equal(BigInt(scalar(await token.decimals())), 18n);
  assert.equal(scalar(await token.totalSupply()), SUPPLY);
  assert.equal(scalar(await token.balanceOf(wallet.address)), SUPPLY);
});

test("transfer, including 32-byte recipients and failure cases", async () => {
  const token = await deployToken();
  const receipt = await send(token.transfer(other.address, TEST_AMOUNT, { gasLimit: 200_000n }));
  const [transfer] = parseEvents(receipt, token, "Transfer");
  assert.ok(transfer, "Transfer event missing");
  assert.equal(String(transfer.args[0]).toLowerCase(), wallet.address.toLowerCase());
  assert.equal(String(transfer.args[1]).toLowerCase(), other.address.toLowerCase());
  assert.equal(BigInt(transfer.args[2]), TEST_AMOUNT);
  assert.equal(scalar(await token.balanceOf(other.address)), TEST_AMOUNT);
  assert.equal(scalar(await token.balanceOf(wallet.address)), SUPPLY - TEST_AMOUNT);

  await expectRevert(staticCall(token, "transfer", [other.address, SUPPLY]), "ERC20: insufficient balance");
  await expectRevert(staticCall(token, "transfer", [qc.ZeroAddress, 1n]), "ERC20: transfer to zero address");
});

test("approve and transferFrom", async () => {
  const token = await deployToken();
  const receipt = await send(token.approve(other.address, TEST_AMOUNT, { gasLimit: 200_000n }));
  const [approval] = parseEvents(receipt, token, "Approval");
  assert.ok(approval, "Approval event missing");
  assert.equal(BigInt(approval.args[2]), TEST_AMOUNT);
  assert.equal(scalar(await token.allowance(wallet.address, other.address)), TEST_AMOUNT);

  await send(token.connect(other).transferFrom(wallet.address, other.address, TEST_AMOUNT, { gasLimit: 200_000n }));
  assert.equal(scalar(await token.allowance(wallet.address, other.address)), 0n);
  assert.equal(scalar(await token.balanceOf(other.address)), TEST_AMOUNT);
  await expectRevert(
    staticCall(token, "transferFrom", [wallet.address, other.address, 1n], { from: other.address }),
    "ERC20: insufficient allowance"
  );

  await send(token.approve(other.address, MaxUint256, { gasLimit: 200_000n }));
  await send(token.connect(other).transferFrom(wallet.address, other.address, TEST_AMOUNT, { gasLimit: 200_000n }));
  assert.equal(scalar(await token.allowance(wallet.address, other.address)), MaxUint256 - TEST_AMOUNT);
});

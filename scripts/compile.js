// Compiles the QS token and vesting contracts with the pinned QuantumCoin
// compiler (@quantumcoin/solc 0.7.6, 32-byte addresses) and writes
// NAME.abi / NAME.bin / NAME.bin-runtime into build/.
//
// Usage: node scripts/compile.js   (or: npm run compile)

const path = require("node:path");
const qcSolc = require("./qc-solc");

const root = path.resolve(__dirname, "..");

const CONTRACTS = ["QuantumSwapToken", "QuantumSwapVesting"];

const output = qcSolc.compile([
  path.join(root, "contracts", "QuantumSwapToken.sol"),
  path.join(root, "contracts", "QuantumSwapVesting.sol"),
]);

// Surface compiler warnings; compile() already throws on errors.
for (const warning of (output.errors || []).filter((e) => e.severity !== "error")) {
  console.warn(warning.formattedMessage || warning.message);
}

const written = qcSolc.writeArtifacts(output, path.join(root, "build"), CONTRACTS);
for (const name of CONTRACTS) {
  if (!written.includes(name)) throw new Error(`compile: ${name} was not produced`);
}
console.log(`QuantumSwap token and vesting contracts compiled OK (${qcSolc.compilerVersion()})`);

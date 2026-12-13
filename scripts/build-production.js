// Builds the production QS token and vesting artifacts with @quantumcoin/solc
// and writes a reproducibility manifest (compiler, settings, source commit,
// source and artifact SHA-256 hashes), so anyone can rebuild and compare the
// bytecode that was deployed. Optionally generates Go bindings with abigen2.
//
// Usage: node scripts/build-production.js   (or: npm run build:production)
//   QS_PRODUCTION_DIR  output directory (default build/production)
//   ABIGEN_PATH        abigen2 binary; Go bindings are generated only when set
//
// Refuses to build unless the compiler is the pinned release, the offline
// checks (test/offline, run by scripts/offline-checks.js) pass, and the
// contract sources have no uncommitted changes: the token and the vesting
// contract are immutable once deployed, so this is the last check before them.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const qcSolc = require("./qc-solc");
const { runOfflineChecks } = require("./offline-checks");

const root = path.resolve(__dirname, "..");
const outDir = path.resolve(process.env.QS_PRODUCTION_DIR || path.join(root, "build", "production"));

const SOURCES = ["contracts/QuantumSwapToken.sol", "contracts/QuantumSwapVesting.sol"];
const CONTRACTS = [
  { name: "QuantumSwapToken", goPackage: "qstoken" },
  { name: "QuantumSwapVesting", goPackage: "qsvesting" },
];

function git(...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// --- gates ---
qcSolc.assertPinnedCompiler();

const dirtySources = git("status", "--porcelain", "--", ...SOURCES);
if (dirtySources.length > 0 && process.env.QS_ALLOW_DIRTY !== "1") {
  console.error(`build-production: uncommitted changes in contract sources:\n${dirtySources}`);
  console.error("Commit them first (or set QS_ALLOW_DIRTY=1 for a non-release build).");
  process.exit(1);
}

if (!runOfflineChecks()) {
  console.error("build-production: offline checks failed; refusing to build production artifacts");
  process.exit(1);
}

// --- compile ---
const output = qcSolc.compile(SOURCES.map((source) => path.join(root, source)));
const written = qcSolc.writeArtifacts(output, outDir, CONTRACTS.map((c) => c.name));
for (const { name } of CONTRACTS) {
  if (!written.includes(name)) throw new Error(`build-production: ${name} was not produced`);
}

// --- optional Go bindings ---
const goBindings = {};
if (process.env.ABIGEN_PATH) {
  for (const { name, goPackage } of CONTRACTS) {
    const goDir = path.join(outDir, goPackage);
    fs.mkdirSync(goDir, { recursive: true });
    const goFile = path.join(goDir, `${name}.go`);
    execFileSync(
      process.env.ABIGEN_PATH,
      [
        "--bin", path.join(outDir, `${name}.bin`),
        "--abi", path.join(outDir, `${name}.abi`),
        "--pkg", goPackage,
        "--out", goFile,
      ],
      { stdio: "inherit" }
    );
    goBindings[path.relative(outDir, goFile).split(path.sep).join("/")] = sha256(goFile);
  }
}

// --- reproducibility manifest ---
const sourceSha256 = {};
for (const source of SOURCES) sourceSha256[source] = sha256(path.join(root, source));

const artifactSha256 = {};
for (const { name } of CONTRACTS) {
  for (const ext of ["bin", "bin-runtime", "abi"]) {
    artifactSha256[`${name}.${ext}`] = sha256(path.join(outDir, `${name}.${ext}`));
  }
}

const manifest = {
  compiler: qcSolc.compilerVersion(),
  compilerPackage: "@quantumcoin/solc",
  optimizer: { enabled: true, runs: 999999 },
  metadataHash: "none",
  source: {
    commit: git("rev-parse", "HEAD"),
    contractSourcesClean: dirtySources.length === 0,
  },
  sourceSha256,
  artifactSha256,
  ...(Object.keys(goBindings).length > 0 ? { goBindingsSha256: goBindings } : {}),
};

const manifestPath = path.join(outDir, "production-manifest.json");
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote reproducible QS token and vesting artifacts and manifest to ${outDir}`);

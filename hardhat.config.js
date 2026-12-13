require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

const { subtask, task } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, TASK_TEST } = require("hardhat/builtin-tasks/task-names");
const solc = require("solc");

// Use the locked solc-js package on clean installs, including offline rebuilds.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD).setAction(({ solcVersion }) => {
  const longVersion = solc.version();
  if (solcVersion !== "0.8.24" || !longVersion.startsWith("0.8.24+commit.e11b9ed9.")) {
    throw new Error(`Unexpected Solidity compiler: ${longVersion} (requested ${solcVersion})`);
  }
  return { compilerPath: require.resolve("solc/soljson.js"), isSolcJs: true, version: solcVersion, longVersion };
});

// ForwardVault resolves wrapped native by chain ID. Both options are isolated
// in-memory EVMs. No public RPC, external accounts or remote signer is used.
const chainId = Number(process.env.OPENFOUR_LOCAL_CHAIN_ID || 97);
if (![97, 46630].includes(chainId)) throw new Error("Choose local test chain ID 97 or 46630");

task(TASK_TEST).setAction(async (args, hre, runSuper) => {
  if (hre.network.name !== "hardhat") throw new Error("Tests require the isolated in-memory Hardhat network");
  return runSuper(args);
});

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true },
  },
  networks: { hardhat: { chainId, initialBaseFeePerGas: 0 } },
};

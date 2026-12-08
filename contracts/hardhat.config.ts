import { configVariable, defineConfig } from "hardhat/config";

/**
 * Elysium mainnet is chain 99901 (HYPE gas). The local network is chain 31337; every EIP-712 domain and pact
 * id includes the chain id, so nothing signed on one chain is valid on another.
 *
 * The EVM target is `cancun`: OpenZeppelin 5.6 uses MCOPY. The deploy script checks that the target chain
 * executes Cancun opcodes (PUSH0, MCOPY, TSTORE) before it deploys anything.
 */
export default defineConfig({
  paths: {
    sources: "./src",
    tests: { solidity: "./test" },
  },
  solidity: {
    profiles: {
      default: {
        version: "0.8.28",
        settings: { optimizer: { enabled: true, runs: 10_000 }, evmVersion: "cancun", viaIR: false },
      },
    },
  },
  test: {
    solidity: {
      fsPermissions: { readFile: ["./fixtures/permit2.runtime.hex"] },
      fuzz: { runs: 512 },
    },
  },
  networks: {
    hardhat: { type: "edr-simulated", chainType: "generic", chainId: 31337 },
    elysium: {
      type: "http",
      chainType: "generic",
      url: configVariable("ELYSIUM_RPC_URL"),
      accounts: [configVariable("DEPLOYER_PRIVATE_KEY")],
    },
  },
});

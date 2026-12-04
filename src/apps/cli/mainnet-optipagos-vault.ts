/** INF-05: prepare one unsigned creation or verify its receipt. No signing or database access. */
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BaseError, createPublicClient, encodeDeployData, erc20Abi, getAddress, getContractAddress,
  http, keccak256, parseAbi, parseUnits, zeroAddress, type Hex,
} from "viem";
import { avalanche } from "viem/chains";
import { AVALANCHE_MAINNET } from "../../config/networks.ts";
import { assertPreparationOnlyEnv, EVM_ARTIFACT_PATHS, readEvmArtifact, runtimeMatchesArtifact, sha256File } from "../../mainnet/deployment.ts";
import { RelayerClient, RelayerHttpError } from "../../modules/relayer/client.ts";
import { LEGACY_TENANT_ID } from "../../modules/tenants/ports.ts";

const vaultAbi = parseAbi([
  "function usdc() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function operator() view returns (address)",
  "function maxPerDisbursement() view returns (uint256)",
  "function dailyLimit() view returns (uint256)",
  "function paused() view returns (bool)",
  "function availableToday() view returns (uint256)",
]);

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function address(value: string | undefined, name: string): Hex {
  if (!value || !/^0x[0-9a-fA-F]{40}$/.test(value) || value === zeroAddress) {
    throw new Error(`${name} must be a nonzero EVM address`);
  }
  return getAddress(value);
}

function amount(value: string | undefined, name: string, decimals: number): bigint {
  if (!value || !new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`).test(value)) {
    throw new Error(`${name} must be a decimal amount with at most ${decimals} fractional digits`);
  }
  const atomic = parseUnits(value, decimals);
  if (atomic <= 0n || atomic >= 2n ** 256n) throw new Error(`${name} is outside the allowed range`);
  return atomic;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, (_, item: unknown) => typeof item === "bigint" ? item.toString() : item, 2));
}

async function run(): Promise<void> {
  const { positionals: [command, ...extra], values } = parseArgs({
    allowPositionals: true,
    options: {
      tenant: { type: "string" }, deployer: { type: "string" }, owner: { type: "string" },
      operator: { type: "string" }, relayer: { type: "string" },
      "signer-mode": { type: "string" }, max: { type: "string" }, daily: { type: "string" },
      tx: { type: "string" }, paused: { type: "string" },
      "min-avax": { type: "string" }, "min-usdc": { type: "string" },
    },
  });
  if (extra.length || (command !== "plan" && command !== "verify")) {
    throw new Error("use plan or verify as documented in deploy/OPTIPAGOS_VAULT.md");
  }
  assertPreparationOnlyEnv(process.env);
  const tenantId = required(values.tenant, "--tenant");
  if (!/^tenant_[a-zA-Z0-9_-]+$/.test(tenantId) || tenantId === LEGACY_TENANT_ID) {
    throw new Error("--tenant must identify the existing non-legacy Optipagos tenant");
  }
  const deployer = address(values.deployer, "--deployer");
  const owner = address(values.owner, "--owner");
  const operator = address(values.operator, "--operator");
  if (deployer === owner || operator === owner) throw new Error("owner must be separate from deployer and operator");
  const max = amount(values.max, "--max", 6);
  const daily = amount(values.daily, "--daily", 6);
  if (max > daily) throw new Error("--max must be at most --daily");
  const relayerId = required(values.relayer, "--relayer");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(relayerId)) throw new Error("--relayer must be a public relayer ID");
  const signerMode = values["signer-mode"];
  if (signerMode !== "shared" && signerMode !== "dedicated") throw new Error("--signer-mode must be shared or dedicated");
  const minAvax = amount(values["min-avax"], "--min-avax", 18);
  const minUsdc = amount(values["min-usdc"], "--min-usdc", 6);
  const hash = values.tx as Hex | undefined;
  if (command === "verify" && (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash))) throw new Error("--tx must be a deployment transaction hash");
  if (command === "verify" && values.paused !== "true" && values.paused !== "false") throw new Error("--paused must be true or false");
  if (command === "plan" && (hash !== undefined || values.paused !== undefined)) throw new Error("--tx and --paused are only for verify");

  const artifactPath = fileURLToPath(new URL(`../../../${EVM_ARTIFACT_PATHS.TilcaiVault}`, import.meta.url));
  const artifact = readEvmArtifact(artifactPath);
  if (!artifact.deployedBytecode?.object || artifact.deployedBytecode.object === "0x") throw new Error("artifact is missing runtime bytecode");
  const { chainId, id: network, usdc } = AVALANCHE_MAINNET;
  const initCode = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [usdc, owner, operator, max, daily] });
  const client = createPublicClient({ chain: avalanche, transport: http(process.env.RPC_AVALANCHE_MAINNET) });
  if (await client.getChainId() !== chainId) throw new Error("RPC must serve Avalanche C-Chain 43114");
  if (await client.readContract({ address: usdc, abi: erc20Abi, functionName: "decimals" }) !== 6) throw new Error("expected six decimals at native USDC");
  const relayer = await new RelayerClient(
    required(process.env.RELAYER_URL_MAINNET, "RELAYER_URL_MAINNET").replace(/\/$/, ""),
    required(process.env.RELAYER_API_KEY_MAINNET, "RELAYER_API_KEY_MAINNET"),
  ).getRelayer(relayerId);
  if (relayer.id !== relayerId || relayer.network !== "avalanche-c-chain" || relayer.network_type !== "evm"
      || typeof relayer.paused !== "boolean") throw new Error("relayer identity, network, or pause state did not match");
  if (address(String(relayer.address ?? ""), "relayer signer") !== operator) throw new Error("vault operator must equal the live relayer signer");

  const assetId = `${network}/erc20:${usdc.toLowerCase()}`;
  const parameters = {
    tenantId, chainId, network, assetId, usdc, deployer, owner, operator, relayerId, signerMode,
    relayerPaused: relayer.paused, maxPerDisbursementAtomic: max, dailyLimitAtomic: daily,
    artifact: EVM_ARTIFACT_PATHS.TilcaiVault, artifactSha256: sha256File(artifactPath),
  };
  if (command === "plan") {
    const nonce = await client.getTransactionCount({ address: deployer, blockTag: "pending" });
    const expectedAddress = getContractAddress({ from: deployer, nonce: BigInt(nonce) });
    const code = await client.getCode({ address: expectedAddress, blockTag: "pending" });
    if (code && code !== "0x") throw new Error("predicted vault address already has code");
    const gasEstimate = await client.estimateGas({ account: deployer, data: initCode, value: 0n });
    const deployerBalanceWei = await client.getBalance({ address: deployer });
    const estimatedGasPriceWei = await client.getGasPrice();
    print({
      mode: "UNSIGNED_OPTIPAGOS_VAULT", ...parameters, expectedAddress, initiallyPaused: false,
      transaction: { chainId, from: deployer, to: null, nonce, value: "0", data: initCode },
      initCodeHash: keccak256(initCode), gasEstimate, estimatedGasPriceWei, deployerBalanceWei,
      estimatedDeploymentFeeWei: gasEstimate * estimatedGasPriceWei,
      minOperatorAvaxWei: minAvax, minVaultUsdcAtomic: minUsdc,
    });
    return;
  }

  const tx = await client.getTransaction({ hash: hash! });
  const receipt = await client.getTransactionReceipt({ hash: hash! });
  const vault = receipt.contractAddress ? getAddress(receipt.contractAddress) : null;
  if (receipt.status !== "success" || vault === null || tx.to !== null || tx.value !== 0n
      || getAddress(tx.from) !== deployer || tx.input.toLowerCase() !== initCode.toLowerCase()
      || vault !== getContractAddress({ from: deployer, nonce: BigInt(tx.nonce) })
      || tx.blockHash !== receipt.blockHash) {
    throw new Error("receipt does not prove direct creation of the reviewed vault");
  }
  const blockNumber = await client.getBlockNumber();
  const code = await client.getCode({ address: vault, blockNumber });
  const matched = runtimeMatchesArtifact(code, artifact);
  if (!matched.ok || !code) throw new Error(`vault bytecode mismatch: ${matched.detail}`);
  const read = <F extends typeof vaultAbi[number]["name"]>(functionName: F) =>
    client.readContract({ abi: vaultAbi, address: vault, blockNumber, functionName });
  if (getAddress(await read("usdc")) !== getAddress(usdc) || getAddress(await read("owner")) !== owner
      || getAddress(await read("operator")) !== operator || getAddress(await read("pendingOwner")) !== zeroAddress
      || await read("maxPerDisbursement") !== max || await read("dailyLimit") !== daily
      || await read("paused") !== (values.paused === "true")) throw new Error("vault getters differ from the approved roles, limits, token or pause state");

  const availableTodayAtomic = await read("availableToday");
  const vaultUsdcAtomic = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [vault], blockNumber });
  const operatorAvaxWei = await client.getBalance({ address: operator, blockNumber });
  const evidence = {
    source: "inf-05-deployment-receipt", ...parameters, address: vault,
    txHash: receipt.transactionHash, blockHash: receipt.blockHash, deploymentBlock: receipt.blockNumber,
    checkedAtBlock: blockNumber, codeHash: keccak256(code), paused: values.paused === "true",
    pendingOwner: zeroAddress, availableTodayAtomic, vaultUsdcAtomic, operatorAvaxWei,
    minOperatorAvaxWei: minAvax, minVaultUsdcAtomic: minUsdc,
    meetsLiquidityTargets: operatorAvaxWei >= minAvax && vaultUsdcAtomic >= minUsdc,
  };
  print({ mode: "OPTIPAGOS_VAULT_VERIFIED", address: vault, tenantId, network, assetId,
    proposedAllowlistAdditions: [vault, usdc], evidence });
}

try {
  await run();
} catch (error) {
  if (error instanceof BaseError) console.error("Verification or planning failed: EVM RPC request could not be completed");
  else if (error instanceof RelayerHttpError || error instanceof TypeError) console.error("Verification or planning failed: relayer or local inputs could not be read");
  else console.error(error instanceof Error ? error.message : "Vault command failed");
  process.exitCode = 1;
}

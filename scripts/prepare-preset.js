"use strict";

const fs = require("node:fs");
const { parseArgs } = require("node:util");
const { ethers } = require("ethers");
const manifest = require("../presets/agentid-milestone-launch.json");

// Public ABI from the OpenFour interfaces, fork-deploy and developer/startup.
const PRESET = "(uint256 id,string name,string description,string version,bool active,bool createEnabled,address validator,bytes32 tokenModuleId,bytes32 vaultModuleId,bytes32 curveModuleId,bytes32 tradeModuleId,bytes32 migrateModuleId,bytes32 tokenImplId,bytes32 customDataId,address author)";
const METADATA = "(bytes32 moduleId,string version,string name,string description,address author,uint16 feeShareBps)";
const FEE_CONFIG = "(uint16 protocolFeeBps,uint16 developerFeePoolBps,uint16 maxProtocolDevFeeBps,uint16 maxTaxBps,uint8 maxTaxTiers,bool active,uint256 partnerProtocolShareBps)";
const INIT = "(string name,string symbol,string tokenUri,uint256 maxSupply,uint256 saleAmount,uint256 raiseAmount,address quoteAsset,bytes32 tokenSalt,bytes tokenParams,bytes vaultParams,bytes curveParams,bytes tradeParams,bytes migrateParams,bytes customDataParams)";
const TAX = "(address founder,uint256 buyFeeRate,uint256 sellFeeRate,uint256 rateFounder,uint256 rateHolder,uint256 rateBurn,uint256 rateLiquidity,uint256 minShare,bytes32 taxVaultTypeId,bytes taxVaultInitParams)";
const ROYALTY = "(address referrer,address communityTreasury,uint16 referrerBps,uint16 creatorBps,uint16 trancheCount,uint32 trancheInterval,uint32 gracePeriod)";
const TRADE = "(address agentIdRegistry,uint32 agentOnlyDuration,uint32 cooldownSeconds,uint256 maxWalletQuote,bool sellEnabled)";
const WRAPPER = "(address template,bytes initData)";
const coder = ethers.AbiCoder.defaultAbiCoder();
const forwardId = ethers.id(manifest.taxVault.typeSource);

function address(value, field, allowZero = false) {
  if (!ethers.isAddress(value) || (!allowZero && value.toLowerCase() === ethers.ZeroAddress)) {
    throw new Error(`Invalid address for ${field}`);
  }
  return ethers.getAddress(value);
}

function sameAddress(actual, expected, field) {
  if (ethers.getAddress(actual) !== ethers.getAddress(expected)) throw new Error(`${field} mismatch`);
}

function encodeInitParams(inputs, quoteAsset, quoteDecimals) {
  const defaults = manifest.create;
  const changes = inputs.create ?? {};
  const c = { ...defaults, ...changes };
  const terms = {
    ...defaults.royalty, ...changes.royalty,
    referrer: address(inputs.referrer ?? ethers.ZeroAddress, "referrer", true),
    communityTreasury: address(inputs.communityTreasury, "communityTreasury"),
  };
  const gate = {
    ...defaults.trade, ...changes.trade,
    agentIdRegistry: address(inputs.agentIdRegistry, "agentIdRegistry", true),
  };
  // The manifest illustrates a wrapped-native quote. Explicit overrides always use atomic units.
  if (!Object.hasOwn(changes.trade ?? {}, "maxWalletQuote")) {
    const sampleCap = ethers.formatUnits(defaults.trade.maxWalletQuote, manifest.exampleQuoteDecimals);
    gate.maxWalletQuote = ethers.parseUnits(sampleCap, quoteDecimals);
  }
  if (typeof gate.sellEnabled !== "boolean") throw new Error("sellEnabled must be a JSON boolean");
  const initData = coder.encode([ROYALTY], [terms]);
  const tax = {
    ...defaults.token, ...changes.token,
    founder: ethers.ZeroAddress,
    taxVaultTypeId: forwardId,
    taxVaultInitParams: coder.encode([WRAPPER], [[address(inputs.vaultTemplate, "vaultTemplate"), initData]]),
  };
  return {
    name: c.name, symbol: c.symbol, tokenUri: c.tokenUri,
    maxSupply: ethers.parseUnits(String(c.maxSupply), 18),
    saleAmount: ethers.parseUnits(String(c.saleAmount), 18),
    raiseAmount: ethers.parseUnits(String(c.raiseAmount), quoteDecimals),
    quoteAsset: address(quoteAsset, "quoteAsset"),
    tokenSalt: c.tokenSalt ?? ethers.ZeroHash,
    tokenParams: coder.encode([TAX], [tax]),
    vaultParams: "0x", curveParams: "0x", tradeParams: coder.encode([TRADE], [gate]),
    migrateParams: "0x", customDataParams: "0x",
  };
}

// Pin all reads to one block. This provider has no signer or write methods.
async function rpcReader(provider) {
  const [network, blockTag] = await Promise.all([provider.getNetwork(), provider.getBlockNumber()]);
  return {
    chainId: network.chainId,
    blockTag,
    code: (target) => provider.getCode(target, blockTag),
    read(target, abi, ...args) {
      const contract = new ethers.Contract(target, [abi], provider);
      return contract.getFunction(contract.interface.fragments[0].name).staticCall(...args, { blockTag });
    },
  };
}

function proposal(to, abi, args) {
  const iface = new ethers.Interface([abi]);
  const fn = iface.fragments[0];
  return { to, method: fn.name, args, data: iface.encodeFunctionData(fn, args) };
}

async function requireCode(reader, target, label) {
  if ((await reader.code(target)) === "0x") throw new Error(`No contract at ${label}`);
}

async function presetExists(reader, registry, id, getPreset) {
  try {
    return BigInt((await reader.read(registry, getPreset, id)).id) !== 0n;
  } catch {
    // Some registries reject an unknown ID. Check the public enumeration at the same block.
    const count = BigInt(await reader.read(registry, "function getPresetIdsCount() view returns (uint256)"));
    for (let index = 0n; index < count; index += 100n) {
      const size = count - index < 100n ? count - index : 100n;
      const batch = await reader.read(registry, "function getPresetIdsByBatch(uint256,uint256) view returns (uint256[])", index, size);
      if (BigInt(batch.length) !== size) throw new Error("Incomplete preset ID enumeration");
      if (batch.some((value) => BigInt(value) === id)) return true;
    }
    return false;
  }
}

async function prepareFees(reader, fork, core, owner, baseId, id, initParams) {
  const router = address(fork.addresses.feeRouter, "fork feeRouter");
  sameAddress(await reader.read(core, "function feeRouter() view returns (address)"), router, "Core FeeRouter");
  const getFees = `function presetFeeConfig(uint256) view returns ${FEE_CONFIG}`;
  const base = await reader.read(router, getFees, baseId);
  const target = await reader.read(router, getFees, id);
  if (target.active && (!base.active || coder.encode([FEE_CONFIG], [base]) !== coder.encode([FEE_CONFIG], [target]))) {
    throw new Error("Target preset ID already has a different FeeRouter override");
  }
  const effective = base.active ? base : await reader.read(router,
    "function feeConfig() view returns (uint16 protocolFeeBps,uint16 developerFeePoolBps,uint16 maxProtocolDevFeeBps,uint16 maxTaxBps,uint8 maxTaxTiers,uint256 partnerProtocolShareBps,uint256,uint256,uint256,uint256,uint256)");
  const [tax] = coder.decode([TAX], initParams.tokenParams);
  const [gate] = coder.decode([TRADE], initParams.tradeParams);
  const highestRate = gate.sellEnabled && tax.sellFeeRate > tax.buyFeeRate ? tax.sellFeeRate : tax.buyFeeRate;
  if (highestRate > effective.maxTaxBps || (highestRate !== 0n && effective.maxTaxTiers < 1n)) {
    throw new Error("Bonding Tax fee configuration cannot support the requested trade tax");
  }
  if (!base.active || target.active) return [];
  sameAddress(await reader.read(router, "function owner() view returns (address)"), owner, "FeeRouter owner");
  return [proposal(router, `function setPresetFeeConfig(uint256,${FEE_CONFIG})`, [id, [...base]])];
}

async function prepare(reader, fork, inputs, bindingsOnly = false) {
  const chainId = BigInt(reader.chainId);
  if (chainId === 56n || chainId === 4663n) throw new Error("Use a developer-owned test fork");
  if (chainId !== BigInt(fork.chainId)) throw new Error("Fork chainId mismatch");
  if (chainId !== 97n && chainId !== 46630n) throw new Error("Official ForwardVault requires test fork chain ID 97 or 46630");

  const registry = address(fork.addresses?.registry, "fork registry");
  const core = address(fork.addresses?.core, "fork core");
  const owner = address(inputs.expectedOwner, "expectedOwner");
  sameAddress(address(fork.deployer, "fork deployer"), owner, "Fork deployer");
  sameAddress(await reader.read(registry, "function owner() view returns (address)"), owner, "Registry owner");
  sameAddress(await reader.read(registry, "function openFourCore() view returns (address)"), core, "Registry Core");
  sameAddress(await reader.read(core, "function registry() view returns (address)"), registry, "Core Registry");

  const getPreset = `function getPreset(uint256) view returns (${PRESET})`;
  const baseId = BigInt(fork.presets?.[manifest.basePreset] ?? 0);
  if (baseId <= 0n) throw new Error("Missing fork.presets.bondingTaxV1");
  const base = await reader.read(registry, getPreset, baseId);
  if (BigInt(base.id) !== baseId || !base.active || !base.createEnabled) throw new Error("Inactive Bonding Tax V1");
  const reused = {};
  for (const slot of Object.values(manifest.modules).filter((slot) => slot.reuse)) {
    const key = fork.moduleIds?.[slot.keySource] ?? ethers.id(slot.keySource);
    if (base[slot.baseField] !== key) throw new Error(`Bonding Tax V1 ${slot.baseField} mismatch`);
    reused[slot.baseField] = base[slot.baseField];
  }
  const taxRecord = await reader.read(registry, "function getTokenImpl(bytes32) view returns ((address implementation,string version))", base.tokenImplId);
  const taxToken = address(taxRecord.implementation, "Bonding Tax V1 token implementation");
  sameAddress(taxToken, address(fork.addresses.taxTokenImpl, "fork taxTokenImpl"), "TaxToken implementation");
  const descriptor = "function descriptor() view returns (bytes8 tagId,string tag,string version)";
  if ((await reader.read(taxToken, descriptor)).tag !== "token.tax") throw new Error("Expected the token.tax implementation");

  const template = address(inputs.vaultTemplate, "vaultTemplate");
  const trusted = address(inputs.agentIdRegistry, "agentIdRegistry", true);
  await requireCode(reader, address(base.validator, "base validator"), "base validator");
  if (trusted !== ethers.ZeroAddress) await requireCode(reader, trusted, "agentIdRegistry");
  sameAddress(await reader.read(template, "function authorWallet() view returns (address)"), manifest.author, "Template author");
  const validatorArgs = [template, trusted, ethers.getAddress(base.validator), baseId];
  const result = { chainId, block: reader.blockTag, registry, core, owner, basePresetId: baseId, validatorArgs };
  if (bindingsOnly) return result;

  const id = BigInt(inputs.presetId ?? 0);
  if (id <= 0n || id === baseId || await presetExists(reader, registry, id, getPreset)) {
    throw new Error("Choose a new, unused presetId");
  }
  const validator = address(inputs.validator, "validator");
  const fields = ["vaultTemplate", "trustedRegistry", "bondingValidator"];
  for (const [i, field] of fields.entries()) {
    sameAddress(await reader.read(validator, `function ${field}() view returns (address)`), validatorArgs[i], `Validator ${field}`);
  }
  if (BigInt(await reader.read(validator, "function bondingPresetId() view returns (uint256)")) !== baseId) {
    throw new Error("Validator bondingPresetId mismatch");
  }

  const actions = [];
  const newModules = {};
  for (const [slot, kind] of [["trade", 3], ["customData", 5]]) {
    const spec = manifest.modules[slot];
    const key = ethers.id(spec.keySource);
    const implementation = address(inputs[slot + "Module"], slot + "Module");
    const { tagId, tag } = await reader.read(implementation, descriptor);
    if (tag !== spec.keySource || tagId !== ethers.dataSlice(key, 0, 8)) throw new Error(`Wrong ${slot} descriptor`);
    const beacon = await reader.read(registry, "function getModuleBeacon(bytes32) view returns (address)", key);
    if (beacon === ethers.ZeroAddress) {
      const metadata = [key, manifest.version, spec.contract, manifest.description, manifest.author, 0];
      actions.push(proposal(registry, `function upsertModule(bytes32,address,uint8,${METADATA},bool)`, [key, implementation, kind, metadata, true]));
    } else {
      sameAddress(await reader.read(registry, "function getModuleImplementation(bytes32) view returns (address)", key), implementation, `Registered ${slot}`);
      const record = await reader.read(registry, `function getModule(bytes32) view returns ((address beacon,uint8 kind,${METADATA} metadata,bool active))`, key);
      if (!record.active || Number(record.kind) !== kind) throw new Error(`Registered ${slot} is inactive or has another kind`);
    }
    newModules[slot === "trade" ? "tradeModuleId" : "customDataId"] = key;
  }
  const preset = {
    id, name: manifest.name, description: manifest.description, version: manifest.version,
    active: true, createEnabled: true, validator, ...reused, ...newModules,
    tokenImplId: base.tokenImplId, author: manifest.author,
  };
  actions.push(proposal(registry, `function upsertPreset(${PRESET})`, [preset]));

  const quote = address(inputs.quoteAsset ?? fork.addresses.wbnb, "quoteAsset");
  const decimals = Number(await reader.read(quote, "function decimals() view returns (uint8)"));
  const initParams = encodeInitParams(inputs, quote, decimals);
  actions.push(...await prepareFees(reader, fork, core, owner, baseId, id, initParams));
  await reader.read(validator, `function validate(uint256,${INIT}) view`, id, initParams);
  return { ...result, actions, preset, initParams };
}

async function main() {
  const { values } = parseArgs({ options: {
    fork: { type: "string" }, inputs: { type: "string" }, rpc: { type: "string" },
    bindings: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("node scripts/prepare-preset.js --fork fork.json --rpc <URL> --inputs inputs.json [--bindings]\n"
      + "Bindings inputs: expectedOwner, vaultTemplate, agentIdRegistry.\n"
      + "Full proposal also needs: presetId, validator, tradeModule, customDataModule, communityTreasury, referrer (when weighted).\n"
      + "Optional: quoteAsset, create (overrides manifest.create). Output is unsigned JSON on stdout.");
    return;
  }
  if (!values.fork || !values.inputs || !values.rpc) throw new Error("Supply --fork, --inputs and --rpc; use --help for input fields");
  const load = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const fork = load(values.fork);
  const inputs = load(values.inputs);
  const provider = new ethers.JsonRpcProvider(values.rpc);
  try {
    const output = await prepare(await rpcReader(provider), fork, inputs, values.bindings);
    console.log(JSON.stringify(output, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
  } finally {
    provider.destroy();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error.shortMessage ?? error.message);
  process.exitCode = 1;
});
module.exports = { prepare, encodeInitParams };

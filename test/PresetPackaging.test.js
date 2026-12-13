const { expect } = require("chai");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const manifest = require("../presets/agentid-milestone-launch.json");
const { prepare, encodeInitParams } = require("../scripts/prepare-preset");

const addr = (n) => ethers.getAddress(ethers.toBeHex(n, 20));
const coder = ethers.AbiCoder.defaultAbiCoder();

function fixture() {
  const owner = addr(1);
  const inputs = {
    expectedOwner: owner, presetId: "9501", agentIdRegistry: addr(2), vaultTemplate: addr(3),
    tradeModule: addr(4), customDataModule: addr(5), validator: addr(6),
    referrer: addr(7), communityTreasury: addr(8),
  };
  const fork = {
    deployer: owner, chainId: 97,
    addresses: { registry: addr(9), core: addr(10), feeRouter: addr(11), wbnb: addr(12), taxTokenImpl: addr(13) },
    presets: { bondingV1: "900", bondingTaxV1: "901" },
  };
  const base = {
    id: 901n, name: "Bonding Tax", description: "", version: "1", active: true, createEnabled: true,
    validator: addr(14), tokenModuleId: ethers.id("TOKEN_TAX"), vaultModuleId: ethers.id("VAULT_TAX_BONDING"),
    curveModuleId: ethers.id("CURVE_BONDING"), tradeModuleId: ethers.id("TRADE_TAX_BONDING"),
    migrateModuleId: ethers.id("MIGRATE_BONDING_TAX"), tokenImplId: ethers.id("tax implementation"),
    customDataId: ethers.ZeroHash, author: owner,
  };
  const tag = (name) => [ethers.dataSlice(ethers.id(name), 0, 8), name, ""];
  // These objects supply ABI-encoded read responses. They hold no state on a chain.
  const tables = {
    [fork.addresses.registry]: {
      owner: () => [owner],
      openFourCore: () => [fork.addresses.core],
      getPreset: (id) => [id === base.id ? base : { ...base, id: 0n }],
      getTokenImpl: (id) => [id === base.tokenImplId ? [fork.addresses.taxTokenImpl, "1"] : [ethers.ZeroAddress, ""]],
      getModuleBeacon: () => [ethers.ZeroAddress],
    },
    [fork.addresses.core]: { registry: () => [fork.addresses.registry], feeRouter: () => [fork.addresses.feeRouter] },
    [fork.addresses.feeRouter]: {
      owner: () => [owner],
      presetFeeConfig: (id) => [10, 10, 50, 1000, 2, id === base.id, 0],
      feeConfig: () => [10, 10, 50, 1000, 2, 0, 0, 0, 0, 0, 0],
    },
    [fork.addresses.wbnb]: { decimals: () => [18] },
    [fork.addresses.taxTokenImpl]: { descriptor: () => tag("token.tax") },
    [inputs.vaultTemplate]: { authorWallet: () => [manifest.author] },
    [inputs.tradeModule]: { descriptor: () => tag(manifest.modules.trade.keySource) },
    [inputs.customDataModule]: { descriptor: () => tag(manifest.modules.customData.keySource) },
    [inputs.validator]: {
      vaultTemplate: () => [inputs.vaultTemplate], trustedRegistry: () => [inputs.agentIdRegistry],
      bondingValidator: () => [base.validator], bondingPresetId: () => [base.id], validate: () => [],
    },
  };
  const queried = [];
  const reader = {
    chainId: 97n, blockTag: 75, code: async () => "0x6000",
    async read(target, abi, ...args) {
      const iface = new ethers.Interface([abi]);
      const fn = iface.fragments[0];
      queried.push({ target, name: fn.name, args });
      expect(fn.stateMutability).to.equal("view");
      iface.encodeFunctionData(fn, args);
      const values = tables[target][fn.name](...args);
      const data = iface.encodeFunctionResult(fn, values);
      const result = iface.decodeFunctionResult(fn, data);
      return fn.outputs.length === 1 ? result[0] : result;
    },
  };
  return { reader, fork, base, inputs, queried, tables };
}

describe("Preset manifest and read-only preparation", function () {
  it("resolves the tax preset's immutable constructor inputs before the new validator exists", async function () {
    const { reader, fork, base, inputs, queried } = fixture();
    delete inputs.validator;
    const proposal = await prepare(reader, fork, inputs, true);
    expect(proposal.validatorArgs).to.deep.equal([inputs.vaultTemplate, inputs.agentIdRegistry, base.validator, base.id]);
    expect(proposal.actions).to.be.undefined;
    expect(queried.map((q) => q.name)).not.to.include("validate");
  });

  it("reuses all four Bonding Tax slots and its TaxToken implementation; encodes the fee override and new slots", async function () {
    const { reader, fork, inputs, base, queried } = fixture();
    const { actions, preset, initParams } = await prepare(reader, fork, inputs);
    expect(actions.map((a) => a.method)).to.deep.equal(["upsertModule", "upsertModule", "upsertPreset", "setPresetFeeConfig"]);
    for (const field of ["tokenModuleId", "vaultModuleId", "curveModuleId", "migrateModuleId", "tokenImplId"]) {
      expect(preset[field]).to.equal(base[field]);
    }
    expect(preset.tradeModuleId).to.equal(ethers.id("module.trade.agent_gate_cooldown"));
    expect(preset.customDataId).to.equal(ethers.id("module.data.agent_gate"));
    expect(actions[0].args.slice(1, 3)).to.deep.equal([inputs.tradeModule, 3]);
    expect(actions[1].args.slice(1, 3)).to.deep.equal([inputs.customDataModule, 5]);
    expect(actions[2].to).to.equal(fork.addresses.registry);
    expect(actions[3].to).to.equal(fork.addresses.feeRouter);
    const fee = new ethers.Interface(["function setPresetFeeConfig(uint256,(uint16,uint16,uint16,uint16,uint8,bool,uint256))"]);
    expect([...fee.decodeFunctionData("setPresetFeeConfig", actions[3].data)[1]]).to.deep.equal([10n, 10n, 50n, 1000n, 2n, true, 0n]);
    expect(queried.at(-1)).to.deep.equal({ target: inputs.validator, name: "validate", args: [9501n, initParams] });
  });

  it("matches the official nested TaxToken and ForwardVault tuple encoding, including quote precision", function () {
    const { inputs } = fixture();
    inputs.create = { raiseAmount: "1.25", trade: { maxWalletQuote: "500000" }, royalty: { creatorBps: 4000 } };
    const c = encodeInitParams(inputs, addr(20), 6);
    expect(c.raiseAmount).to.equal(1250000n);
    expect(c.maxSupply).to.equal(ethers.parseEther("10000000000"));
    expect([c.vaultParams, c.curveParams, c.migrateParams, c.customDataParams]).to.deep.equal(["0x", "0x", "0x", "0x"]);
    const [tax] = coder.decode(["(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,bytes32,bytes)"], c.tokenParams);
    expect([...tax].slice(0, 9)).to.deep.equal([
      ethers.ZeroAddress, 100n, 100n, 100n, 0n, 0n, 0n, ethers.parseEther("10000"), ethers.id("SafuSkill.ForwardVault.v1"),
    ]);
    const [[template, inner]] = coder.decode(["(address,bytes)"], tax[9]);
    expect(template).to.equal(inputs.vaultTemplate);
    const [terms] = coder.decode(["(address,address,uint16,uint16,uint16,uint32,uint32)"], inner);
    expect([...terms]).to.deep.equal([inputs.referrer, inputs.communityTreasury, 2000n, 4000n, 4n, 604800n, 604800n]);
    const [gate] = coder.decode(["(address,uint32,uint32,uint256,bool)"], c.tradeParams);
    expect([...gate]).to.deep.equal([inputs.agentIdRegistry, 3600n, 30n, 500000n, true]);
  });

  it("adapts the sample cap to six-decimal and zero-decimal quotes, leaving explicit raw caps untouched", function () {
    const { inputs } = fixture();
    for (const decimals of [6, 0]) {
      const example = encodeInitParams(inputs, addr(20), decimals);
      const [[, , , cap]] = coder.decode(["(address,uint32,uint32,uint256,bool)"], example.tradeParams);
      expect(cap).to.equal(10n ** BigInt(decimals));
      expect(example.raiseAmount).to.equal(18n * cap);
    }
    inputs.create = { trade: { maxWalletQuote: "7" } };
    const override = encodeInitParams(inputs, addr(20), 6);
    expect(coder.decode(["(address,uint32,uint32,uint256,bool)"], override.tradeParams)[0][3]).to.equal(7n);
  });

  it("preserves the global fee fallback and reuses a previously registered matching module", async function () {
    const { reader, fork, inputs, tables } = fixture();
    const reg = tables[fork.addresses.registry];
    const key = ethers.id(manifest.modules.trade.keySource);
    reg.getModuleBeacon = (id) => [id === key ? addr(30) : ethers.ZeroAddress];
    reg.getModuleImplementation = () => [inputs.tradeModule];
    reg.getModule = () => [[addr(30), 3, [key, "1", "", "", manifest.author, 0], true]];
    tables[fork.addresses.feeRouter].presetFeeConfig = () => [0, 0, 0, 0, 0, false, 0];
    const { actions } = await prepare(reader, fork, inputs);
    expect(actions.map((a) => a.method)).to.deep.equal(["upsertModule", "upsertPreset"]);
    expect(actions[0].args[1]).to.equal(inputs.customDataModule);
  });

  it("rejects both mainnets and chain ID mismatch before touching any registry", async function () {
    const { reader, fork, inputs, queried } = fixture();
    for (const chain of [56n, 4663n, 31337n]) {
      reader.chainId = chain;
      await assert.rejects(prepare(reader, fork, inputs), /test fork|chainId mismatch/);
    }
    fork.chainId = 31337;
    await assert.rejects(prepare(reader, fork, inputs), /ForwardVault requires test fork/);
    expect(queried).to.be.empty;
    reader.chainId = 46630n;
    fork.chainId = 46630;
    expect((await prepare(reader, fork, inputs, true)).chainId).to.equal(46630n);
  });

  it("rejects owner, Core, TaxToken, implementation tag and validator binding mismatches", async function () {
    const { reader, fork, base, inputs, tables } = fixture();
    const reg = tables[fork.addresses.registry];
    reg.owner = () => [addr(60)];
    await assert.rejects(prepare(reader, fork, inputs), /Registry owner mismatch/);
    reg.owner = () => [inputs.expectedOwner];
    reg.openFourCore = () => [addr(60)];
    await assert.rejects(prepare(reader, fork, inputs), /Registry Core mismatch/);
    reg.openFourCore = () => [fork.addresses.core];
    base.vaultModuleId = ethers.id("VAULT_BASIC");
    await assert.rejects(prepare(reader, fork, inputs), /vaultModuleId mismatch/);
    base.vaultModuleId = ethers.id("VAULT_TAX_BONDING");
    const trusted = tables[inputs.validator].trustedRegistry;
    tables[inputs.validator].trustedRegistry = () => [addr(60)];
    await assert.rejects(prepare(reader, fork, inputs), /trustedRegistry mismatch/);
    tables[inputs.validator].trustedRegistry = trusted;
    tables[inputs.tradeModule].descriptor = () => ["0x0000000000000000", "another.module", ""];
    await assert.rejects(prepare(reader, fork, inputs), /Wrong trade descriptor/);
  });

  it("keeps an occupied preset ID or a different module implementation out of the proposal", async function () {
    const { reader, fork, inputs, base, tables } = fixture();
    const reg = tables[fork.addresses.registry];
    const saved = reg.getPreset;
    reg.getPreset = (id) => [{ ...base, id }];
    await assert.rejects(prepare(reader, fork, inputs), /unused presetId/);
    reg.getPreset = saved;
    reg.getModuleBeacon = () => [addr(70)];
    reg.getModuleImplementation = () => [addr(71)];
    await assert.rejects(prepare(reader, fork, inputs), /Registered trade mismatch/);
  });

  it("checks the paginated ID list when an unknown preset reverts and refuses incomplete enumeration", async function () {
    const { reader, fork, inputs, base, tables } = fixture();
    const reg = tables[fork.addresses.registry];
    reg.getPreset = (id) => {
      if (id === base.id) return [base];
      throw new Error("Unknown preset");
    };
    reg.getPresetIdsCount = () => [101];
    reg.getPresetIdsByBatch = (index, count) => [Array.from({ length: Number(count) }, (_, idx) => index + BigInt(idx + 1))];
    expect((await prepare(reader, fork, inputs)).preset.id).to.equal(9501n);
    inputs.presetId = "101";
    await assert.rejects(prepare(reader, fork, inputs), /unused presetId/);
    reg.getPresetIdsByBatch = () => [[]];
    await assert.rejects(prepare(reader, fork, inputs), /Incomplete preset ID/);
  });

  it("requires a matching FeeRouter owner for a proposed override and sufficient tax headroom", async function () {
    const { reader, fork, inputs, base, tables } = fixture();
    const router = tables[fork.addresses.feeRouter];
    router.owner = () => [addr(80)];
    await assert.rejects(prepare(reader, fork, inputs), /FeeRouter owner mismatch/);
    router.presetFeeConfig = (id) => [10, 10, 50, 20, 1, id === base.id, 0];
    await assert.rejects(prepare(reader, fork, inputs), /cannot support/);
    router.presetFeeConfig = () => [0, 0, 0, 0, 0, false, 0];
    router.feeConfig = () => [10, 10, 50, 1000, 0, 0, 0, 0, 0, 0, 0];
    await assert.rejects(prepare(reader, fork, inputs), /cannot support/);
    router.presetFeeConfig = (id) => [10, 10, 50, id === base.id ? 1000 : 900, 2, true, 0];
    await assert.rejects(prepare(reader, fork, inputs), /already has a different FeeRouter/);
  });

  it("propagates validator rejection and requires explicit recipient addresses and boolean types", async function () {
    const { reader, fork, inputs, tables } = fixture();
    tables[inputs.validator].validate = () => { throw new Error("Validator rejected configuration"); };
    await assert.rejects(prepare(reader, fork, inputs), /Validator rejected/);
    expect(() => encodeInitParams({ ...inputs, communityTreasury: ethers.ZeroAddress }, addr(20), 6)).to.throw("communityTreasury");
    inputs.create = { trade: { sellEnabled: "false" } };
    expect(() => encodeInitParams(inputs, addr(20), 6)).to.throw("JSON boolean");
  });
});

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const version = "1.0.0";
const tradeTypes = ["address", "uint32", "uint32", "uint256", "bool"];

function encodePolicy(registry, { window = 120, cooldown = 0, cap = 0, sells = true } = {}) {
  return ethers.AbiCoder.defaultAbiCoder().encode(
    [`tuple(${tradeTypes.join(",")})`],
    [[registry, window, cooldown, cap, sells]],
  );
}

async function deploy(name, args = []) {
  const contract = await ethers.deployContract(name, args);
  await contract.waitForDeployment();
  return contract;
}

async function moduleInstance(name, initArgs) {
  const implementation = await deploy(name);
  const setup = initArgs ? implementation.interface.encodeFunctionData("init", initArgs) : "0x";
  const proxy = await deploy("GateModuleProxyFixture", [implementation.target, setup]);
  return { implementation, instance: implementation.attach(proxy.target) };
}

async function setup(options = {}) {
  const [core, agent, publicBuyer, other] = await ethers.getSigners();
  const registry = await deploy("GateHandleRegistryFixture");
  const token = await deploy("GateTokenFixture");
  await token.setRates(100, 200);
  await registry.setHandle(agent.address, "verified-agent");

  const { implementation: dataImpl, instance: data } = await moduleInstance(
    "AgentGateCustomDataModule", [token.target, core.address, "0x", version],
  );
  await token.setCustomData(data.target);
  const raw = encodePolicy(options.registry || registry.target, options);
  const { implementation: tradeImpl, instance: trade } = await moduleInstance(
    "AgentGateCooldownTradeModule", [token.target, core.address, raw, version],
  );
  return { core, agent, publicBuyer, other, token, registry, raw, trade, tradeImpl, data, dataImpl };
}

async function standardFixture() {
  return setup();
}

async function walletFixture() {
  return setup({ window: 0, cooldown: 20, cap: 100 });
}

async function evaluate(f, trader, isBuy = true, curveQuote = 1n, overrides = {}) {
  return f.trade.evaluate({
    token: f.token.target, trader, amount: 1, isBuy,
    timestamp: await time.latest(), blockNumber: await ethers.provider.getBlockNumber(),
    remainingForSale: 1000, totalRaised: 0, curveQuote, proof: "0x", ...overrides,
  });
}

async function hookContext(f, trader, overrides = {}) {
  return {
    token: f.token.target, trader, requestedAmount: 1, executedAmount: 1, isBuy: true,
    timestamp: await time.latest(), blockNumber: await ethers.provider.getBlockNumber(),
    curveQuote: 1, traderQuote: 1, proof: "0x", ...overrides,
  };
}

function expectBlocked(result, trade, error, args = []) {
  expect(result.allowed).to.equal(false);
  expect(result.revertData).to.equal(trade.interface.encodeErrorResult(error, args));
  expect(result.minAmount).to.equal(0n);
  expect(result.maxAmount).to.equal(0n);
  expect(result.fees).to.have.length(0);
}

function expectAllowed(result, token, bps) {
  expect(result.allowed).to.equal(true);
  expect(result.revertData).to.equal("0x");
  expect(result.minAmount).to.equal(0n);
  expect(result.maxAmount).to.equal(ethers.MaxUint256);
  expect(result.fees).to.have.length(bps ? 1 : 0);
  if (bps) {
    expect(result.fees[0].recipient).to.equal(token);
    expect(result.fees[0].bps).to.equal(BigInt(bps));
  }
}

describe("AgentGate trade and custom data", function () {
  it("round-trips both public module schemas, bindings and versioned descriptors", async function () {
    const f = await loadFixture(standardFixture);
    for (const [mod, tag, kind] of [
      [f.trade, "module.trade.agent_gate_cooldown", "trade"],
      [f.data, "module.data.agent_gate", "customData"],
    ]) {
      const descriptor = await mod.descriptor();
      expect(descriptor.tagId).to.equal(ethers.id(tag).slice(0, 18));
      expect(descriptor.tag).to.equal(tag);
      expect(descriptor.version).to.equal(version);
      const schema = await mod.moduleEncodeSchema();
      expect(schema.kind).to.equal(kind);
      expect(schema.version).to.equal(1n);
      expect(await mod.fourCore()).to.equal(f.core.address);
    }
    expect(await f.trade.boundToken()).to.equal(f.token.target);
    expect(await f.data.token()).to.equal(f.token.target);
    const fields = (await f.trade.moduleEncodeSchema()).params;
    expect(fields.map((p) => p.name)).to.deep.equal([
      "agentIdRegistry", "agentOnlyDuration", "cooldownSeconds", "maxWalletQuote", "sellEnabled",
    ]);
    expect(fields.map((p) => p.abiType)).to.deep.equal(tradeTypes);
    expect(fields[3].decimals).to.equal(0n);
    const raw = await f.trade.getInitParams();
    expect(raw).to.equal(f.raw);
    const [decoded] = ethers.AbiCoder.defaultAbiCoder().decode(
      [`tuple(${fields.map((p) => p.abiType).join(",")})`], raw,
    );
    expect(Array.from(decoded)).to.deep.equal(Array.from(await f.trade.config()));
    expect((await f.data.moduleEncodeSchema()).params).to.have.length(0);
    expect(await f.data.getInitParams()).to.equal("0x");
  });

  it("locks both implementations and makes each proxy initialization one-shot", async function () {
    const f = await loadFixture(standardFixture);
    for (const [mod, raw] of [[f.trade, f.raw], [f.tradeImpl, f.raw], [f.data, "0x"], [f.dataImpl, "0x"]]) {
      await expect(mod.init(f.token.target, f.core.address, raw, version))
        .to.be.revertedWith("Initializable: contract is already initialized");
    }
  });

  it("validates module inputs and returns a typed quote rejection before initialization", async function () {
    const f = await loadFixture(standardFixture);
    const { instance: trade } = await moduleInstance("AgentGateCooldownTradeModule");
    const { instance: data } = await moduleInstance("AgentGateCustomDataModule");
    expectBlocked(await evaluate({ ...f, trade }, f.agent.address), trade, "GateNotInitialized");
    await expect(trade.init(ethers.ZeroAddress, f.core.address, f.raw, version))
      .to.be.revertedWithCustomError(trade, "InvalidBinding");
    await expect(trade.init(f.token.target, ethers.ZeroAddress, f.raw, version))
      .to.be.revertedWithCustomError(trade, "InvalidBinding");
    await expect(trade.init(f.token.target, f.core.address, "0x", version))
      .to.be.revertedWithCustomError(trade, "InvalidTradeParamsLength").withArgs(0);
    await expect(trade.init(f.token.target, f.core.address, encodePolicy(f.publicBuyer.address), version))
      .to.be.revertedWithCustomError(trade, "MissingAgentRegistry").withArgs(f.publicBuyer.address);
    await expect(data.init(f.token.target, ethers.ZeroAddress, "0x", version))
      .to.be.revertedWithCustomError(data, "InvalidBinding");
    await expect(data.init(f.token.target, f.core.address, "0x01", version))
      .to.be.revertedWithCustomError(data, "UnexpectedCustomDataParams");
    expectBlocked(await evaluate(f, f.agent.address, true, 1n, { token: f.registry.target }),
      f.trade, "WrongToken", [f.registry.target, f.token.target]);
  });

  it("checks current Agent ID on both sides and returns the exact denial payload", async function () {
    const f = await loadFixture(standardFixture);
    expectAllowed(await evaluate(f, f.agent.address), f.token.target, 100);
    expectAllowed(await evaluate(f, f.agent.address, false), f.token.target, 200);
    for (const buy of [true, false]) {
      expectBlocked(await evaluate(f, f.publicBuyer.address, buy), f.trade, "AgentIdRequired", [f.publicBuyer.address]);
    }
    await f.registry.setHandle(f.publicBuyer.address, "A registered handle that uses more than one ABI word");
    expectAllowed(await evaluate(f, f.publicBuyer.address), f.token.target, 100);
    await f.registry.setHandle(f.publicBuyer.address, "");
    expectBlocked(await evaluate(f, f.publicBuyer.address), f.trade, "AgentIdRequired", [f.publicBuyer.address]);
  });

  it("opens public buys and sells at the exact deadline, including smart wallets", async function () {
    const f = await loadFixture(standardFixture);
    const end = await f.trade.agentOnlyUntil();
    await time.increaseTo(end - 1n);
    expectBlocked(await evaluate(f, f.publicBuyer.address, true, 1n, { timestamp: end + 100n }),
      f.trade, "AgentIdRequired", [f.publicBuyer.address]);
    await time.increaseTo(end);
    expectAllowed(await evaluate(f, f.publicBuyer.address), f.token.target, 100);
    expectAllowed(await evaluate(f, f.publicBuyer.address, false), f.token.target, 200);
    expectAllowed(await evaluate(f, f.registry.target), f.token.target, 100);
  });

  it("returns typed registry failures for unavailable and incompatible directories, then opens on time", async function () {
    const wrongType = await deploy("GateFixedHandleFixture");
    const noGetter = await deploy("GateTokenFixture");
    for (const registry of [wrongType, noGetter]) {
      const f = await setup({ registry: registry.target });
      expectBlocked(await evaluate(f, f.publicBuyer.address), f.trade, "AgentRegistryUnavailable", [registry.target]);
      await time.increaseTo(await f.trade.agentOnlyUntil());
      expectAllowed(await evaluate(f, f.publicBuyer.address), f.token.target, 100);
    }
  });

  it("allows public-only launches with a zero registry and enforces the sell switch", async function () {
    const f = await setup({ registry: ethers.ZeroAddress, window: 0, sells: false });
    await f.token.setCustomData(ethers.ZeroAddress);
    expectAllowed(await evaluate(f, f.publicBuyer.address), f.token.target, 100);
    expectBlocked(await evaluate(f, f.agent.address, false), f.trade, "SellNotEnabled");
  });

  it("takes the correct bonding-tax rate for each side and rejects an invalid tax ABI or rate", async function () {
    const f = await loadFixture(standardFixture);
    await f.token.setRates(0, 1000);
    expectAllowed(await evaluate(f, f.agent.address), f.token.target, 0);
    expectAllowed(await evaluate(f, f.agent.address, false), f.token.target, 1000);
    await f.token.setRates(1001, 1001);
    expectBlocked(await evaluate(f, f.agent.address), f.trade, "TaxRateUnavailable", [f.token.target]);
    const { instance: wrongTokenTrade } = await moduleInstance("AgentGateCooldownTradeModule", [
      f.registry.target, f.core.address, encodePolicy(ethers.ZeroAddress, { window: 0 }), version,
    ]);
    expectBlocked(await evaluate({ ...f, trade: wrongTokenTrade, token: f.registry }, f.agent.address),
      wrongTokenTrade, "TaxRateUnavailable", [f.registry.target]);
  });

  it("restricts accounting and migration to Core and the bound token", async function () {
    const f = await loadFixture(walletFixture);
    const ctx = await hookContext(f, f.agent.address);
    const migration = {
      token: f.token.target, vault: f.other.address, quoteAsset: f.registry.target,
      creator: f.core.address, totalRaised: 1000, remainingForSale: 0, timestamp: await time.latest(),
    };
    await expect(f.data.connect(f.other).afterHook(ctx)).to.be.revertedWithCustomError(f.data, "OnlyCore");
    await expect(f.data.connect(f.other).onMigrate(migration)).to.be.revertedWithCustomError(f.data, "OnlyCore");
    await expect(f.data.afterHook({ ...ctx, token: f.registry.target }))
      .to.be.revertedWithCustomError(f.data, "WrongToken").withArgs(f.registry.target, f.token.target);
    await expect(f.data.onMigrate({ ...migration, token: f.registry.target }))
      .to.be.revertedWithCustomError(f.data, "WrongToken").withArgs(f.registry.target, f.token.target);
    await expect(f.data.onMigrate(migration)).to.emit(f.data, "MigrationRecorded").withArgs(f.token.target, 1000, 0);
    expect(await f.data.migratedAt()).to.equal(BigInt(await time.latest()));
  });

  it("records actual curve quote on completed buys, ignores zero fills, and keeps sells out of the cap", async function () {
    const f = await loadFixture(walletFixture);
    const ctx = await hookContext(f, f.agent.address, { requestedAmount: 500, executedAmount: 7, curveQuote: 40, traderQuote: 49 });
    await expect(f.data.afterHook({ ...ctx, executedAmount: 0 })).not.to.emit(f.data, "TradeRecorded");
    expect(Array.from(await f.data.walletState(f.agent.address))).to.deep.equal([0n, 0n]);
    await f.data.afterHook(ctx);
    const boughtAt = BigInt(await time.latest());
    expect(Array.from(await f.data.walletState(f.agent.address))).to.deep.equal([40n, boughtAt]);
    await time.increaseTo(boughtAt + 20n);
    await f.data.afterHook({ ...ctx, isBuy: false, curveQuote: 25 });
    const soldAt = BigInt(await time.latest());
    expect(Array.from(await f.data.walletState(f.agent.address))).to.deep.equal([40n, soldAt]);
    expect(Array.from(await f.data.walletState(f.other.address))).to.deep.equal([0n, 0n]);
  });

  it("enforces one cooldown per wallet on buys and sells until the exact next permitted second", async function () {
    const f = await loadFixture(walletFixture);
    await f.data.afterHook(await hookContext(f, f.agent.address, { curveQuote: 10 }));
    const next = (await f.data.walletState(f.agent.address)).lastTradeAt + 20n;
    await time.increaseTo(next - 1n);
    for (const buy of [true, false]) {
      expectBlocked(await evaluate(f, f.agent.address, buy), f.trade, "WalletCooldownActive", [f.agent.address, next]);
    }
    expectAllowed(await evaluate(f, f.other.address), f.token.target, 100);
    await time.increaseTo(next);
    expectAllowed(await evaluate(f, f.agent.address, false), f.token.target, 200);
    await f.data.afterHook(await hookContext(f, f.agent.address, { isBuy: false }));
    const afterSell = (await f.data.walletState(f.agent.address)).lastTradeAt + 20n;
    expectBlocked(await evaluate(f, f.agent.address), f.trade, "WalletCooldownActive", [f.agent.address, afterSell]);
  });

  it("enforces the cumulative pre-fee buy cap without overflowing, including the final exact fill", async function () {
    const f = await setup({ window: 0, cap: 100 });
    await f.data.afterHook(await hookContext(f, f.agent.address, { curveQuote: 40, traderQuote: 49 }));
    for (const requested of [61n, ethers.MaxUint256]) {
      expectBlocked(await evaluate(f, f.agent.address, true, requested),
        f.trade, "WalletBuyCapExceeded", [f.agent.address, 40, requested, 100]);
    }
    expectAllowed(await evaluate(f, f.agent.address, true, 60n), f.token.target, 100);
    await f.data.afterHook(await hookContext(f, f.agent.address, { curveQuote: 60 }));
    expectBlocked(await evaluate(f, f.agent.address), f.trade, "WalletBuyCapExceeded", [f.agent.address, 100, 1, 100]);
    expectAllowed(await evaluate(f, f.agent.address, false, 200n), f.token.target, 200);
    expectAllowed(await evaluate(f, f.other.address, true, 100n), f.token.target, 100);
  });

  it("returns a typed denial when configured limits cannot read the execution history", async function () {
    const f = await loadFixture(walletFixture);
    for (const address of [ethers.ZeroAddress, f.other.address, f.registry.target]) {
      await f.token.setCustomData(address);
      expectBlocked(await evaluate(f, f.publicBuyer.address), f.trade, "CustomDataUnavailable", [f.token.target]);
    }
  });
});

require("./support/preset-acceptance")();

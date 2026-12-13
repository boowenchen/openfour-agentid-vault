const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, setCode, time } = require("@nomicfoundation/hardhat-network-helpers");
const { encodeInitParams } = require("../../scripts/prepare-preset");

const coder = ethers.AbiCoder.defaultAbiCoder();
const baseId = 1778027615723n;
const newId = 93001n;
const taxType = "tuple(address founder,uint256 buyFeeRate,uint256 sellFeeRate,uint256 rateFounder,uint256 rateHolder,uint256 rateBurn,uint256 rateLiquidity,uint256 minShare,bytes32 taxVaultTypeId,bytes taxVaultInitParams)";
const wrapperType = "tuple(address template,bytes initData)";

async function deploy(name, ...args) {
  const instance = await ethers.deployContract(name, args);
  await instance.waitForDeployment();
  return instance;
}

async function presetFixture() {
  const [core, creator, referrer, treasury, trader] = await ethers.getSigners();
  const token = await deploy("GateTokenFixture");
  const quote = await deploy("VaultQuoteFixture");
  const registry = await deploy("GateHandleRegistryFixture");
  const template = await deploy("AgentMilestoneRoyaltyVault");
  const base = await deploy("BondingValidatorFixture", baseId);
  const validator = await deploy("AgentGatePresetValidator", template.target, registry.target, base.target, baseId);
  const input = {
    vaultTemplate: template.target, agentIdRegistry: registry.target,
    referrer: referrer.address, communityTreasury: treasury.address,
  };
  const build = (overrides = {}) => encodeInitParams({ ...input, ...overrides }, quote.target, 18);
  const params = build();
  const paramType = validator.interface.getFunction("validate").inputs[1];
  async function expectBase(actual) {
    const original = { ...actual, tradeParams: "0x" };
    await base.expectPayload(ethers.keccak256(coder.encode([paramType], [original])));
  }
  await expectBase(params);
  return { core, creator, referrer, treasury, trader, token, quote, registry, template, base, validator, build, params, expectBase };
}

function changeTax(params, update) {
  const tax = coder.decode([taxType], params.tokenParams)[0].toObject();
  return { ...params, tokenParams: coder.encode([taxType], [{ ...tax, ...update }]) };
}

async function proxy(name, method, args) {
  const implementation = await deploy(name);
  const init = implementation.interface.encodeFunctionData(method, args);
  const instance = await deploy("GateModuleProxyFixture", implementation.target, init);
  return implementation.attach(instance.target);
}

module.exports = function verifyPreset() {
  describe("AgentGatePresetValidator and integrated launch", function () {
    it("validates the manifest and delegates the original tax-bonding payload and ID unchanged", async function () {
      const { validator, params, base, expectBase } = await loadFixture(presetFixture);
      await expect(validator.validate(newId, params)).not.to.be.reverted;
      // The validator belonging to the reused preset can veto any of its original fields.
      const different = { ...params, tokenUri: "ipfs://different", migrateParams: "0x1234" };
      await expect(validator.validate(newId, different)).to.be.revertedWithCustomError(base, "BasePayloadMismatch");
      await expectBase(different);
      await expect(validator.validate(newId, different)).not.to.be.reverted;
    });

    it("requires contract bindings and an existing base preset ID", async function () {
      const { creator, registry, template, base, validator } = await loadFixture(presetFixture);
      const factory = await ethers.getContractFactory("AgentGatePresetValidator");
      for (const args of [
        [creator.address, registry.target, base.target, baseId],
        [template.target, creator.address, base.target, baseId],
        [template.target, registry.target, creator.address, baseId],
        [template.target, registry.target, base.target, 0],
      ]) {
        await expect(factory.deploy(...args)).to.be.revertedWithCustomError(validator, "InvalidBinding");
      }
    });

    it("pins early-window identity and supports a public-only preset on a chain without a registry", async function () {
      const { build, template, base, validator, expectBase } = await loadFixture(presetFixture);
      const other = await deploy("GateHandleRegistryFixture");
      await expect(validator.validate(newId, build({ agentIdRegistry: other.target })))
        .to.be.revertedWithCustomError(validator, "UnexpectedRegistry");
      await expect(validator.validate(newId, build({ agentIdRegistry: ethers.ZeroAddress })))
        .to.be.revertedWithCustomError(validator, "MissingAgentRegistry");
      const publicOnly = await deploy("AgentGatePresetValidator", template.target, ethers.ZeroAddress, base.target, baseId);
      const publicLaunch = build({ agentIdRegistry: ethers.ZeroAddress, create: {
        trade: { agentOnlyDuration: 0, cooldownSeconds: 0, maxWalletQuote: "0" },
      } });
      await expectBase(publicLaunch);
      await expect(publicOnly.validate(newId, publicLaunch)).not.to.be.reverted;
    });

    it("checks cap against raise, required supply/quote fields and the data module's empty schema", async function () {
      const { params, validator, build } = await loadFixture(presetFixture);
      const caps = (maxWalletQuote) => build({ create: { trade: { maxWalletQuote } } });
      await expect(validator.validate(newId, caps(params.raiseAmount))).not.to.be.reverted;
      await expect(validator.validate(newId, caps(params.raiseAmount + 1n))).to.be.revertedWithCustomError(validator, "WalletCapAboveRaise");
      for (const edit of [
        { saleAmount: 0 }, { saleAmount: params.maxSupply }, { raiseAmount: 0 },
        { quoteAsset: ethers.ZeroAddress }, { name: "" }, { symbol: "" },
      ]) {
        await expect(validator.validate(newId, { ...params, ...edit })).to.be.revertedWithCustomError(validator, "InvalidLaunchAmounts");
      }
      await expect(validator.validate(newId, { ...params, customDataParams: "0x00" })).to.be.revertedWithCustomError(validator, "InvalidGateParams");
      await expect(validator.validate(newId, { ...params, tradeParams: "0x" })).to.be.revertedWithCustomError(validator, "InvalidTradeParamsLength");
    });

    it("checks founder funding, royalty type, exact template and inner milestone parameters", async function () {
      const { params, template, quote, validator, build } = await loadFixture(presetFixture);
      const tax = coder.decode([taxType], params.tokenParams)[0];
      const outer = coder.decode([wrapperType], tax.taxVaultInitParams)[0];
      const wrap = (address, bytes) => coder.encode([wrapperType], [[address, bytes]]);
      for (const [field, error] of [
        [{ buyFeeRate: 1001 }, "InvalidTaxRates"], [{ sellFeeRate: 99 }, "InvalidTaxRates"],
        [{ sellFeeRate: 1001 }, "InvalidTaxRates"], [{ rateFounder: 0, rateHolder: 100 }, "InvalidTaxWeights"],
        [{ rateFounder: 99 }, "InvalidTaxWeights"], [{ rateHolder: ethers.MaxUint256 }, "InvalidTaxWeights"],
        [{ taxVaultTypeId: ethers.ZeroHash }, "WrongVaultType"],
        [{ taxVaultInitParams: wrap(quote.target, outer.initData) }, "WrongVaultTemplate"],
        [{ taxVaultInitParams: wrap(template.target, "0x") }, "InvalidMilestoneParams"],
      ]) {
        await expect(validator.validate(newId, changeTax(params, field))).to.be.revertedWithCustomError(validator, error);
      }
      const flat = coder.encode(["address", "bytes"], [template.target, outer.initData]);
      await expect(validator.validate(newId, changeTax(params, { taxVaultInitParams: flat }))).to.be.reverted;
      for (const [royalty, error] of [
        [{ trancheCount: 0 }, "InvalidSchedule"], [{ trancheInterval: 0 }, "InvalidSchedule"],
        [{ gracePeriod: 0 }, "InvalidSchedule"], [{ referrerBps: 8000, creatorBps: 3000 }, "InvalidSplit"],
      ]) {
        await expect(validator.validate(newId, build({ create: { royalty } }))).to.be.revertedWithCustomError(validator, error);
      }
    });

    it("settles the gate's quote tax through the official wrapper and pays all four beneficiaries", async function () {
      const { core, creator, referrer, treasury, trader, token, quote, template, registry, params, validator } =
        await loadFixture(presetFixture);
      await validator.validate(newId, params);
      const tax = coder.decode([taxType], params.tokenParams)[0];
      await token.setRates(tax.buyFeeRate, tax.sellFeeRate);
      const data = await proxy("AgentGateCustomDataModule", "init", [token.target, core.address, params.customDataParams, "1.0.0"]);
      const trade = await proxy("AgentGateCooldownTradeModule", "init", [token.target, core.address, params.tradeParams, "1.0.0"]);
      await token.setCustomData(data.target);
      await registry.setHandle(trader.address, "agent.ai");
      const { chainId } = await ethers.provider.getNetwork();
      const wrapped = chainId === 97n ? "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd" : "0x7943e237c7F95DA44E0301572D358911207852Fa";
      await setCode(wrapped, await ethers.provider.getCode(quote.target));
      const wrapper = await proxy("ForwardVault", "initialize", [token.target, quote.target, creator.address, [], tax.taxVaultInitParams]);
      const vault = template.attach(await wrapper.clonedVault());

      const curveQuote = 1_000_000n;
      const amount = 50n;
      const context = { token: token.target, trader: trader.address, amount, isBuy: true,
        timestamp: await time.latest(), blockNumber: await ethers.provider.getBlockNumber(), remainingForSale: params.saleAmount,
        totalRaised: 0, curveQuote, proof: "0x" };
      const decision = await trade.evaluate(context);
      expect(decision.allowed).to.equal(true);
      expect(decision.fees).to.have.length(1);
      const fee = decision.fees[0];
      expect(fee.recipient).to.equal(token.target);
      const founderTax = curveQuote * fee.bps / 10_000n;
      expect(founderTax).to.equal(10_000n);
      // A local payer and bound token exercise public settlement boundaries.
      await quote.mint(trader.address, founderTax);
      await quote.connect(trader).transfer(fee.recipient, founderTax);
      await data.afterHook({ ...context, requestedAmount: amount, executedAmount: amount, traderQuote: curveQuote + founderTax });
      expect((await data.walletState(trader.address)).cumulativeBuyQuote).to.equal(curveQuote);
      await token.dispatchQuote(quote.target, wrapper.target, founderTax);
      expect(await quote.balanceOf(await vault.authorWallet())).to.equal(600n);
      expect(await vault.totalReceived()).to.equal(9_400n);
      expect(await vault.allocations()).to.deep.equal([1_880n, 4_700n, 2_820n]);
      await vault.connect(referrer).claimReferrer();
      await vault.connect(treasury).claimTreasury();
      await time.increaseTo((await vault.startedAt()) + (await vault.trancheCount()) * (await vault.trancheInterval()));
      await vault.connect(creator).claimCreator();
      for (const [who, balance] of [[referrer, 1_880n], [creator, 4_700n], [treasury, 2_820n]]) {
        expect(await quote.balanceOf(who.address)).to.equal(balance);
      }
      for (const address of [wrapper.target, vault.target, token.target]) expect(await quote.balanceOf(address)).to.equal(0n);
      expect(await vault.outstanding()).to.equal(0n);
    });
  });
};

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, setCode, time } = require("@nomicfoundation/hardhat-network-helpers");

const AUTHOR = "0xB8d14e443d805465D5AB5043BD17796b47560914";
const WRAPPED = {
  97: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd",
  46630: "0x7943e237c7F95DA44E0301572D358911207852Fa",
};
const TERMS = "tuple(address referrer,address communityTreasury,uint16 referrerBps,uint16 creatorBps,uint16 trancheCount,uint32 trancheInterval,uint32 gracePeriod)";
const coder = ethers.AbiCoder.defaultAbiCoder();

async function baseFixture() {
  const { chainId } = await ethers.provider.getNetwork();
  const wrappedAddress = WRAPPED[chainId];
  if (network.name !== "hardhat" || !wrappedAddress) throw Error("Vault fixtures require the in-memory test chain");
  const [initializer, taxSender, creator, referrer, treasury, outsider] = await ethers.getSigners();
  const quote = await ethers.deployContract("VaultQuoteFixture");
  await quote.waitForDeployment();
  await setCode(wrappedAddress, await ethers.provider.getCode(quote.target));
  const wrapped = await ethers.getContractAt("VaultQuoteFixture", wrappedAddress);
  const template = await ethers.deployContract("AgentMilestoneRoyaltyVault");
  const forwardImpl = await ethers.deployContract("ForwardVault");
  const beacon = await ethers.deployContract("UpgradeableBeacon", [forwardImpl.target]);
  await beacon.waitForDeployment();
  return { initializer, taxSender, creator, referrer, treasury, outsider, quote, wrapped, template, forwardImpl, beacon };
}

async function launch(base, { terms = {}, quote = base.wrapped, template = base.template } = {}) {
  const p = {
    referrer: base.referrer.address, communityTreasury: base.treasury.address,
    referrerBps: 2000, creatorBps: 5000, trancheCount: 4, trancheInterval: 120, gracePeriod: 60,
    ...terms,
  };
  const inner = coder.encode([TERMS], [p]);
  const outer = coder.encode(["tuple(address template,bytes initData)"], [[template.target, inner]]);
  const init = base.forwardImpl.interface.encodeFunctionData("initialize", [
    base.taxSender.address, quote.target, base.creator.address, [], outer,
  ]);
  const proxy = await ethers.deployContract("BeaconProxy", [base.beacon.target, init]);
  await proxy.waitForDeployment();
  const wrapper = await ethers.getContractAt("ForwardVault", proxy.target);
  const vault = template.attach(await wrapper.clonedVault());
  const start = Number(await vault.startedAt());
  return { ...base, quote, inner, wrapper, vault, start };
}

async function nativeFixture() {
  return launch(await baseFixture());
}

async function erc20Fixture() {
  const base = await baseFixture();
  return launch(base, { quote: base.quote });
}

function payNative(f, value) {
  return f.taxSender.sendTransaction({ to: f.wrapper.target, value });
}

async function payQuote(f, amount, nominal = amount) {
  await f.quote.mint(f.wrapper.target, amount);
  return f.wrapper.connect(f.taxSender).onERC20TaxReceived(f.quote.target, nominal);
}

describe("AgentMilestoneRoyaltyVault through the official ForwardVault", function () {
  it("binds a real EIP-1167 clone behind a beacon proxy and round-trips the creation schema", async function () {
    const f = await loadFixture(nativeFixture);
    const { wrapper, vault, template } = f;
    expect(await wrapper.template()).to.equal(template.target);
    expect(await wrapper.taxVaultTypeId()).to.equal(ethers.id("SafuSkill.ForwardVault.v1"));
    const runtime = "0x363d3d373d3d3d363d73" + template.target.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
    expect((await ethers.provider.getCode(vault.target)).toLowerCase()).to.equal(runtime);
    expect(await vault.taxVaultToken()).to.equal(f.taxSender.address);
    expect(await vault.taxVaultQuote()).to.equal(f.wrapped.target);
    expect(await vault.taxVaultTypeId()).to.equal(ethers.id("Bowen.AgentMilestoneRoyaltyVault.v1"));
    expect(await vault.owner()).to.equal(f.creator.address);
    expect(await vault.creator()).to.equal(f.creator.address);
    expect(await vault.authorWallet()).to.equal(AUTHOR);
    expect(await template.authorWallet()).to.equal(AUTHOR);
    expect(await vault.treasuryBps()).to.equal(3000);
    const schema = await template.moduleEncodeSchema();
    expect([schema.kind, schema.version]).to.deep.equal(["taxvault", 1n]);
    const fields = schema.params;
    const types = fields.map(p => p.abiType);
    const values = [f.referrer.address, f.treasury.address, 2000, 5000, 4, 120, 60];
    expect(fields.map(p => p.name)).to.deep.equal([
      "referrer", "communityTreasury", "referrerBps", "creatorBps", "trancheCount", "trancheInterval", "gracePeriod",
    ]);
    expect(coder.encode(types, values)).to.equal(f.inner);
    expect(fields.every(p => p.title.length > 0 && p.hint.length > 0)).to.equal(true);
    await vault.updateShares(f.referrer.address, f.creator.address, 100, 50);
    expect(await vault.totalReceived()).to.equal(0);
  });

  it("locks implementations and initialized clones against initialization", async function () {
    const f = await loadFixture(nativeFixture);
    const args = [f.taxSender.address, f.wrapped.target, f.creator.address, [], f.inner];
    for (const contract of [f.template, f.vault, f.forwardImpl, f.wrapper]) {
      await expect(contract.initialize(...args)).to.be.revertedWith("Initializable: contract is already initialized");
    }
  });

  it("pays the native royalty in wrapped native and all three beneficiaries in native currency", async function () {
    const f = await loadFixture(nativeFixture);
    const authorBefore = await f.wrapped.balanceOf(AUTHOR);
    await expect(payNative(f, 10000)).to.emit(f.vault, "RevenueRecorded").withArgs(f.wrapper.target, 1, 9400, 9400);
    expect(await f.wrapped.balanceOf(AUTHOR) - authorBefore).to.equal(600);
    expect(await ethers.provider.getBalance(f.wrapper.target)).to.equal(0);
    expect(await ethers.provider.getBalance(f.vault.target)).to.equal(9400);
    expect(await f.vault.revenueAsset()).to.equal(1);
    expect(Array.from(await f.vault.allocations())).to.deep.equal([1880n, 4700n, 2820n]);
    await expect(f.vault.connect(f.referrer).claimReferrer())
      .to.changeEtherBalances([f.vault, f.referrer], [-1880n, 1880n]);
    await expect(f.vault.connect(f.treasury).claimTreasury())
      .to.changeEtherBalances([f.vault, f.treasury], [-2820n, 2820n]);
    expect(await f.vault.claimableCreator()).to.equal(0);
    await time.increaseTo(f.start + 480);
    await expect(f.vault.connect(f.creator).claimCreator())
      .to.changeEtherBalances([f.vault, f.creator], [-4700n, 4700n]);
    expect(await f.vault.outstanding()).to.equal(0);
    expect(await ethers.provider.getBalance(f.vault.target)).to.equal(0);
    await expect(f.vault.connect(f.creator).claimCreator()).to.be.revertedWithCustomError(f.vault, "NothingToClaim");
  });

  it("distributes ERC-20 tax, ignores the nominal callback amount and reconciles after withdrawals", async function () {
    const f = await loadFixture(erc20Fixture);
    const authorBefore = await f.quote.balanceOf(AUTHOR);
    await expect(payQuote(f, 10000, 1)).to.emit(f.vault, "RevenueRecorded").withArgs(f.wrapper.target, 2, 9400, 9400);
    expect(await f.vault.revenueAsset()).to.equal(2);
    expect(await f.quote.balanceOf(AUTHOR) - authorBefore).to.equal(600);
    expect(await f.quote.balanceOf(f.wrapper.target)).to.equal(0);
    await expect(f.vault.connect(f.referrer).claimReferrer())
      .to.changeTokenBalances(f.quote, [f.vault, f.referrer], [-1880n, 1880n]);
    await payQuote(f, 10000, ethers.MaxUint256);
    expect(await f.vault.totalReceived()).to.equal(18800);
    expect(await f.vault.outstanding()).to.equal(16920);
    await expect(f.vault.connect(f.referrer).claimReferrer()).to.changeTokenBalance(f.quote, f.referrer, 1880);
    await expect(f.vault.connect(f.treasury).claimTreasury()).to.changeTokenBalance(f.quote, f.treasury, 5640);
    await time.increaseTo(f.start + 480);
    await expect(f.vault.connect(f.creator).claimCreator()).to.changeTokenBalance(f.quote, f.creator, 9400);
    expect(await f.quote.balanceOf(f.vault.target)).to.equal(0);
    expect(await f.vault.outstanding()).to.equal(0);
    expect(await f.quote.balanceOf(AUTHOR) - authorBefore).to.equal(1200);
  });

  it("accounts for transfer-fee quotes at each real transfer, including recipient-side claim fees", async function () {
    const f = await loadFixture(erc20Fixture);
    await f.quote.setTransferFeeBps(1000);
    const authorBefore = await f.quote.balanceOf(AUTHOR);
    await payQuote(f, 10000);
    expect(await f.quote.balanceOf(AUTHOR) - authorBefore).to.equal(540);
    expect(await f.vault.totalReceived()).to.equal(8460);
    expect(Array.from(await f.vault.allocations())).to.deep.equal([1692n, 4230n, 2538n]);
    await expect(f.vault.connect(f.referrer).claimReferrer())
      .to.changeTokenBalances(f.quote, [f.vault, f.referrer], [-1692n, 1523n]);
    await f.vault.sync();
    expect(await f.vault.totalReceived()).to.equal(8460);
    expect(await f.vault.outstanding()).to.equal(await f.quote.balanceOf(f.vault.target));
  });

  it("preserves every claim when a quote balance falls short or a token charges the vault an extra debit", async function () {
    const f = await loadFixture(erc20Fixture);
    await payQuote(f, 10000);
    await f.quote.reduceBalance(f.vault.target, 1);
    await expect(f.vault.sync()).to.be.revertedWithCustomError(f.vault, "AssetDeficit").withArgs(9400, 9399);
    await expect(f.vault.connect(f.referrer).claimReferrer())
      .to.be.revertedWithCustomError(f.vault, "AssetDeficit").withArgs(9400, 9399);
    await f.quote.mint(f.vault.target, 1);
    await f.quote.setTransferFeeBps(1000);
    await f.quote.setFeeOnTop(true);
    await expect(f.vault.connect(f.referrer).claimReferrer()).to.be.revertedWithCustomError(f.vault, "UnexpectedTokenDebit");
    expect(await f.vault.referrerClaimed()).to.equal(0);
    expect(await f.vault.outstanding()).to.equal(9400);
    expect(await f.quote.balanceOf(f.vault.target)).to.equal(9400);
    await f.quote.setTransferFeeBps(0);
    await expect(f.vault.connect(f.referrer).claimReferrer()).to.changeTokenBalance(f.quote, f.referrer, 1880);
  });

  it("recovers a missed first callback on the next trusted receipt and allows later permissionless reconciliation", async function () {
    const f = await loadFixture(erc20Fixture);
    await f.quote.setUnavailableAccount(f.vault.target);
    await expect(payQuote(f, 1000)).to.emit(f.wrapper, "ERC20TaxCallbackFailed")
      .withArgs(f.vault.target, f.quote.target, 940);
    await f.quote.setUnavailableAccount(ethers.ZeroAddress);
    expect(await f.quote.balanceOf(f.vault.target)).to.equal(940);
    expect(await f.vault.revenueAsset()).to.equal(0);
    await expect(f.vault.connect(f.outsider).sync()).to.be.revertedWithCustomError(f.vault, "ModeUnconfirmed");
    await payQuote(f, 1000);
    expect(await f.vault.totalReceived()).to.equal(1880);
    await f.quote.mint(f.vault.target, 7);
    await f.vault.connect(f.outsider).sync();
    await f.vault.connect(f.outsider).sync();
    expect(await f.vault.totalReceived()).to.equal(1887);
    expect(await f.vault.outstanding()).to.equal(await f.quote.balanceOf(f.vault.target));
  });

  it("routes sub-17-wei dust without an author royalty and keeps allocations independent of fragmentation", async function () {
    const base = await loadFixture(baseFixture);
    const terms = { referrerBps: 3333, creatorBps: 3333 };
    const whole = await launch(base, { terms });
    const pieces = await launch(base, { terms });
    const authorBefore = await base.wrapped.balanceOf(AUTHOR);
    await payNative(whole, 16);
    for (let i = 0; i < 16; i++) {
      await payNative(pieces, 1);
      if ((await pieces.vault.claimableReferrer()) > 0n) await pieces.vault.connect(pieces.referrer).claimReferrer();
      if ((await pieces.vault.claimableTreasury()) > 0n) await pieces.vault.connect(pieces.treasury).claimTreasury();
    }
    expect(await base.wrapped.balanceOf(AUTHOR)).to.equal(authorBefore);
    expect(Array.from(await whole.vault.allocations())).to.deep.equal([5n, 5n, 6n]);
    expect(Array.from(await pieces.vault.allocations())).to.deep.equal(Array.from(await whole.vault.allocations()));
    expect(await pieces.vault.outstanding()).to.equal(5);
    await payNative(whole, 17);
    expect(await base.wrapped.balanceOf(AUTHOR) - authorBefore).to.equal(1);
    expect(await whole.vault.totalReceived()).to.equal(32);
  });

  it("never allocates rounding dust to a bucket with a zero share", async function () {
    const base = await loadFixture(baseFixture);
    for (const [referrerBps, creatorBps, expected] of [
      [10000, 0, [7n, 0n, 0n]], [0, 10000, [0n, 7n, 0n]], [0, 0, [0n, 0n, 7n]], [2500, 7500, [1n, 6n, 0n]],
    ]) {
      const referrer = referrerBps === 0 ? ethers.ZeroAddress : base.referrer.address;
      const f = await launch(base, { terms: { referrerBps, creatorBps, referrer } });
      await payNative(f, 7);
      expect(Array.from(await f.vault.allocations())).to.deep.equal(expected);
    }
  });

  it("opens one tranche at each exact cliff, including the remaining integer at the final cliff", async function () {
    const base = await loadFixture(baseFixture);
    const f = await launch(base, { terms: { referrerBps: 0, creatorBps: 10000, trancheCount: 3 } });
    await payNative(f, 10);
    await time.increaseTo(f.start + 119);
    expect(await f.vault.claimableCreator()).to.equal(0);
    await time.setNextBlockTimestamp(f.start + 120);
    await expect(f.vault.connect(f.creator).claimCreator()).to.emit(f.vault, "Claimed")
      .withArgs(1, f.creator.address, ethers.ZeroAddress, 3);
    await time.increaseTo(f.start + 240);
    expect(await f.vault.claimableCreator()).to.equal(3);
    await f.vault.connect(f.creator).claimCreator();
    await time.increaseTo(f.start + 360);
    expect(await f.vault.claimableCreator()).to.equal(4);
    expect(await f.vault.creatorDeadline()).to.equal(f.start + 420);
  });

  it("uses the launch clock for later receipts and redirects only unpaid creator amounts at the deadline", async function () {
    const f = await loadFixture(nativeFixture);
    await payNative(f, 10000);
    await f.vault.connect(f.treasury).claimTreasury();
    await time.increaseTo(f.start + 120);
    await f.vault.connect(f.creator).claimCreator();
    expect(await f.vault.creatorClaimed()).to.equal(1175);
    await payNative(f, 10000);
    expect(await f.vault.claimableCreator()).to.equal(1175);
    const expiry = Number(await f.vault.creatorDeadline());
    await time.increaseTo(expiry - 1);
    expect(await f.vault.claimableCreator()).to.equal(8225);
    expect(await f.vault.claimableTreasury()).to.equal(2820);
    await time.increaseTo(expiry);
    expect(await f.vault.claimableCreator()).to.equal(0);
    expect(await f.vault.claimableTreasury()).to.equal(11045);
    await expect(f.vault.connect(f.creator).claimCreator()).to.be.revertedWithCustomError(f.vault, "NothingToClaim");
    await f.vault.connect(f.treasury).claimTreasury();
    await payNative(f, 1000);
    expect(await f.vault.claimableCreator()).to.equal(0);
    expect(await f.vault.claimableTreasury()).to.equal(752);
    expect(await f.vault.claimableReferrer()).to.equal(3948);
  });

  it("holds renounced tranches through grace, and an ownership renunciation cannot extend the original deadline", async function () {
    const base = await loadFixture(baseFixture);
    const f = await launch(base);
    await payNative(f, 10000);
    await time.setNextBlockTimestamp(f.start + 130);
    await expect(f.vault.connect(f.creator).renounceCreator()).to.emit(f.vault, "CreatorRenounced")
      .withArgs(f.creator.address, f.start + 190);
    expect(await f.vault.creatorRenounced()).to.equal(true);
    expect(await f.vault.claimableCreator()).to.equal(0);
    await expect(f.vault.connect(f.creator).renounceCreator()).to.be.revertedWithCustomError(f.vault, "AlreadyRenounced");
    await time.increaseTo(f.start + 189);
    expect(await f.vault.claimableTreasury()).to.equal(2820);
    await time.increaseTo(f.start + 190);
    expect(await f.vault.claimableTreasury()).to.equal(7520);
    const second = await launch(base);
    const deadline = Number(await second.vault.creatorDeadline());
    await time.setNextBlockTimestamp(deadline - 1);
    await second.vault.connect(base.creator).renounceOwnership();
    expect(await second.vault.owner()).to.equal(ethers.ZeroAddress);
    expect(await second.vault.creatorRenounced()).to.equal(true);
    expect(await second.vault.creatorDeadline()).to.equal(deadline);
  });

  it("binds claimant identities independently of Ownable transfers and rejects unauthorized calls", async function () {
    const f = await loadFixture(nativeFixture);
    for (const action of ["claimReferrer", "claimCreator", "claimTreasury", "renounceCreator"]) {
      await expect(f.vault.connect(f.outsider)[action]()).to.be.revertedWithCustomError(f.vault, "UnauthorizedClaimant");
    }
    await f.vault.connect(f.creator).transferOwnership(f.outsider.address);
    await f.vault.connect(f.outsider).renounceOwnership();
    expect(await f.vault.creatorRenounced()).to.equal(false);
    await payNative(f, 10000);
    await time.increaseTo(f.start + 120);
    await expect(f.vault.connect(f.creator).claimCreator()).to.changeEtherBalance(f.creator, 1175);
  });

  it("restricts receipts to the tax sources, validates the quote and never mixes settlement assets", async function () {
    const base = await loadFixture(baseFixture);
    const native = await launch(base);
    await expect(base.outsider.sendTransaction({ to: native.vault.target, value: 1 }))
      .to.be.revertedWith("BaseTaxVault: unauthorized caller");
    await expect(native.vault.connect(base.outsider).onERC20TaxReceived(base.wrapped.target, 1))
      .to.be.revertedWith("BaseTaxVault: unauthorized caller");
    await expect(native.vault.connect(base.taxSender).onERC20TaxReceived(base.quote.target, 1))
      .to.be.revertedWith("BaseTaxVault: wrong asset");
    expect(await native.vault.revenueAsset()).to.equal(0);
    await payNative(native, 1);
    await expect(native.wrapper.connect(base.taxSender).onERC20TaxReceived(base.wrapped.target, 1))
      .to.be.revertedWithCustomError(native.wrapper, "RevenueAssetMismatch");
    await expect(native.vault.connect(base.taxSender).onERC20TaxReceived(base.wrapped.target, 1))
      .to.be.revertedWithCustomError(native.vault, "RevenueAssetMismatch");
    const erc20 = await launch(base, { quote: base.quote });
    await payQuote(erc20, 1);
    await expect(payNative(erc20, 1)).to.be.revertedWithCustomError(erc20.wrapper, "RevenueAssetMismatch");
    await expect(base.taxSender.sendTransaction({ to: erc20.vault.target, value: 1 }))
      .to.be.revertedWithCustomError(erc20.vault, "RevenueAssetMismatch");
  });

  it("checks recipient and schedule invariants atomically while initializing the real proxy", async function () {
    const base = await loadFixture(baseFixture);
    for (const [terms, error] of [
      [{ referrer: ethers.ZeroAddress }, "InvalidReferrer"],
      [{ communityTreasury: ethers.ZeroAddress }, "InvalidTreasury"],
      [{ referrerBps: 65535, creatorBps: 65535 }, "InvalidSplit"],
      [{ trancheCount: 0 }, "InvalidSchedule"],
      [{ trancheInterval: 0 }, "InvalidSchedule"],
      [{ gracePeriod: 0 }, "InvalidSchedule"],
    ]) {
      await expect(launch(base, { terms })).to.be.revertedWithCustomError(base.template, error);
    }
  });

  it("keeps a failed beneficiary's credit intact and exposes an active guard only during successful payment", async function () {
    const base = await loadFixture(baseFixture);
    const observedTemplate = await ethers.deployContract("VaultGuardViewFixture");
    const beneficiary = await ethers.deployContract("VaultBeneficiaryFixture");
    const f = await launch(base, { template: observedTemplate, terms: { referrer: beneficiary.target } });
    await payNative(f, 10000);
    expect(await f.vault.guardEntered()).to.equal(false);
    await expect(f.vault.syncWhileGuarded()).to.be.revertedWith("ReentrancyGuard: reentrant call");
    expect(await f.vault.outstanding()).to.equal(9400);
    await expect(beneficiary.collect(f.vault.target)).to.be.revertedWithCustomError(f.vault, "NativePaymentFailed");
    expect(await f.vault.referrerClaimed()).to.equal(0);
    expect(await f.vault.claimableReferrer()).to.equal(1880);
    await f.vault.connect(f.treasury).claimTreasury();
    await beneficiary.setAccepting(true);
    await beneficiary.collect(f.vault.target);
    expect(await beneficiary.observedGuard()).to.equal(true);
    expect(await beneficiary.observedUnclaimed()).to.equal(0);
    expect(await beneficiary.observedClaimed()).to.equal(1880);
    expect(await f.vault.guardEntered()).to.equal(false);
    expect(await f.vault.outstanding()).to.equal(4700);
  });
});

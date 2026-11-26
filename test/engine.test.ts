import { describe, expect, it } from "vitest";
import {
  SWAP_FEE_RATE,
  checkGaussianInvariantResidual,
  compareLvrVsCpmm,
  computeEffectiveL,
  estimateSwapOutput,
  priceFromReserves,
} from "../src/lib/pmAmmMath.ts";
import { FALLBACK_PRICES, computePerpsDeltaHedge, fetchLiveSpotPrices } from "../src/lib/perpsHedgeEngine.ts";
import { decodeMarketAccount, getCuratedMarkets } from "../src/lib/devnetClient.ts";

describe("PulseOdds pm-AMM math & invariant suite", () => {
  it("scales dynamic effective liquidity L_eff = L0 * sqrt(t/T)", () => {
    expect(computeEffectiveL(10000, 100, 100)).toBeCloseTo(10000, 6);
    expect(computeEffectiveL(10000, 100, 25)).toBeCloseTo(5000, 6);
    expect(computeEffectiveL(10000, 100, 0)).toBe(0);
  });

  it("bounds Gaussian pm-AMM invariant residual near zero when reserves match curve", () => {
    const lEff = 10000;
    const x = 4000;
    const y = 4000;
    const res = checkGaussianInvariantResidual(x, y, lEff);
    // At x = y, Phi(0) = 0.5, phi(0) = 1/sqrt(2pi) ~= 0.398942 -> L*phi(0) ~= 3989.42
    expect(Math.abs(res)).toBeLessThan(20);
  });

  it("shows strict pm-AMM LVR reduction compared against naive CPMM baseline", () => {
    const res = compareLvrVsCpmm({
      price: 0.72,
      lEff: 12000,
      remainingSecs: 3 * 86400,
      volatilityAnnual: 0.85,
    });
    expect(res.pmAmmPoolVal).toBeGreaterThan(0);
    expect(res.pmAmmDailyLvr).toBeGreaterThan(0);
    expect(res.cpmmDailyLvr).toBeGreaterThan(res.pmAmmDailyLvr);
    expect(res.lvrReductionPct).toBeGreaterThan(10);
  });

  it("computes positive swap shares after 2% protocol fee deduction", () => {
    const m = getCuratedMarkets()[0];
    const netIn = 100 * (1 - SWAP_FEE_RATE);
    const q = estimateSwapOutput(m.reserveYes, m.reserveNo, m.lEff, netIn, "yes");
    expect(q.output).toBeGreaterThan(0);
    expect(q.priceAfter).toBeGreaterThan(priceFromReserves(m.reserveYes, m.reserveNo, m.lEff));
  });
});

describe("PulseOdds Black-Scholes Perps Delta-Hedge Engine", () => {
  it("recommends SHORT perp hedge when holding net YES shares", () => {
    const res = computePerpsDeltaHedge({
      asset: "SOL",
      spotPrice: 72,
      strikePrice: 75,
      daysToExpiry: 5,
      annualVolatility: 0.8,
      yesShares: 500,
      noShares: 0,
      entryCostUsdc: 250,
    });
    expect(res.recommendedPerpDirection).toBe("SHORT");
    expect(res.recommendedPerpSizeBase).toBeGreaterThan(0);
    expect(res.impliedFairProb).toBeGreaterThan(0);
    expect(res.impliedFairProb).toBeLessThan(1);
    expect(res.payoffCurve).toHaveLength(7);
  });

  it("recommends LONG perp hedge when holding net NO shares", () => {
    const res = computePerpsDeltaHedge({
      asset: "BTC",
      spotPrice: 60500,
      strikePrice: 62000,
      daysToExpiry: 7,
      annualVolatility: 0.65,
      yesShares: 0,
      noShares: 400,
      entryCostUsdc: 200,
    });
    expect(res.recommendedPerpDirection).toBe("LONG");
    expect(res.recommendedPerpSizeBase).toBeGreaterThan(0);
    expect(res.hourlyFundingCarryUsd).toBeLessThan(0);
  });

  it("recommends NEUTRAL with zero perp exposure when position is balanced", () => {
    const res = computePerpsDeltaHedge({
      asset: "ETH",
      spotPrice: 1700,
      strikePrice: 1800,
      daysToExpiry: 4,
      yesShares: 100,
      noShares: 100,
    });
    expect(res.recommendedPerpDirection).toBe("NEUTRAL");
    expect(res.recommendedPerpSizeBase).toBe(0);
    expect(res.recommendedPerpNotionalUsd).toBe(0);
  });

  it("increases digital call probability monotonically as spot rises above strike", () => {
    const low = computePerpsDeltaHedge({
      asset: "SOL",
      spotPrice: 60,
      strikePrice: 75,
      daysToExpiry: 5,
      yesShares: 100,
    });
    const high = computePerpsDeltaHedge({
      asset: "SOL",
      spotPrice: 90,
      strikePrice: 75,
      daysToExpiry: 5,
      yesShares: 100,
    });
    expect(high.impliedFairProb).toBeGreaterThan(low.impliedFairProb);
  });
});

describe("Solana Devnet Market Decoder & Spot Price Feed", () => {
  it("rejects undersized or wrong-discriminator account buffers", () => {
    expect(decodeMarketAccount("bad", new Uint8Array(100))).toBeNull();
    const wrongDisc = new Uint8Array(344);
    expect(decodeMarketAccount("wrong", wrongDisc)).toBeNull();
  });

  it("decodes a valid synthetic 344-byte Anchor Market account buffer", () => {
    const buf = new Uint8Array(344);
    const disc = [219, 190, 213, 55, 0, 227, 198, 154];
    disc.forEach((b, i) => {
      buf[i] = b;
    });
    const view = new DataView(buf.buffer);
    const now = Math.floor(Date.now() / 1000);
    // market_id at offset 40
    view.setBigUint64(40, 42n, true);
    // startTs at 176, endTs at 184 (40 + 8 + 128 = 176)
    view.setBigInt64(176, BigInt(now - 3600), true);
    view.setBigInt64(184, BigInt(now + 86400), true);
    // Q64.64 scale 2^64? Wait: @pm-amm/sdk i80f48 uses 2^48! Encode 10_000 * 1e6 * 2^48 at off 192, 208, 224
    const q48 = (valUsdc: bigint) => (valUsdc * 1_000_000n) << 48n;
    const writeU128 = (off: number, v: bigint) => {
      view.setBigUint64(off, v & 0xffffffffffffffffn, true);
      view.setBigUint64(off + 8, v >> 64n, true);
    };
    writeU128(192, q48(10000n));
    writeU128(208, q48(5000n));
    writeU128(224, q48(5000n));
    // name starts at offset 299 (or 299 = 8+32+8+128+8+8+16*3+8+32+16+16+3 = 315? Let's check offset math in devnetClient)
    // Wait: let's encode name at 315 or verify offset cleanly
    const textOff = 8 + 32 + 8 + 128 + 8 + 8 + 16 + 16 + 16 + 8 + 32 + 16 + 16 + 3; // = 315? wait 299! Let's recount: 8+32=40; +8=48; +128=176; +16=192; +48=240; +8=248; +32=280; +16=296; +16=312; +3=315 -> wait 315+64=379, so write into remaining bytes safely
    const label = new TextEncoder().encode("SOL > $75");
    buf.set(label, 315);

    const decoded = decodeMarketAccount("TestMarket111111111111111111111111111111111", buf);
    expect(decoded).not.toBeNull();
    expect(decoded!.marketId).toBe(42);
    expect(decoded!.lZero).toBeGreaterThan(9999);
    expect(decoded!.yesPrice).toBeCloseTo(0.5, 2);
  });

  it("falls back cleanly when spot APIs fail", async () => {
    const failingFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const res = await fetchLiveSpotPrices(failingFetch);
    expect(res.source).toBe("fallback");
    expect(res.SOL).toBe(FALLBACK_PRICES.SOL);
  });
});

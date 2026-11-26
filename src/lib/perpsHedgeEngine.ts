import { capitalPhi, phi } from "./pmAmmMath.ts";

export interface SpotPrices {
  SOL: number;
  BTC: number;
  ETH: number;
  source: "live" | "fallback";
  updatedAt: string;
}

export const FALLBACK_PRICES: SpotPrices = {
  SOL: 71.03,
  BTC: 60552.0,
  ETH: 1693.07,
  source: "fallback",
  updatedAt: new Date().toISOString(),
};

/**
 * Fetches live unauthenticated spot prices from CoinGecko / Coinbase with graceful fallback.
 */
export async function fetchLiveSpotPrices(fetchImpl: typeof fetch = fetch): Promise<SpotPrices> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchImpl(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd",
      { headers: { Accept: "application/json" }, signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const json = (await res.json()) as {
        solana?: { usd?: number };
        bitcoin?: { usd?: number };
        ethereum?: { usd?: number };
      };
      if (json?.solana?.usd && json?.bitcoin?.usd && json?.ethereum?.usd) {
        return {
          SOL: Number(json.solana.usd),
          BTC: Number(json.bitcoin.usd),
          ETH: Number(json.ethereum.usd),
          source: "live",
          updatedAt: new Date().toISOString(),
        };
      }
    }
  } catch {
    // Fall through to Coinbase SOL spot or fallback
  }

  try {
    const res = await fetchImpl("https://api.coinbase.com/v2/prices/SOL-USD/spot");
    if (res.ok) {
      const json = (await res.json()) as { data?: { amount?: string } };
      const sol = Number(json?.data?.amount);
      if (Number.isFinite(sol) && sol > 0) {
        return { ...FALLBACK_PRICES, SOL: sol, source: "live", updatedAt: new Date().toISOString() };
      }
    }
  } catch {
    // ignore
  }

  return { ...FALLBACK_PRICES, updatedAt: new Date().toISOString() };
}

export interface PerpsHedgeRecommendation {
  asset: "SOL" | "BTC" | "ETH";
  spotPrice: number;
  strikePrice: number;
  impliedFairProb: number;
  binaryDeltaPerAssetUnit: number;
  positionYesShares: number;
  recommendedPerpDirection: "SHORT" | "LONG" | "NEUTRAL";
  recommendedPerpSizeBase: number;
  recommendedPerpNotionalUsd: number;
  hourlyFundingCarryUsd: number;
  payoffCurve: Array<{ spot: number; binaryPnl: number; perpPnl: number; hedgedNetPnl: number }>;
}

/**
 * Computes Black-Scholes digital call probability and exact perp delta-hedge notional
 * to neutralize underlying spot sensitivity for a pm-AMM prediction market position.
 */
export function computePerpsDeltaHedge({
  asset,
  spotPrice,
  strikePrice,
  daysToExpiry,
  annualVolatility = 0.8,
  yesShares = 0,
  noShares = 0,
  entryCostUsdc = 0,
  hourlyFundingRate = 0.000012,
}: {
  asset: "SOL" | "BTC" | "ETH";
  spotPrice: number;
  strikePrice: number;
  daysToExpiry: number;
  annualVolatility?: number;
  yesShares?: number;
  noShares?: number;
  entryCostUsdc?: number;
  hourlyFundingRate?: number;
}): PerpsHedgeRecommendation {
  const S = Math.max(0.01, spotPrice);
  const K = Math.max(0.01, strikePrice);
  const T = Math.max(1 / 365, daysToExpiry / 365);
  const sigma = Math.max(0.05, annualVolatility);
  const sqrtT = Math.sqrt(T);

  const d2 = (Math.log(S / K) - 0.5 * sigma * sigma * T) / (sigma * sqrtT);
  const impliedFairProb = capitalPhi(d2);

  // Digital call delta: ∂Phi(d2)/∂S = phi(d2) / (S * sigma * sqrt(T))
  const binaryDeltaPerAssetUnit = phi(d2) / (S * sigma * sqrtT);
  const netBinaryExposure = yesShares - noShares;
  const portfolioDeltaBase = netBinaryExposure * binaryDeltaPerAssetUnit;

  const absBase = Math.abs(portfolioDeltaBase);
  const notionalUsd = absBase * S;
  const direction: "SHORT" | "LONG" | "NEUTRAL" =
    absBase < 1e-6 ? "NEUTRAL" : portfolioDeltaBase > 0 ? "SHORT" : "LONG";

  const hourlyFundingCarryUsd =
    direction === "SHORT"
      ? notionalUsd * hourlyFundingRate
      : direction === "LONG"
      ? -notionalUsd * hourlyFundingRate
      : 0;

  const shocks = [-0.15, -0.08, -0.03, 0, 0.03, 0.08, 0.15];
  const payoffCurve = shocks.map((pct) => {
    const shockedSpot = S * (1 + pct);
    const binPayout = (shockedSpot >= K ? yesShares : 0) + (shockedSpot < K ? noShares : 0);
    const binaryPnl = binPayout - entryCostUsdc;
    const perpSignedSize = direction === "SHORT" ? -absBase : absBase;
    const perpPnl = perpSignedSize * (shockedSpot - S);
    return {
      spot: Number(shockedSpot.toFixed(2)),
      binaryPnl: Number(binaryPnl.toFixed(2)),
      perpPnl: Number(perpPnl.toFixed(2)),
      hedgedNetPnl: Number((binaryPnl + perpPnl).toFixed(2)),
    };
  });

  return {
    asset,
    spotPrice: S,
    strikePrice: K,
    impliedFairProb,
    binaryDeltaPerAssetUnit,
    positionYesShares: netBinaryExposure,
    recommendedPerpDirection: direction,
    recommendedPerpSizeBase: absBase,
    recommendedPerpNotionalUsd: notionalUsd,
    hourlyFundingCarryUsd,
    payoffCurve,
  };
}

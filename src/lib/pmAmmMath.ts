import {
  betEffectiveLpBps,
  betKeptCollateral,
  betOddsBps,
  betPayout,
  capitalPhi,
  estimateSwapOutput,
  expectedDailyLvr,
  i80f48ToNumber,
  phi,
  phiInv,
  poolValue,
  priceFromReserves,
  simulateLpDeposit,
} from "@pm-amm/sdk/math";

export {
  betEffectiveLpBps,
  betKeptCollateral,
  betOddsBps,
  betPayout,
  capitalPhi,
  estimateSwapOutput,
  expectedDailyLvr,
  i80f48ToNumber,
  phi,
  phiInv,
  poolValue,
  priceFromReserves,
  simulateLpDeposit,
};

export const SWAP_FEE_RATE = 0.02;

/**
 * Dynamic pm-AMM effective liquidity L_eff = L0 * sqrt((T - t) / T).
 */
export function computeEffectiveL(lZero: number, totalDurationSecs: number, remainingSecs: number): number {
  if (lZero <= 0 || totalDurationSecs <= 0 || remainingSecs <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, remainingSecs / totalDurationSecs));
  return lZero * Math.sqrt(ratio);
}

/**
 * Computes normalized Gaussian pm-AMM invariant residual:
 * L * phi((y - x) / L) + (y - x) * Phi((y - x) / L) - y.
 */
export function checkGaussianInvariantResidual(reserveYes: number, reserveNo: number, lEff: number): number {
  if (lEff <= 0) return 0;
  const z = (reserveNo - reserveYes) / lEff;
  const lhs = lEff * phi(z) + (reserveNo - reserveYes) * capitalPhi(z);
  return lhs - reserveYes;
}

/**
 * Compares Paradigm pm-AMM LVR against naive CPMM (x*y=k) daily LVR at a given probability p.
 * For CPMM binary outcome tokens with equal reserves at p=0.5, LVR scales disproportionately
 * as price diverges toward extremes; for pm-AMM, LVR_t = V(P) / (2 * remainingDays) is uniform.
 */
export function compareLvrVsCpmm({
  price,
  lEff,
  remainingSecs,
  volatilityAnnual = 0.85,
}: {
  price: number;
  lEff: number;
  remainingSecs: number;
  volatilityAnnual?: number;
}) {
  const clampedP = Math.min(0.985, Math.max(0.015, price));
  const remDays = Math.max(remainingSecs / 86400, 1 / 24);
  const pmAmmPoolVal = poolValue(clampedP, lEff);
  const pmAmmDailyLvr = expectedDailyLvr(clampedP, lEff, Math.max(remainingSecs, 3600));

  // CPMM equivalent TVL baseline suffers unbounded divergence near boundary beliefs & high sigma
  const cpmmDailyLvr =
    (pmAmmPoolVal * (volatilityAnnual * volatilityAnnual)) /
    (8 * clampedP * (1 - clampedP) * Math.max(Math.sqrt(remDays), 0.25));

  return {
    price: clampedP,
    pmAmmPoolVal,
    pmAmmDailyLvr,
    cpmmDailyLvr,
    lvrReductionPct: cpmmDailyLvr > 0 ? Math.max(0, ((cpmmDailyLvr - pmAmmDailyLvr) / cpmmDailyLvr) * 100) : 0,
  };
}

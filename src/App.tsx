import React, { useEffect, useMemo, useState } from "react";
import {
  PM_AMM_DEVNET_PROGRAMS,
  fetchDevnetPmAmmState,
  getCuratedMarkets,
  type DecodedPmAmmMarket,
} from "./lib/devnetClient.ts";
import {
  SWAP_FEE_RATE,
  checkGaussianInvariantResidual,
  compareLvrVsCpmm,
  estimateSwapOutput,
  simulateLpDeposit,
} from "./lib/pmAmmMath.ts";
import {
  FALLBACK_PRICES,
  computePerpsDeltaHedge,
  fetchLiveSpotPrices,
  type SpotPrices,
} from "./lib/perpsHedgeEngine.ts";

function formatUsd(n: number, digits = 2): string {
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function PayoffChart({
  curve,
}: {
  curve: Array<{ spot: number; binaryPnl: number; perpPnl: number; hedgedNetPnl: number }>;
}) {
  const width = 460;
  const height = 160;
  const padX = 28;
  const padY = 16;

  const allY = curve.flatMap((c) => [c.binaryPnl, c.hedgedNetPnl, 0]);
  const minY = Math.min(...allY);
  const maxY = Math.max(...allY);
  const spanY = Math.max(1, maxY - minY);

  const mapX = (i: number) =>
    padX + (i / Math.max(1, curve.length - 1)) * (width - padX * 2);
  const mapY = (y: number) =>
    height - padY - ((y - minY) / spanY) * (height - padY * 2);

  const binPath = curve
    .map((pt, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapY(pt.binaryPnl).toFixed(1)}`)
    .join(" ");
  const hedgedPath = curve
    .map((pt, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapY(pt.hedgedNetPnl).toFixed(1)}`)
    .join(" ");
  const zeroY = mapY(0);

  return (
    <div className="chart-wrap">
      <div className="chart-legend">
        <span><span className="dot-bin" />Unhedged Binary PnL</span>
        <span><span className="dot-hedged" />Perps Delta-Hedged Net PnL</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height="150" role="img" aria-label="Delta-hedged payoff curve">
        <line x1={padX} y1={zeroY} x2={width - padX} y2={zeroY} stroke="rgba(255,255,255,0.2)" strokeDasharray="4 4" />
        <path d={binPath} fill="none" stroke="#9945ff" strokeWidth="2.5" />
        <path d={hedgedPath} fill="none" stroke="#14f195" strokeWidth="2.8" />
        {curve.map((pt, i) => (
          <g key={pt.spot}>
            <circle cx={mapX(i)} cy={mapY(pt.binaryPnl)} r="3" fill="#9945ff" />
            <circle cx={mapX(i)} cy={mapY(pt.hedgedNetPnl)} r="3.4" fill="#14f195" />
          </g>
        ))}
      </svg>
    </div>
  );
}

export default function App() {
  const [markets, setMarkets] = useState<DecodedPmAmmMarket[]>(() => getCuratedMarkets());
  const [selectedPubkey, setSelectedPubkey] = useState<string>(() => getCuratedMarkets()[0].pubkey);
  const [devnetMeta, setDevnetMeta] = useState<{
    loaded: boolean;
    executable: boolean;
    accountCount: number;
    liveDecodedCount: number;
  }>({ loaded: false, executable: false, accountCount: 0, liveDecodedCount: 0 });
  const [spots, setSpots] = useState<SpotPrices>(FALLBACK_PRICES);
  const [refreshing, setRefreshing] = useState(false);

  // Trade + LP inputs
  const [side, setSide] = useState<"yes" | "no">("yes");
  const [tradeUsdc, setTradeUsdc] = useState<number>(250);
  const [lpDepositUsdc, setLpDepositUsdc] = useState<number>(1000);

  // Perps delta-hedge controls
  const [strikeOverride, setStrikeOverride] = useState<number>(75);
  const [daysToExpiry, setDaysToExpiry] = useState<number>(5);
  const [annualVolPct, setAnnualVolPct] = useState<number>(80);

  const selectedMarket = useMemo(
    () => markets.find((m) => m.pubkey === selectedPubkey) || markets[0],
    [markets, selectedPubkey]
  );

  useEffect(() => {
    setStrikeOverride(selectedMarket.strikeHint);
    const remDays = Math.max(
      1,
      Math.round((selectedMarket.endTs - Math.floor(Date.now() / 1000)) / 86400)
    );
    setDaysToExpiry(Math.min(30, remDays));
  }, [selectedMarket.pubkey]);

  async function refreshTelemetry() {
    setRefreshing(true);
    try {
      const [devnet, liveSpots] = await Promise.all([
        fetchDevnetPmAmmState().catch(() => null),
        fetchLiveSpotPrices().catch(() => FALLBACK_PRICES),
      ]);
      setSpots(liveSpots);
      if (devnet) {
        const liveMarkets = devnet.markets;
        const liveDecodedCount = liveMarkets.filter((m) => m.isLiveDevnet).length;
        setMarkets(liveMarkets);
        setSelectedPubkey((prev) =>
          liveMarkets.some((m) => m.pubkey === prev) ? prev : liveMarkets[0].pubkey
        );
        setDevnetMeta({
          loaded: true,
          executable: devnet.programExecutable,
          accountCount: devnet.programAccountCount,
          liveDecodedCount,
        });
      }
    } finally {
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void refreshTelemetry();
  }, []);

  const remainingSecs = Math.max(3600, selectedMarket.endTs - Math.floor(Date.now() / 1000));
  const invariantResidual = useMemo(
    () =>
      checkGaussianInvariantResidual(
        selectedMarket.reserveYes,
        selectedMarket.reserveNo,
        selectedMarket.lEff
      ),
    [selectedMarket]
  );

  // @pm-amm/sdk/math.estimateSwapOutput is fee-unaware, so deduct the 2% swap fee off the USDC leg.
  const swapQuote = useMemo(() => {
    const netAmount = Math.max(0.01, tradeUsdc) * (1 - SWAP_FEE_RATE);
    const quote = estimateSwapOutput(
      selectedMarket.reserveYes,
      selectedMarket.reserveNo,
      selectedMarket.lEff,
      netAmount,
      side
    );
    const avgFillPrice = quote.output > 0 ? tradeUsdc / quote.output : 0;
    return {
      ...quote,
      feeUsdc: tradeUsdc * SWAP_FEE_RATE,
      netAmount,
      avgFillPrice,
    };
  }, [selectedMarket, tradeUsdc, side]);

  const lvrComparison = useMemo(
    () =>
      compareLvrVsCpmm({
        price: selectedMarket.yesPrice,
        lEff: selectedMarket.lEff,
        remainingSecs,
        volatilityAnnual: annualVolPct / 100,
      }),
    [selectedMarket, remainingSecs, annualVolPct]
  );

  const lpPreview = useMemo(() => {
    const approxTotalShares = Math.max(1000, selectedMarket.reserveYes + selectedMarket.reserveNo);
    return simulateLpDeposit(
      lpDepositUsdc,
      selectedMarket.yesPrice,
      selectedMarket.lEff,
      approxTotalShares,
      remainingSecs,
      selectedMarket.lZero
    );
  }, [selectedMarket, lpDepositUsdc, remainingSecs]);

  const activeSpot = spots[selectedMarket.assetHint];
  const hedge = useMemo(
    () =>
      computePerpsDeltaHedge({
        asset: selectedMarket.assetHint,
        spotPrice: activeSpot,
        strikePrice: Math.max(0.01, strikeOverride),
        daysToExpiry,
        annualVolatility: annualVolPct / 100,
        yesShares: side === "yes" ? swapQuote.output : 0,
        noShares: side === "no" ? swapQuote.output : 0,
        entryCostUsdc: tradeUsdc,
      }),
    [selectedMarket.assetHint, activeSpot, strikeOverride, daysToExpiry, annualVolPct, side, swapQuote.output, tradeUsdc]
  );

  const pmEdgeBps = Math.round((hedge.impliedFairProb - selectedMarket.yesPrice) * 10000);
  const cpmmBarWidth = 100;
  const pmBarWidth =
    lvrComparison.cpmmDailyLvr > 0
      ? Math.max(6, Math.min(100, (lvrComparison.pmAmmDailyLvr / lvrComparison.cpmmDailyLvr) * 100))
      : 45;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1 className="brand-title">
            <span className="brand-dot" />
            PulseOdds
          </h1>
          <p className="subtitle">
            Solana Paradigm Gaussian <code>pm-AMM</code> Prediction Markets + Perps Delta-Hedge Desk
          </p>
        </div>

        <div className="status-pills">
          <span className={`pill ${devnetMeta.executable ? "pill-live" : "pill-warn"}`}>
            Devnet {PM_AMM_DEVNET_PROGRAMS.COMBINATOR_PREDICT.slice(0, 8)}:{" "}
            {devnetMeta.loaded
              ? `${devnetMeta.executable ? "LIVE" : "OFFLINE"} · ${devnetMeta.accountCount} accts (${devnetMeta.liveDecodedCount} decoded)`
              : "Syncing Devnet..."}
          </span>
          <span className={`pill ${spots.source === "live" ? "pill-live" : "pill-warn"}`}>
            {spots.source.toUpperCase()} Spot · SOL {formatUsd(spots.SOL)} · BTC {formatUsd(spots.BTC, 0)} · ETH {formatUsd(spots.ETH, 0)}
          </span>
          <button className="btn-refresh" onClick={() => void refreshTelemetry()} disabled={refreshing}>
            {refreshing ? "Syncing..." : "Refresh Feeds"}
          </button>
        </div>
      </header>

      <section className="market-strip" aria-label="Prediction markets">
        {markets.map((m) => {
          const res = checkGaussianInvariantResidual(m.reserveYes, m.reserveNo, m.lEff);
          return (
            <button
              key={m.pubkey}
              type="button"
              className={`market-card ${m.pubkey === selectedMarket.pubkey ? "active" : ""}`}
              onClick={() => setSelectedPubkey(m.pubkey)}
            >
              <div className="market-head">
                <span>
                  #{m.marketId} · {m.assetHint} · {m.isLiveDevnet ? "DEVNET" : "CALIBRATED"}
                </span>
                <span className="badge-ok">Φ err {res.toFixed(4)}</span>
              </div>
              <div className="market-name">{m.name}</div>
              <div className="market-metrics">
                <span>YES <strong>{(m.yesPrice * 100).toFixed(1)}%</strong></span>
                <span>L_eff <strong>{m.lEff.toFixed(0)}</strong></span>
                <span>Reserves <strong>{m.reserveYes.toFixed(0)} / {m.reserveNo.toFixed(0)}</strong></span>
              </div>
            </button>
          );
        })}
      </section>

      <main className="desk-grid">
        {/* Left Panel: Paradigm Gaussian pm-AMM Execution & LVR */}
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">1. Paradigm Gaussian pm-AMM Execution</h2>
            <span className="panel-tag">Invariant Residual {invariantResidual.toFixed(4)}</span>
          </div>

          <div className="toggle-row">
            <button
              type="button"
              className={`toggle-btn yes ${side === "yes" ? "active" : ""}`}
              onClick={() => setSide("yes")}
            >
              BUY YES ({(selectedMarket.yesPrice * 100).toFixed(1)}¢)
            </button>
            <button
              type="button"
              className={`toggle-btn no ${side === "no" ? "active" : ""}`}
              onClick={() => setSide("no")}
            >
              BUY NO ({((1 - selectedMarket.yesPrice) * 100).toFixed(1)}¢)
            </button>
          </div>

          <div className="control-group">
            <label className="control-label" htmlFor="trade-usdc-range">
              <span>Order Notional (USDC · 2% swap fee split DAO/Creator)</span>
              <strong>{formatUsd(tradeUsdc, 0)}</strong>
            </label>
            <input
              id="trade-usdc-range"
              type="range"
              min={25}
              max={2500}
              step={25}
              value={tradeUsdc}
              onChange={(e) => setTradeUsdc(Number(e.target.value))}
            />
            <input
              className="num-input"
              type="number"
              min={1}
              max={50000}
              value={tradeUsdc}
              onChange={(e) => setTradeUsdc(Math.max(1, Number(e.target.value) || 0))}
            />
          </div>

          <div className="kpi-grid">
            <div className="kpi-box">
              <div className="kpi-label">Estimated {side.toUpperCase()} Shares Out</div>
              <div className="kpi-value kpi-mint">{swapQuote.output.toFixed(2)}</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Effective Entry (incl. {formatUsd(swapQuote.feeUsdc)} fee)</div>
              <div className="kpi-value">{(swapQuote.avgFillPrice * 100).toFixed(2)}¢ / share</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Post-Trade YES Probability</div>
              <div className="kpi-value kpi-purple">{(swapQuote.priceAfter * 100).toFixed(2)}%</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Curve Price Impact</div>
              <div className="kpi-value">{(swapQuote.priceImpact * 100).toFixed(2)}%</div>
            </div>
          </div>

          <div className="section-sub">Uniform LVR vs Naive CPMM (Same Pool Value {formatUsd(lvrComparison.pmAmmPoolVal)})</div>
          <div className="lvr-bars">
            <div className="bar-row">
              <span>pm-AMM LVR/day</span>
              <div className="bar-track">
                <div className="bar-fill-pm" style={{ width: `${pmBarWidth}%` }} />
              </div>
              <strong>{formatUsd(lvrComparison.pmAmmDailyLvr)}</strong>
            </div>
            <div className="bar-row">
              <span>CPMM LVR/day</span>
              <div className="bar-track">
                <div className="bar-fill-cpmm" style={{ width: `${cpmmBarWidth}%` }} />
              </div>
              <strong>{formatUsd(lvrComparison.cpmmDailyLvr)}</strong>
            </div>
            <div style={{ fontSize: "0.78rem", color: "#14f195", fontWeight: 600 }}>
              LVR Bleed Reduction: {lvrComparison.lvrReductionPct.toFixed(1)}% vs x·y=k binary pool
            </div>
          </div>

          <div className="section-sub">Dynamic LP Yield Preview</div>
          <div className="control-group">
            <label className="control-label" htmlFor="lp-range">
              <span>LP Deposit Size</span>
              <strong>{formatUsd(lpDepositUsdc, 0)} → +{lpPreview.poolSharePct.toFixed(2)}% pool share (~{formatUsd(lpPreview.estDailyYield)}/day)</strong>
            </label>
            <input
              id="lp-range"
              type="range"
              min={100}
              max={10000}
              step={100}
              value={lpDepositUsdc}
              onChange={(e) => setLpDepositUsdc(Number(e.target.value))}
            />
          </div>
        </section>

        {/* Right Panel: Black-Scholes Digital Perps Delta-Hedge */}
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">2. Perps Delta-Hedge Engine ({selectedMarket.assetHint}-PERP)</h2>
            <span className="panel-tag">Spot {formatUsd(activeSpot)}</span>
          </div>

          <div className="kpi-grid" style={{ marginTop: 0, marginBottom: 14 }}>
            <div className="kpi-box">
              <div className="kpi-label">Black-Scholes Digital Fair P</div>
              <div className="kpi-value kpi-purple">{(hedge.impliedFairProb * 100).toFixed(2)}%</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Model vs pm-AMM Edge</div>
              <div className={`kpi-value ${pmEdgeBps >= 0 ? "kpi-mint" : "kpi-amber"}`}>
                {pmEdgeBps >= 0 ? `+${pmEdgeBps}` : pmEdgeBps} bps
              </div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Required {selectedMarket.assetHint}-PERP Hedge</div>
              <div className="kpi-value kpi-mint">
                {hedge.recommendedPerpDirection} {hedge.recommendedPerpSizeBase.toFixed(4)} {selectedMarket.assetHint}
              </div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">Perp Notional &amp; Hourly Carry</div>
              <div className="kpi-value">
                {formatUsd(hedge.recommendedPerpNotionalUsd)} ({hedge.hourlyFundingCarryUsd >= 0 ? "+" : ""}
                {formatUsd(hedge.hourlyFundingCarryUsd, 3)}/hr)
              </div>
            </div>
          </div>

          <div className="control-group">
            <label className="control-label" htmlFor="strike-range">
              <span>Event Strike Price ({selectedMarket.assetHint})</span>
              <strong>{formatUsd(strikeOverride, strikeOverride > 1000 ? 0 : 2)}</strong>
            </label>
            <input
              id="strike-range"
              type="range"
              min={Math.max(1, Math.round(activeSpot * 0.7 * 100) / 100)}
              max={Math.round(activeSpot * 1.35 * 100) / 100}
              step={activeSpot > 10000 ? 250 : activeSpot > 500 ? 25 : 0.5}
              value={strikeOverride}
              onChange={(e) => setStrikeOverride(Number(e.target.value))}
            />
          </div>

          <div className="control-group">
            <label className="control-label" htmlFor="vol-range">
              <span>Implied Annual Volatility (σ) &amp; Expiry Horizon</span>
              <strong>{annualVolPct}% IV · {daysToExpiry}d</strong>
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <input
                id="vol-range"
                type="range"
                min={20}
                max={180}
                step={5}
                value={annualVolPct}
                onChange={(e) => setAnnualVolPct(Number(e.target.value))}
              />
              <input
                aria-label="Days to expiry"
                type="range"
                min={1}
                max={30}
                step={1}
                value={daysToExpiry}
                onChange={(e) => setDaysToExpiry(Number(e.target.value))}
              />
            </div>
          </div>

          <PayoffChart curve={hedge.payoffCurve} />

          <table className="payoff-table">
            <thead>
              <tr>
                <th>Shocked {selectedMarket.assetHint}</th>
                <th>Binary PnL</th>
                <th>Perp Hedge PnL</th>
                <th>Hedged Net PnL</th>
              </tr>
            </thead>
            <tbody>
              {hedge.payoffCurve.map((row) => (
                <tr key={row.spot}>
                  <td>{formatUsd(row.spot)}</td>
                  <td className={row.binaryPnl >= 0 ? "pos" : "neg"}>{formatUsd(row.binaryPnl)}</td>
                  <td className={row.perpPnl >= 0 ? "pos" : "neg"}>{formatUsd(row.perpPnl)}</td>
                  <td className={row.hedgedNetPnl >= 0 ? "pos" : "neg"}>
                    <strong>{formatUsd(row.hedgedNetPnl)}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </main>

      <footer className="footer-note">
        Verified Read-Only Solana Devnet Programs:{" "}
        <code>{PM_AMM_DEVNET_PROGRAMS.COMBINATOR_PREDICT}</code> &amp;{" "}
        <code>{PM_AMM_DEVNET_PROGRAMS.SPARKFUN_PM_AMM}</code> · Built on <code>@pm-amm/sdk</code>
      </footer>
    </div>
  );
}

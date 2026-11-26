# PulseOdds — Solana Paradigm `pm-AMM` & Perps Delta-Hedge Desk

Interactive institutional execution and hedging workbench bridging **Paradigm's Gaussian `pm-AMM`** (`@pm-amm/sdk`) prediction markets with **Black-Scholes digital-call Perpetual Futures delta-hedging**.

- **Live Web App**: https://z121245017-ai.github.io/pulseodds-solana/
- **Target Ecosystem**: Solana (`@solana/web3.js` + `@pm-amm/sdk` Devnet `EvWE8LGzzyZRDASKLnLBy9qZRuL8iaJYiPf2mRZh75yV` & `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`)

## Core Architecture

1. **Dynamic Gaussian `pm-AMM` Execution & LVR Desk** (`src/lib/pmAmmMath.ts`)
   - Time-decaying liquidity invariant $L_{\text{eff}} = L_0 \sqrt{(T - t) / T}$ and Gaussian invariant residual telemetry.
   - Accurate fee-aware swap quotes matching on-chain 2% USDC fee semantics.
   - Real-time LVR comparison vs naive constant-product ($x \cdot y = k$) binary pools.
2. **Perps Delta-Hedge Engine** (`src/lib/perpsHedgeEngine.ts`)
   - Closed-form digital call $\Delta = \frac{\phi(d_2)}{S \sigma \sqrt{T}}$ over live `SOL` / `BTC` / `ETH` spot prices.
   - Computes exact `SHORT` / `LONG` perp hedge notional, hourly funding carry, implied edge in bps vs AMM price, and shock payoff curve (`-15%` to `+15%`).
3. **Live Solana Devnet Anchor Reader** (`src/lib/devnetClient.ts`)
   - Reads and decodes deployed Devnet `pm-AMM` program state and falls back seamlessly to calibrated demo markets when filtered Devnet markets are settled/expired.

## Quick Verification

```bash
npm install
npm test
npm run build
npm run verify:devnet
```

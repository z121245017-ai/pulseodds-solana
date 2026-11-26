import { Connection, PublicKey } from "@solana/web3.js";
import { capitalPhi, computeEffectiveL, i80f48ToNumber, phi, phiInv, priceFromReserves } from "./pmAmmMath.ts";

export const PM_AMM_DEVNET_PROGRAMS = {
  COMBINATOR_PREDICT: "EvWE8LGzzyZRDASKLnLBy9qZRuL8iaJYiPf2mRZh75yV",
  SPARKFUN_PM_AMM: "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y",
} as const;

// Anchor 8-byte discriminator for `Market`: [219, 190, 213, 55, 0, 227, 198, 154] -> base58
const MARKET_DISCRIMINATOR = new Uint8Array([219, 190, 213, 55, 0, 227, 198, 154]);
const DEVNET_RPC = "https://api.devnet.solana.com";

export interface DecodedPmAmmMarket {
  pubkey: string;
  name: string;
  marketId: number;
  startTs: number;
  endTs: number;
  lZero: number;
  lEff: number;
  reserveYes: number;
  reserveNo: number;
  yesPrice: number;
  resolved: boolean;
  isLiveDevnet: boolean;
  assetHint: "SOL" | "BTC" | "ETH";
  strikeHint: number;
}

function readU64LE(view: DataView, offset: number): bigint {
  return view.getBigUint64(offset, true);
}

function readI64LE(view: DataView, offset: number): bigint {
  return view.getBigInt64(offset, true);
}

function readU128LE(view: DataView, offset: number): bigint {
  const lo = view.getBigUint64(offset, true);
  const hi = view.getBigUint64(offset + 8, true);
  return (hi << 64n) + lo;
}

function inferAssetAndStrike(name: string): { assetHint: "SOL" | "BTC" | "ETH"; strikeHint: number } {
  const upper = name.toUpperCase();
  const numMatch = name.match(/\$?(\d[\d,.]*)\s*([kK])?/);
  let strike = numMatch ? Number(numMatch[1].replace(/,/g, "")) : 0;
  if (numMatch?.[2]) strike *= 1000;

  if (upper.includes("BTC") || upper.includes("BITCOIN")) {
    return { assetHint: "BTC", strikeHint: strike > 1000 ? strike : 65000 };
  }
  if (upper.includes("ETH") || upper.includes("ETHEREUM")) {
    return { assetHint: "ETH", strikeHint: strike > 100 ? strike : 1800 };
  }
  return { assetHint: "SOL", strikeHint: strike > 5 ? strike : 75 };
}

/**
 * Decodes an on-chain Anchor `Market` account buffer matching @pm-amm/sdk pm_amm.json layout.
 */
export function decodeMarketAccount(pubkey: string, bytes: Uint8Array): DecodedPmAmmMarket | null {
  if (bytes.length < 344) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== MARKET_DISCRIMINATOR[i]) return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  off += 32; // authority
  const marketId = Number(readU64LE(view, off));
  off += 8;
  off += 32 * 4; // collateral_mint, yes_mint, no_mint, vault
  const startTs = Number(readI64LE(view, off));
  off += 8;
  const endTs = Number(readI64LE(view, off));
  off += 8;
  const lZeroRaw = readU128LE(view, off);
  off += 16;
  const reserveYesRaw = readU128LE(view, off);
  off += 16;
  const reserveNoRaw = readU128LE(view, off);
  off += 16;
  off += 8; // last_accrual_ts
  off += 16 * 2; // cum_yes_per_share, cum_no_per_share
  off += 8 * 2; // total_yes_distributed, total_no_distributed
  off += 16; // total_lp_shares
  const resolved = bytes[off] !== 0;
  off += 1;
  off += 1; // winning_side
  off += 1; // bump
  const nameBytes = bytes.slice(off, off + 64);
  const rawName = new TextDecoder().decode(nameBytes).replace(/\0+$/, "").trim();
  const name = rawName || `Devnet Market #${marketId}`;

  const lZero = i80f48ToNumber(lZeroRaw) / 1e6;
  const reserveYes = i80f48ToNumber(reserveYesRaw) / 1e6;
  const reserveNo = i80f48ToNumber(reserveNoRaw) / 1e6;

  const nowSec = Math.floor(Date.now() / 1000);
  const totalDur = Math.max(1, endTs - startTs);
  const rem = Math.max(0, endTs - nowSec);
  const lEff = computeEffectiveL(lZero, totalDur, rem) || lZero;
  const yesPrice =
    lEff > 0 ? priceFromReserves(reserveYes, reserveNo, lEff) : 0.5;
  const hints = inferAssetAndStrike(name);

  return {
    pubkey,
    name,
    marketId,
    startTs,
    endTs,
    lZero,
    lEff,
    reserveYes,
    reserveNo,
    yesPrice,
    resolved,
    isLiveDevnet: true,
    ...hints,
  };
}

function buildOnCurveMarket({
  pubkey,
  name,
  marketId,
  startTs,
  endTs,
  lZero,
  targetPrice,
  assetHint,
  strikeHint,
}: {
  pubkey: string;
  name: string;
  marketId: number;
  startTs: number;
  endTs: number;
  lZero: number;
  targetPrice: number;
  assetHint: "SOL" | "BTC" | "ETH";
  strikeHint: number;
}): DecodedPmAmmMarket {
  const now = Math.floor(Date.now() / 1000);
  const lEff = computeEffectiveL(lZero, Math.max(1, endTs - startTs), Math.max(1, endTs - now)) || lZero;
  const u = phiInv(targetPrice);
  const reserveNo = lEff * (u * capitalPhi(u) + phi(u));
  const reserveYes = reserveNo - lEff * u;
  return {
    pubkey,
    name,
    marketId,
    startTs,
    endTs,
    lZero,
    lEff,
    reserveYes,
    reserveNo,
    yesPrice: priceFromReserves(reserveYes, reserveNo, lEff),
    resolved: false,
    isLiveDevnet: false,
    assetHint,
    strikeHint,
  };
}

export function getCuratedMarkets(): DecodedPmAmmMarket[] {
  const now = Math.floor(Date.now() / 1000);
  return [
    buildOnCurveMarket({
      pubkey: "DemoSol75Market11111111111111111111111111111",
      name: "Will SOL settle above $75.00 by Friday 16:00 UTC?",
      marketId: 101,
      startTs: now - 2 * 86400,
      endTs: now + 5 * 86400,
      lZero: 12000,
      targetPrice: 0.43,
      assetHint: "SOL",
      strikeHint: 75,
    }),
    buildOnCurveMarket({
      pubkey: "DemoBtc65kMarket1111111111111111111111111111",
      name: "Will BTC break $65,000 before Dec 5 close?",
      marketId: 102,
      startTs: now - 86400,
      endTs: now + 6 * 86400,
      lZero: 25000,
      targetPrice: 0.36,
      assetHint: "BTC",
      strikeHint: 65000,
    }),
    buildOnCurveMarket({
      pubkey: "DemoEth1800Market111111111111111111111111111",
      name: "Will ETH reclaim $1,800 within 7 days?",
      marketId: 103,
      startTs: now - 3 * 86400,
      endTs: now + 4 * 86400,
      lZero: 16000,
      targetPrice: 0.47,
      assetHint: "ETH",
      strikeHint: 1800,
    }),
  ];
}

export async function fetchDevnetPmAmmState(rpcUrl = DEVNET_RPC): Promise<{
  programExecutable: boolean;
  programAccountCount: number;
  markets: DecodedPmAmmMarket[];
}> {
  const conn = new Connection(rpcUrl, "confirmed");
  const pid = new PublicKey(PM_AMM_DEVNET_PROGRAMS.COMBINATOR_PREDICT);

  const [progInfo, accounts] = await Promise.all([
    conn.getAccountInfo(pid),
    conn.getProgramAccounts(pid, {
      filters: [{ dataSize: 344 }],
    }).catch(() => []),
  ]);

  // Also query wider accounts if market struct grew past 344 bytes
  const allAccounts =
    accounts.length > 0
      ? accounts
      : await conn.getProgramAccounts(pid).catch(() => []);

  const decoded: DecodedPmAmmMarket[] = [];
  for (const acc of allAccounts) {
    const m = decodeMarketAccount(acc.pubkey.toBase58(), acc.account.data);
    if (m && m.lZero > 0 && !m.resolved && m.name.length >= 4) {
      decoded.push(m);
    }
  }

  return {
    programExecutable: Boolean(progInfo?.executable),
    programAccountCount: allAccounts.length,
    markets: decoded.length > 0 ? decoded.slice(0, 8) : getCuratedMarkets(),
  };
}

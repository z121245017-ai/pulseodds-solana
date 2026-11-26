import { Connection, PublicKey } from "@solana/web3.js";

const DEVNET_RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const PROGRAMS = [
  ["COMBINATOR_PREDICT", "EvWE8LGzzyZRDASKLnLBy9qZRuL8iaJYiPf2mRZh75yV"],
  ["SPARKFUN_PM_AMM", "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"],
];

async function main() {
  const conn = new Connection(DEVNET_RPC, "confirmed");
  for (const [label, addr] of PROGRAMS) {
    const pid = new PublicKey(addr);
    const info = await conn.getAccountInfo(pid);
    const accts = await conn.getProgramAccounts(pid, { dataSlice: { offset: 0, length: 0 } });
    console.log(
      `[DEVNET] ${label} (${addr}): executable=${Boolean(info?.executable)} lamports=${info?.lamports ?? 0} accounts=${accts.length}`
    );
    if (!info?.executable) {
      throw new Error(`Program ${addr} is not executable on ${DEVNET_RPC}`);
    }
  }

  // Live spot verification via CoinGecko -> Coinbase fallback
  let spotMsg = "fallback";
  try {
    const cg = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd"
    );
    if (cg.ok) {
      const data = await cg.json();
      spotMsg = `CoinGecko SOL=$${data.solana?.usd} BTC=$${data.bitcoin?.usd} ETH=$${data.ethereum?.usd}`;
    }
  } catch {
    // ignore
  }
  console.log(`[SPOT] ${spotMsg}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

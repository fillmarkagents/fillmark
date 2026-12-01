// The zkVM record reads router v3 stats for the asset list it is given, and commits that list's
// digest. This checks the list is every token FillmarkFeeds registered up to a block (feeds are
// add-only, so its StockAdded and CryptoAdded events are the full set) and prints the digest the
// proof must carry. Usage: tsx test/zkassets.ts <block>
import { concat, createPublicClient, http, keccak256, parseAbi, stringToHex, toHex, type Address, type Hex } from "viem";
import { ASSETS } from "../src/config";

export const FEEDS: Address = "0xa54584AA004DD9E60522437A96F700d6d283EAA0";
const FEEDS_DEPLOY_BLOCK = 117181485n; // its first tokens were added at 117181497
const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { retryCount: 10, retryDelay: 400, timeout: 60_000 }) });
const events = parseAbi([
  "event StockAdded(address indexed token, address indexed feed, string ticker, uint8 decimals, uint32 maxAge, bool multiplierInFeed)",
  "event CryptoAdded(address indexed token, address indexed feed, string ticker, uint8 decimals, uint32 maxAge)",
]);

// Same bytes as fillmark_zk_core::assets_digest: per asset, ticker length, ticker, token.
export function assetsDigest(list: { ticker: string; token: Address }[]): Hex {
  return keccak256(concat(list.flatMap((a) => [toHex(Buffer.byteLength(a.ticker), { size: 1 }), stringToHex(a.ticker), a.token])));
}

/// Throws unless the asset list equals every token FillmarkFeeds registered up to the block.
export async function assetsComplete(to: bigint): Promise<Hex> {
  const added = new Map<string, string>();
  for (let from = FEEDS_DEPLOY_BLOCK; from <= to; from += 5_000_000n) {
    const end = from + 4_999_999n < to ? from + 4_999_999n : to;
    // One event per request: the public node allows a wide range only for a single topic.
    const logs = (await Promise.all(events.map((event) => client.getLogs({ address: FEEDS, event, fromBlock: from, toBlock: end })))).flat();
    for (const l of logs) {
      const token = l.args.token!.toLowerCase();
      if (added.has(token)) throw new Error(`token ${token} added twice`);
      added.set(token, l.args.ticker!);
    }
  }
  const listed = new Map(ASSETS.map((a) => [a.token.toLowerCase(), a.ticker]));
  const missing = [...added].filter(([t]) => !listed.has(t)).map(([t, s]) => `${s} ${t}`);
  const extra = [...listed].filter(([t]) => !added.has(t)).map(([t, s]) => `${s} ${t}`);
  const renamed = [...added].filter(([t, s]) => listed.has(t) && listed.get(t) !== s).map(([t]) => t);
  if (missing.length || extra.length || renamed.length) {
    throw new Error(`asset list differs from FillmarkFeeds at ${to}: missing ${missing.join(", ") || "none"}; not registered ${extra.join(", ") || "none"}; ticker differs ${renamed.join(", ") || "none"}`);
  }
  return assetsDigest(ASSETS);
}

async function main() {
  const to = BigInt(process.argv[2] ?? "");
  const digest = await assetsComplete(to);
  console.log(JSON.stringify({ block: to.toString(), assets: ASSETS.length, digest }));
  console.log("ZK_ASSETS_COMPLETE");
}
if (process.argv[1]?.endsWith("zkassets.ts")) main().catch((e) => { console.error(e); process.exit(1); });

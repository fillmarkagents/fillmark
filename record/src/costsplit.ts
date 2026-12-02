// A fill's cost against the reference price, split by cause: the agent's order (the fill price
// without the pool fee against the pool's price right before the swap), the pool fee, and the
// market gap that is left (about the pool's price against the reference price before the trade,
// where the reference price's update timing sits).
//
// Every router read the pool's slot0 right before its swap and logged it in Filled as
// fill.sqrtPriceX96, with the fill's exact amounts. The pool's own Swap logs in the fill's block give
// the fill's own swap (the price it left) and count the swaps that came before it.
import { getAddress, pad, parseAbi, toEventSelector, toHex, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { DEPLOY_BLOCK_V1, DEPLOY_BLOCK_V2, DEPLOY_BLOCK_V3, ROUTER_V1, ROUTER_V2, ROUTER_V3, USDG, assetOf } from "./config";
import { getLogs } from "./load";
import { decodeRouterLogs, type Decoded } from "./record";
import { decodePoolEvent, poolEventsAbi } from "./replay/pool";
import { routerV1Abi } from "./routerV1Abi";
import { routerV2Abi } from "./routerV2Abi";
import { routerV3Abi } from "./routerV3Abi";

export const SWAP_TOPIC: Hex = toEventSelector(poolEventsAbi[0]);
const poolAbi = parseAbi(["function fee() view returns (uint24)"]);

export type CostSplit = {
  pool: Address;
  feePips: number; // the pool's fee tier, in millionths
  sqrtBefore: bigint; // the pool's sqrtPriceX96 right before the fill's swap, as the router logged it
  midBefore: bigint; // that price as USDG per whole token, 8 decimals: the router's prices.spot
  sameBlockSwaps: number; // swaps in that pool earlier in the fill's block, its own transaction included
  sameBlockAgentFills: number; // of those, fills of the same agent: their price move counts as market gap here
  // True when the pool's price right before this fill equals the price the agent's last earlier fill
  // in that pool left: nothing moved the pool between them. Null with no such fill.
  atOwnLastFillPrice: boolean | null;
  totalBps: number; // the cost on record (the router's shortfall), positive = worse for the client
  impactBps: number; // fill price without the pool fee against midBefore, rounding of the amounts included
  poolFeeBps: number; // fill price against the same price without the pool fee
  marketGapBps: number; // the rest: totalBps - impactBps - poolFeeBps
};

// Filled's fields the split reads (all three routers log them).
export type FilledFields = {
  pool: Address;
  buy: boolean;
  stock: Address;
  usdgAmount: bigint;
  stockAmount: bigint;
  stockDecimals: number;
  sqrtPriceX96: bigint;
  spot: bigint; // prices.spot, 8 decimals
  shortfall: bigint; // bps x 100
};

const ONE = 10n ** 18n; // prices scaled by 1e18 per whole token, so bps come out with room to spare
const Q192 = 1n << 192n;

function midOf(sqrtPriceX96: bigint, usdgIsToken0: boolean, decimals: number): bigint {
  const sq = sqrtPriceX96 * sqrtPriceX96;
  const whole = 10n ** BigInt(decimals);
  // token1 per token0 in raw units is sq / 2^192.
  return usdgIsToken0 ? (Q192 * whole * ONE) / (sq * 1_000_000n) : (sq * whole * ONE) / (Q192 * 1_000_000n);
}

// (a - b) / b in bps, signed so that positive is worse for the client.
const bps = (a: bigint, b: bigint, buy: boolean) => (buy ? 1 : -1) * (Number(((a - b) * 100_000_000n) / b) / 10_000);
const round2 = (x: number) => Math.round(x * 100) / 100;

// The split of one fill from its Filled fields and its pool's fee tier. Pure.
export function splitFill(f: FilledFields, feePips: number, sameBlock: { swaps: number; agentFills: number }, atOwnLastFillPrice: boolean | null = null): CostSplit {
  // The router orders the pool's tokens by address, as Uniswap does.
  const usdgIsToken0 = BigInt(USDG) < BigInt(f.stock);
  const whole = 10n ** BigInt(f.stockDecimals);
  const keep = 1_000_000n - BigInt(feePips);
  // The pool takes its fee from the input: the USDG on a buy, the tokens on a sale.
  const fillPrice = (f.usdgAmount * whole * ONE) / (f.stockAmount * 1_000_000n);
  const exFee = f.buy ? (f.usdgAmount * keep * whole * ONE) / (1_000_000n * f.stockAmount * 1_000_000n) : (f.usdgAmount * whole * ONE * 1_000_000n) / (f.stockAmount * keep * 1_000_000n);
  const mid = midOf(f.sqrtPriceX96, usdgIsToken0, Number(f.stockDecimals));
  const totalBps = Number(f.shortfall) / 100;
  const impactBps = round2(bps(exFee, mid, f.buy));
  const poolFeeBps = round2(bps(fillPrice, exFee, f.buy));
  return {
    pool: getAddress(f.pool),
    feePips,
    sqrtBefore: f.sqrtPriceX96,
    midBefore: f.spot,
    sameBlockSwaps: sameBlock.swaps,
    sameBlockAgentFills: sameBlock.agentFills,
    atOwnLastFillPrice,
    totalBps,
    impactBps,
    poolFeeBps,
    marketGapBps: round2(totalBps - impactBps - poolFeeBps),
  };
}

// A decoded Filled log's fields for the split.
export function filledFields(l: Decoded): FilledFields {
  const a = l.args as { pool: Address; fill: { buy: boolean; stock: Address; usdgAmount: bigint; stockAmount: bigint; stockDecimals: number; sqrtPriceX96: bigint }; prices: { spot: bigint; shortfall: bigint } };
  return { pool: a.pool, buy: a.fill.buy, stock: a.fill.stock, usdgAmount: a.fill.usdgAmount, stockAmount: a.fill.stockAmount, stockDecimals: Number(a.fill.stockDecimals), sqrtPriceX96: a.fill.sqrtPriceX96, spot: a.prices.spot, shortfall: a.prices.shortfall };
}

const fees = new Map<string, Promise<number>>();
function feeOf(client: PublicClient, pool: Address): Promise<number> {
  const key = pool.toLowerCase();
  if (!fees.has(key)) {
    const p = client.readContract({ address: pool, abi: poolAbi, functionName: "fee" }).then(Number);
    p.catch(() => fees.delete(key));
    fees.set(key, p);
  }
  return fees.get(key)!;
}

const ROUTERS: [Address, bigint, Abi][] = [
  [ROUTER_V1, DEPLOY_BLOCK_V1, routerV1Abi as Abi],
  [ROUTER_V2, DEPLOY_BLOCK_V2, routerV2Abi as Abi],
  [ROUTER_V3, DEPLOY_BLOCK_V3, routerV3Abi as Abi],
];
const filledTopic = (abi: Abi) => toEventSelector(abi.find((x) => x.type === "event" && x.name === "Filled") as never);

export type FillSplit = { tx: Hex; logIndex: number; block: bigint; router: Address; asset: string | null; side: "buy" | "sell"; usdg: bigint; sqrtAfter: bigint } & CostSplit;

// Every fill of one agent up to `toBlock`, newest first, split by cause, with the median and the
// largest impactBps. Reads the agent's Filled logs (agentId is indexed), each pool's fee tier,
// and the Swap logs of each fill's pool in the fill's block.
export async function agentCostSplits(client: PublicClient, agentId: bigint, o: { toBlock: bigint }) {
  const raw = (
    await Promise.all(ROUTERS.map(([router, from, abi]) => getLogs(client, { address: router, topics: [filledTopic(abi), null, pad(toHex(agentId))] }, from, o.toBlock, 5_000_000n)))
  ).flat();
  const filled = decodeRouterLogs(raw)
    .filter((l) => l.name === "Filled" && (l.args.agentId as bigint) === agentId && l.blockNumber <= o.toBlock)
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  const read = await Promise.all(
    filled.map(async (l) => {
      const f = filledFields(l);
      const pool = getAddress(f.pool);
      const [fee, logs] = await Promise.all([feeOf(client, pool), getLogs(client, { address: pool, topics: [SWAP_TOPIC] }, l.blockNumber, l.blockNumber, 1n)]);
      const swaps = logs.map((x) => ({ log: x, e: decodePoolEvent(x) })).filter((x) => x.e?.kind === "Swap");
      // The fill's own swap: the last one before Filled in its transaction that moved the fill's amounts.
      const abs = (x: bigint) => (x < 0n ? -x : x);
      const want = [f.usdgAmount, f.stockAmount].sort((x, y) => (x < y ? -1 : 1)).join(",");
      const own = swaps
        .filter(({ log, e }) => log.transactionHash.toLowerCase() === l.transactionHash.toLowerCase() && log.logIndex < l.logIndex && e?.kind === "Swap" && [abs(e.amount0), abs(e.amount1)].sort((x, y) => (x < y ? -1 : 1)).join(",") === want)
        .pop();
      if (!own || own.e?.kind !== "Swap") throw new Error(`no swap for the fill in ${l.transactionHash}`);
      return { l, f, pool, fee, earlier: swaps.filter(({ log }) => log.logIndex < own.log.logIndex).length, after: own.e.sqrtPriceX96 };
    }),
  );
  const splits = read.map(({ l, f, pool, fee, earlier, after }, i) => {
    // Earlier fills of this agent in the same pool and block, its own transaction included.
    const agentFills = read.slice(0, i).filter((x) => x.l.blockNumber === l.blockNumber && x.pool === pool).length;
    const last = read.slice(0, i).filter((x) => x.pool === pool).pop();
    const split: FillSplit = {
      tx: l.transactionHash,
      logIndex: l.logIndex,
      block: l.blockNumber,
      router: getAddress(l.router),
      asset: assetOf(f.stock)?.ticker ?? null,
      side: f.buy ? "buy" : "sell",
      usdg: f.usdgAmount,
      sqrtAfter: after,
      ...splitFill(f, fee, { swaps: earlier, agentFills }, last ? last.after === f.sqrtPriceX96 : null),
    };
    return split;
  });
  splits.reverse();
  const impacts = splits.map((x) => x.impactBps).sort((a, b) => a - b);
  const n = impacts.length;
  const median = n === 0 ? null : n % 2 ? impacts[(n - 1) / 2] : round2((impacts[n / 2 - 1] + impacts[n / 2]) / 2);
  const worst = splits.reduce<FillSplit | null>((w, x) => (!w || x.impactBps > w.impactBps ? x : w), null);
  return { agentId, toBlock: o.toBlock, fills: splits, impact: { medianBps: median, worstBps: worst?.impactBps ?? null, worstTx: worst?.tx ?? null } };
}

// Checks the cost split of every Fillmark fill on chain.
//   history: for each agent, every fill is split; its swap in the fill's transaction carries the
//            fill's amounts and, on router v3, ends at the price the router logged after it; the
//            price before taken from sqrtPriceX96 equals the router's prices.spot; the pool fee
//            matches the fee tier; the three parts add up to the cost on record; and the router's
//            own impact (fee included) and premium agree with the split up to the parts' products.
//   state:   also reads slot0 at the end of the block before each fill with no earlier swap in its
//            block (needs an archive RPC) and checks it equals the price the router logged.
// RPC=<url> npx tsx test/costsplit.ts <mode>
import { createPublicClient, decodeEventLog, getAddress, http, parseAbi, type PublicClient } from "viem";
import { loadLogs } from "../src/load";
import { agentCostSplits, SWAP_TOPIC } from "../src/costsplit";
import { USDG } from "../src/config";
import { poolEventsAbi } from "../src/replay/pool";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { batch: { batchSize: 10 }, retryCount: 10, retryDelay: 400 }) }) as PublicClient;
const slot0Abi = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)"]);
const mode = process.argv[2] ?? "history";
let failures = 0;
const fail = (msg: string) => {
  failures++;
  console.log(`  FAIL ${msg}`);
};

const { decoded, block } = await loadLogs(client);
const filled = decoded.filter((l) => l.name === "Filled");
const byKey = new Map(filled.map((l) => [`${l.transactionHash}:${l.logIndex}`.toLowerCase(), l]));
const agents = [...new Set(filled.map((l) => l.args.agentId as bigint))];
console.log(`${filled.length} fills of ${agents.length} agent(s) up to block ${block}`);
console.log("router agent asset side   usdg  total  market  fee  impact  same-block  unmoved  tx");
let checked = 0;
for (const agentId of agents) {
  const r = await agentCostSplits(client, agentId, { toBlock: block });
  const mine = filled.filter((l) => l.args.agentId === agentId);
  if (r.fills.length !== mine.length) fail(`agent ${agentId}: ${r.fills.length} fills split, ${mine.length} in the record`);
  for (const s of r.fills) {
    checked++;
    const l = byKey.get(`${s.tx}:${s.logIndex}`.toLowerCase());
    if (!l) {
      fail(`${s.tx}: not a fill in the record`);
      continue;
    }
    const a = l.args as { fill: { usdgAmount: bigint; stockAmount: bigint; buy: boolean; sqrtPriceX96: bigint; sqrtPriceAfter?: bigint; stock: `0x${string}`; stockDecimals: number }; prices: { spot: bigint; premium: bigint; impact: bigint } };
    console.log(`v${l.router === s.router ? "" : "?"}${["", "1", "2", "3"][["0xe542a7c8779962b8f819c4352d1436e08bc2d388", "0x15A172CAA75AB7de22E9Bb3Cd981eA8c76cBe366", "0x6F01e2bE7d1D31E88dF177bEC23392D1905FC8Aa"].map((x) => x.toLowerCase()).indexOf(s.router.toLowerCase()) + 1]} ${agentId} ${(s.asset ?? "?").padEnd(6)} ${s.side.padEnd(4)} ${(Number(s.usdg) / 1e6).toFixed(2).padStart(7)} ${s.totalBps.toFixed(2).padStart(6)} ${s.marketGapBps.toFixed(2).padStart(7)} ${s.poolFeeBps.toFixed(2).padStart(5)} ${s.impactBps.toFixed(2).padStart(6)}  ${s.sameBlockSwaps} (${s.sameBlockAgentFills})  ${String(s.atOwnLastFillPrice).padEnd(5)}  ${s.tx}`);
    const sum = Math.round((s.marketGapBps + s.poolFeeBps + s.impactBps) * 100) / 100;
    if (Math.abs(sum - s.totalBps) > 0.011) fail(`${s.tx}: parts add up to ${sum}, record says ${s.totalBps}`);
    if (s.impactBps < -0.01) fail(`${s.tx}: negative impact ${s.impactBps}`);
    const expectFee = Math.round((s.feePips / (1_000_000 - (s.side === "buy" ? s.feePips : 0))) * 1e6) / 100;
    if (Math.abs(s.poolFeeBps - expectFee) > 0.011) fail(`${s.tx}: pool fee ${s.poolFeeBps} bps, tier gives ${expectFee}`);
    // The price before, from sqrtPriceX96, against the router's spot (which may floor one unit lower).
    const sq = a.fill.sqrtPriceX96 * a.fill.sqrtPriceX96;
    const whole = 10n ** BigInt(a.fill.stockDecimals);
    const usdg0 = BigInt(USDG) < BigInt(a.fill.stock);
    const mid8 = (usdg0 ? ((1n << 192n) * whole * 10n ** 18n) / (sq * 1_000_000n) : (sq * whole * 10n ** 18n) / ((1n << 192n) * 1_000_000n)) / 10n ** 10n;
    if (s.midBefore !== a.prices.spot || mid8 - a.prices.spot > 1n || a.prices.spot - mid8 > 1n) fail(`${s.tx}: price before ${mid8}, router logged spot ${a.prices.spot}`);
    if (a.fill.sqrtPriceAfter !== undefined && s.sqrtAfter !== a.fill.sqrtPriceAfter) fail(`${s.tx}: swap ends at ${s.sqrtAfter}, router logged ${a.fill.sqrtPriceAfter}`);
    // The router's impact is fill vs spot with the fee in, so it is (1 + i)(1 + f) - 1: the split's
    // two parts plus their product. Its premium is spot vs reference, so the market gap differs from
    // it by products of the parts too. Each figure is rounded to 0.01 bps.
    const [i, f, m] = [Math.abs(s.impactBps), Math.abs(s.poolFeeBps), Math.abs(Number(a.prices.premium) / 100)];
    if (Math.abs(Number(a.prices.impact) / 100 - (s.impactBps + s.poolFeeBps)) > 0.02 + (1.5 * i * f) / 1e4) fail(`${s.tx}: router impact ${Number(a.prices.impact) / 100}, split gives ${s.impactBps + s.poolFeeBps}`);
    if (Math.abs(Number(a.prices.premium) / 100 - s.marketGapBps) > 0.03 + (1.5 * (m * (i + f) + i * f)) / 1e4) fail(`${s.tx}: router premium ${Number(a.prices.premium) / 100}, market gap ${s.marketGapBps}`);
    // The swap in the fill's transaction is in the fill's pool and carries its amounts.
    const receipt = await client.getTransactionReceipt({ hash: s.tx });
    const swaps = receipt.logs.filter((x) => x.topics[0] === SWAP_TOPIC && getAddress(x.address) === s.pool && x.logIndex < s.logIndex);
    if (swaps.length !== 1) fail(`${s.tx}: ${swaps.length} swaps in the fill's pool before the fill`);
    else {
      const e = decodeEventLog({ abi: poolEventsAbi, data: swaps[0].data, topics: swaps[0].topics as never }).args as unknown as { amount0: bigint; amount1: bigint };
      const abs = (x: bigint) => (x < 0n ? -x : x);
      const got = [abs(e.amount0), abs(e.amount1)].sort((x, y) => (x < y ? -1 : 1)).join(",");
      const want = [a.fill.usdgAmount, a.fill.stockAmount].sort((x, y) => (x < y ? -1 : 1)).join(",");
      if (got !== want) fail(`${s.tx}: swap amounts ${got}, fill amounts ${want}`);
    }
    if (mode === "state" && s.sameBlockSwaps === 0) {
      const [sqrt] = await client.readContract({ address: s.pool, abi: slot0Abi, functionName: "slot0", blockNumber: s.block - 1n });
      if (sqrt !== s.sqrtBefore) fail(`${s.tx}: slot0 at block ${s.block - 1n} is ${sqrt}, the router logged ${s.sqrtBefore}`);
    }
  }
  console.log(`agent ${agentId}: ${r.fills.length} fills, impact median ${r.impact.medianBps} bps, largest ${r.impact.worstBps} bps (${r.impact.worstTx})`);
}
if (checked !== filled.length) fail(`${checked} of ${filled.length} fills checked`);
if (failures > 0) {
  console.log(`COSTSPLIT FAILED (${mode}): ${failures}`);
  process.exit(1);
}
console.log(`COSTSPLIT OK (${mode})`);

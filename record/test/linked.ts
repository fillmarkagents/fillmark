// Checks the linked-wallet map and the trades it flags around fills.
//   tape:     every Fillmark pool kept in memory over recent blocks gives back every swap exactly
//   fork:     on a fork of mainnet, the agent wallet funds a wallet that funds another, which
//             trades just before and after a real fill of the team account; the second wallet
//             must be flagged, and the estimate must equal the fill run without its trades
//   history:  the map of agent 26144 over the whole chain, checked against Alchemy's transfer
//             index when the RPC has one; every fill's pool run again from the window's start;
//             no flags (needs an archive RPC)
// RPC=<url> npx tsx test/linked.ts <mode>
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { concat, createPublicClient, decodeErrorResult, encodeAbiParameters, decodeEventLog, encodeFunctionData, getAddress, http, keccak256, maxUint256, parseAbi, toHex, type Address, type Hex, type PublicClient } from "viem";
import { ASSETS, ROUTER_V3, USDG } from "../src/config";
import { routerV3Abi } from "../src/routerV3Abi";
import { linkedTrades, estimate } from "../src/linked";
import { seedsOf } from "../src/links";
import { getLogs, loadLogs } from "../src/load";
import { MemoryPool, applyLiquidityEvent, applySwapEvent, decodePoolEvent } from "../src/replay/pool";
import { viewAt } from "../src/replay/view";
import { getAmount0Delta, getAmount1Delta, getSqrtRatioAtTick } from "../src/replay/v3math";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const make = (url: string) => createPublicClient({ transport: http(url, { batch: { batchSize: 10 }, retryCount: 10, retryDelay: 400 }) }) as PublicClient;
const client = make(rpc);
const AGENT = 26144n;
const AGENT_WALLET: Address = "0xDCe0AAc0A8E6629A0ae3c739ced29B8B31c960B8";
const TEAM: Address = "0xB5667f1c68bADFc54CE5eaCc60EACb89473Ec37C";
const CBBTC: Address = "0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4";
const FILL_GAS = 1_500_000n;
const SWAP_GAS = 3_000_000n;
let failures = 0;
const fail = (m: string) => {
  failures++;
  console.log(`FAIL ${m}`);
};
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

async function tape() {
  const head = (await client.getBlockNumber()) - 20n;
  const start = head - 2000n;
  const pools = new Set<string>();
  for (const a of ASSETS) {
    const pc = (await client.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "poolOf", args: [a.token] })) as { pool: Address; active: boolean };
    if (pc.active) pools.add(pc.pool);
  }
  let swaps = 0;
  let liquidity = 0;
  for (const pool of pools) {
    const p = await MemoryPool.at(await viewAt(client, start), pool as Address);
    const logs = (await getLogs(client, { address: pool as Address, topics: [] }, start + 1n, head, 100_000n)).sort((x, y) => Number(x.blockNumber - y.blockNumber) || x.logIndex - y.logIndex);
    for (const l of logs) {
      const e = decodePoolEvent(l);
      if (!e) continue;
      if (e.kind === "Swap") {
        swaps++;
        if (!(await applySwapEvent(p, e))) {
          fail(`${pool}: swap in ${l.transactionHash} not reproduced`);
          break;
        }
      } else {
        liquidity++;
        if (!(await applyLiquidityEvent(p, e))) {
          fail(`${pool}: ${e.kind} in ${l.transactionHash} not reproduced`);
          break;
        }
      }
    }
  }
  console.log(`${pools.size} pools, blocks ${start + 1n}-${head}: ${swaps} swaps and ${liquidity} mints or burns run again`);
}

async function rpcCall(c: PublicClient, method: string, params: unknown[]) {
  return c.request({ method: method as never, params: params as never });
}
// The agent sends fills with a fixed 1.5M gas: the router forwards fixed gas to its feedback call.
async function send(c: PublicClient, from: Address, to: Address | null, data: Hex = "0x", value = 0n, gas?: bigint): Promise<Hex> {
  const hash = (await rpcCall(c, "eth_sendTransaction", [{ from, to, data, value: toHex(value), ...(gas ? { gas: toHex(gas) } : {}) }])) as Hex;
  const r = await c.waitForTransactionReceipt({ hash });
  if (r.status !== "success") {
    const why = await c.call({ account: from, to: to ?? undefined, data, value, blockNumber: r.blockNumber - 1n }).then(() => "no revert on the block before", (e: Error) => e.message.split("\n").slice(0, 3).join(" "));
    throw new Error(`transaction ${hash} from ${from} reverted (gas used ${r.gasUsed}): ${why}`);
  }
  return hash;
}
const wallet = (label: string): Address => getAddress(keccak256(toHex(`fillmark linked test ${label}`)).slice(0, 42));

async function fork() {
  const port = 8619;
  const forkBlock = (await client.getBlockNumber()) - 5n;
  const anvil = spawn("anvil", ["--fork-url", rpc, "--fork-block-number", forkBlock.toString(), "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  try {
    const c = make(`http://127.0.0.1:${port}`);
    for (let i = 0; ; i++) {
      try {
        await c.getBlockNumber();
        break;
      } catch {
        if (i > 60) throw new Error("anvil did not start");
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    execFileSync("forge", ["build", "--root", new URL("./fixtures", import.meta.url).pathname, "--out", "/tmp/fillmark-swapper-out", "--cache-path", "/tmp/fillmark-swapper-cache"], { stdio: "ignore" });
    const art = JSON.parse(readFileSync("/tmp/fillmark-swapper-out/Swapper.sol/Swapper.json", "utf8")) as { bytecode: { object: Hex } };
    const [W1, W2, HOLDER_HELPER] = [wallet("W1"), wallet("W2"), wallet("deployer")];
    for (const a of [AGENT_WALLET, W1, W2, HOLDER_HELPER]) await rpcCall(c, "anvil_impersonateAccount", [a]);
    await rpcCall(c, "anvil_setBalance", [HOLDER_HELPER, toHex(10n ** 18n)]);
    const agentEth = await c.getBalance({ address: AGENT_WALLET });
    await rpcCall(c, "anvil_setBalance", [AGENT_WALLET, toHex(agentEth + 10n ** 16n)]);
    // W2's swapper, deployed by a wallet with no link to the agent.
    const deploy = await send(c, HOLDER_HELPER, null, concat([art.bytecode.object, encodeAbiParameters([{ type: "address" }], [W2])]));
    const swapper = (await c.getTransactionReceipt({ hash: deploy })).contractAddress!;
    // Links: the agent wallet sends ETH to W1, W1 sends ETH to W2 (two hops).
    const fund1 = await send(c, AGENT_WALLET, W1, "0x", 3n * 10n ** 15n);
    const fund2 = await send(c, W1, W2, "0x", 10n ** 15n);
    // Gas money for W2's swaps; a balance set on the fork is no transfer, so it adds no link.
    await rpcCall(c, "anvil_setBalance", [W2, toHex(10n ** 18n)]);
    // W2's USDG comes from an unlinked holder: the largest USDG holder among recent recipients.
    const head = await c.getBlockNumber({ cacheTime: 0 });
    const recent = await getLogs(c, { address: USDG, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"] }, head - 2_000n, head, 2_001n);
    let holder: Address | undefined;
    let best = 0n;
    for (const to of [...new Set(recent.map((l) => getAddress(`0x${l.topics[2]!.slice(26)}`)))].slice(0, 200)) {
      if (to === TEAM || ((await c.getCode({ address: to })) ?? "0x") !== "0x") continue;
      const b = await c.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [to] });
      if (b > best) [best, holder] = [b, to];
    }
    if (!holder || best < 100_000_000n) throw new Error("no USDG holder with 100 USDG found");
    const funds = best < 3_000_000_000n ? best : 3_000_000_000n;
    await rpcCall(c, "anvil_impersonateAccount", [holder]);
    await rpcCall(c, "anvil_setBalance", [holder, toHex(10n ** 17n)]);
    await send(c, holder, USDG, encodeFunctionData({ abi: erc20, functionName: "transfer", args: [W2, funds] }));
    for (const t of [USDG, CBBTC]) await send(c, W2, t, encodeFunctionData({ abi: erc20, functionName: "approve", args: [swapper, maxUint256] }));

    const cfg = (await c.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "configs", args: [TEAM] })) as unknown as readonly unknown[];
    const pc = (await c.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "poolOf", args: [CBBTC] })) as { pool: Address };
    const usdg0 = USDG.toLowerCase() < CBBTC.toLowerCase();
    const swapperAbi = parseAbi([
      "function swap(address pool, bool zeroForOne, int256 amount) returns (int256, int256)",
      "function mint(address pool, int24 tickLower, int24 tickUpper, uint128 liquidity)",
      "function burn(address pool, int24 tickLower, int24 tickUpper, uint128 liquidity)",
    ]);
    const poolAbi = parseAbi(["function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)", "function tickSpacing() view returns (int24)"]);
    const now = (await c.getBlock()).timestamp;
    const intent = { agentId: AGENT, account: TEAM, installId: cfg[5] as bigint, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, minOut: 0n, sqrtPriceLimitX96: 0n, nonce: BigInt(keccak256(toHex("fillmark linked test nonce"))) >> 1n, deadline: now + 3600n };
    const executeData = encodeFunctionData({ abi: routerV3Abi, functionName: "execute", args: [intent] as never });
    const filledEvent = routerV3Abi.find((x) => x.type === "event" && (x as { name?: string }).name === "Filled")!;
    const filledOut = async (hash: Hex) => {
      const r = await c.getTransactionReceipt({ hash });
      for (const l of r.logs) {
        try {
          const e = decodeEventLog({ abi: [filledEvent] as never, data: l.data, topics: l.topics as never }) as unknown as { args: { fill: { stockAmount: bigint } } };
          return e.args.fill.stockAmount;
        } catch {}
      }
      throw new Error("no Filled event");
    };
    const callError = async () => {
      try {
        await c.call({ account: AGENT_WALLET, to: ROUTER_V3, data: executeData });
        return null;
      } catch (e) {
        const data = (e as { cause?: { data?: Hex }; data?: Hex }).cause?.data ?? (e as { data?: Hex }).data;
        try {
          return data ? decodeErrorResult({ abi: routerV3Abi, data }).errorName : (e as Error).message.slice(0, 120);
        } catch {
          return String(data).slice(0, 20);
        }
      }
    };
    let pre = await callError();
    if (pre === "OverDailyLimit") {
      // The team account bought today already: move a day ahead (the feed's age limit is 25 hours).
      await rpcCall(c, "evm_increaseTime", [86_400]);
      await rpcCall(c, "evm_mine", []);
      pre = await callError();
    }
    if (pre) throw new Error(`the fill would not go through on the fork: ${pre}`);

    // The fill alone, on the state before W2's trades: what the client gets without them.
    const s0 = (await rpcCall(c, "evm_snapshot", [])) as Hex;
    const alone = await filledOut(await send(c, AGENT_WALLET, ROUTER_V3, executeData, 0n, FILL_GAS));
    await rpcCall(c, "evm_revert", [s0]);

    let front: Hex | undefined;
    let mint: Hex | undefined;
    let fill: Hex | undefined;
    let range: { lower: number; upper: number; liquidity: bigint } | undefined;
    // W2 buys ahead, then adds liquidity in a narrow range of new ticks around the price: the
    // largest such trade that still lets the fill through the router's price bounds.
    for (const usd of [2000n, 1000n, 500n, 250n, 100n, 30n].filter((x) => x * 1_000_000n <= funds / 2n)) {
      const s = (await rpcCall(c, "evm_snapshot", [])) as Hex;
      front = await send(c, W2, swapper, encodeFunctionData({ abi: swapperAbi, functionName: "swap", args: [pc.pool, usdg0, usd * 1_000_000n] }), 0n, SWAP_GAS);
      const [slot0, spacing] = await Promise.all([c.readContract({ address: pc.pool, abi: poolAbi, functionName: "slot0" }), c.readContract({ address: pc.pool, abi: poolAbi, functionName: "tickSpacing" })]);
      const sp = Number(spacing);
      const base = Math.floor(Number(slot0[1]) / sp) * sp;
      const [lower, upper] = [base - 3 * sp, base + 4 * sp];
      const [bal0, bal1] = await Promise.all(
        (usdg0 ? [USDG, CBBTC] : [CBBTC, USDG]).map((t) => c.readContract({ address: t, abi: erc20, functionName: "balanceOf", args: [W2] })),
      );
      const sqrtP = slot0[0];
      let liquidity = 1n << 100n;
      const need = (l: bigint) => [getAmount0Delta(sqrtP, getSqrtRatioAtTick(upper), l, true), getAmount1Delta(getSqrtRatioAtTick(lower), sqrtP, l, true)];
      while (liquidity > 0n && (need(liquidity)[0] > bal0 / 2n || need(liquidity)[1] > bal1 / 2n)) liquidity /= 2n;
      range = { lower, upper, liquidity };
      mint = await send(c, W2, swapper, encodeFunctionData({ abi: swapperAbi, functionName: "mint", args: [pc.pool, lower, upper, liquidity] }), 0n, SWAP_GAS);
      const err = await callError();
      if (!err) {
        fill = await send(c, AGENT_WALLET, ROUTER_V3, executeData, 0n, FILL_GAS);
        break;
      }
      console.log(`a ${usd} USDG trade ahead stops the fill (${err}); trying a smaller one`);
      range = undefined;
      await rpcCall(c, "evm_revert", [s]);
    }
    if (!fill || !front || !mint || !range) throw new Error("no trade ahead left the fill possible");
    const got = await filledOut(fill);
    const btc = await c.readContract({ address: CBBTC, abi: erc20, functionName: "balanceOf", args: [W2] });
    const burn = await send(c, W2, swapper, encodeFunctionData({ abi: swapperAbi, functionName: "burn", args: [pc.pool, range.lower, range.upper, range.liquidity] }), 0n, SWAP_GAS);
    const back = await send(c, W2, swapper, encodeFunctionData({ abi: swapperAbi, functionName: "swap", args: [pc.pool, !usdg0, btc / 2n] }), 0n, SWAP_GAS);
    console.log(`fork at ${forkBlock}: W1 ${W1} funded in ${fund1}, W2 ${W2} in ${fund2}`);
    console.log(`W2 buys in ${front}, adds liquidity ${range.liquidity} at ticks ${range.lower} to ${range.upper} in ${mint}; fill ${fill}; W2 removes it in ${burn} and sells in ${back}`);
    console.log(`the client got ${got} cbBTC units, ${alone} without W2's trade ahead`);

    const toBlock = await c.getBlockNumber({ cacheTime: 0 });
    const report = await linkedTrades(c, AGENT, { toBlock, map: { fromBlock: forkBlock + 1n } });
    const linked = new Map(report.map.linked.map((l) => [l.address.toLowerCase(), l]));
    const seeds = await seedsOf(c, AGENT, toBlock);
    for (const s of seeds) if (!linked.has(s.address.toLowerCase())) fail(`seed ${s.address} missing`);
    const l1 = linked.get(W1.toLowerCase());
    const l2 = linked.get(W2.toLowerCase());
    if (!l1 || l1.hop !== 1 || l1.via?.tx !== fund1) fail(`W1 not linked at hop 1 through ${fund1}: ${json(l1)}`);
    if (!l2 || l2.hop !== 2 || l2.via?.tx !== fund2) fail(`W2 not linked at hop 2 through ${fund2}: ${json(l2)}`);
    const mine = report.fills.find((f) => f.tx === fill);
    if (!mine) fail("the fork fill is not in the report");
    else {
      const trades = mine.trades.map((t) => `${t.tx}:${t.before ? "before" : "after"}:${t.wallet}`);
      const want = [`${front}:before:${W2}`, `${mint}:before:${W2}`, `${burn}:after:${W2}`, `${back}:after:${W2}`];
      if (json(trades) !== json(want)) fail(`trades ${json(trades)}, want ${json(want)}`);
      const e = mine.estimate;
      if (!e || !e.ok) fail(`no estimate: ${json(e)}`);
      else {
        if (BigInt(e.received) !== got) fail(`estimate received ${e.received}, the fill gave ${got}`);
        if (BigInt(e.withoutLinked) !== alone) fail(`estimate without ${e.withoutLinked}, the fill alone gave ${alone}`);
        if (BigInt(e.costUsdg) <= 0n) fail(`cost ${e.costUsdg} not above 0`);
        console.log(`estimate: received ${e.received}, without the linked trade ${e.withoutLinked}, cost ${e.costUsdg} USDG units (6 decimals)`);
      }
    }
    const others = report.fills.filter((f) => f.tx !== fill && f.trades.length > 0);
    if (others.length) fail(`flags on other fills: ${json(others.map((f) => f.tx))}`);
    console.log(`${report.fills.length} fills checked, map ${report.map.linked.length} linked, ${report.map.hubs.length} hubs, ${report.map.contracts.length} contracts, ${report.map.unfollowed.length} not followed`);
  } finally {
    anvil.kill();
  }
}

async function history() {
  const toBlock = (await client.getBlockNumber()) - 20n;
  const { decoded } = await loadLogs(client, { toBlock });
  const t = Date.now();
  const report = await linkedTrades(client, AGENT, { toBlock, logs: decoded });
  console.log(`map of agent ${AGENT} to block ${toBlock} in ${Math.round((Date.now() - t) / 1000)}s:`);
  for (const l of report.map.linked) console.log(`  hop ${l.hop} ${l.kind} ${l.address} ${l.role}${l.txs !== undefined ? `, ${l.txs} transactions` : ""}${l.via ? ` via ${l.via.tx}` : ""}`);
  for (const h of report.map.hubs) console.log(`  hub ${h.address} (${h.txs} transactions), hop ${h.hop}${h.via ? ` via ${h.via.tx}` : ""}`);
  for (const x of report.map.contracts) console.log(`  contract ${x.address} via ${x.via.tx}`);
  for (const u of report.map.unfollowed) console.log(`  not followed ${u.address}: ${u.reason}`);
  // Every wallet's transactions match its nonce.
  for (const l of report.map.linked) {
    if (l.kind !== "wallet" || l.txs === undefined || l.hop === 2) continue;
    const n = await client.getTransactionCount({ address: l.address, blockNumber: toBlock });
    if (n !== l.txs) fail(`${l.address}: ${l.txs} transactions read, nonce ${n}`);
  }
  // An independent index of transfers, where the RPC has one: every transfer out of a seed must be in the map.
  const known = new Set([...report.map.linked.map((l) => l.address), ...report.map.hubs.map((h) => h.address), ...report.map.contracts.map((x) => x.address)].map((a) => a.toLowerCase()));
  const clients = new Set(decoded.filter((l) => (l.args.agentId as bigint | undefined) === AGENT).map((l) => String(l.args.account).toLowerCase()));
  for (const s of report.map.linked.filter((l) => l.hop === 0)) {
    for (const category of [["external", "erc20"], ["internal"]]) {
      let res: { transfers: { to: string | null; value: number | null; hash: string; category: string }[] };
      try {
        res = (await rpcCall(client, "alchemy_getAssetTransfers", [{ fromAddress: s.address, toBlock: toHex(toBlock), category, maxCount: "0x3e8", excludeZeroValue: true }])) as never;
      } catch (e) {
        console.log(`  Alchemy transfers (${category.join(", ")}) for ${s.address}: not available (${(e as Error).message.split("\n")[0].slice(0, 80)})`);
        continue;
      }
      const missing = res.transfers.filter((x) => x.to && !known.has(x.to.toLowerCase()) && !clients.has(x.to.toLowerCase()) && x.to.toLowerCase() !== s.address.toLowerCase());
      console.log(`  Alchemy transfers (${category.join(", ")}) from ${s.address}: ${res.transfers.length}, ${missing.length} not in the map`);
      for (const m of missing) fail(`transfer ${m.hash} (${m.category}) to ${m.to} is not in the map`);
    }
  }
  // Every fill's pool, run again from the first pool transaction in its window, gives the fill back.
  let pools = 0;
  for (const f of report.fills) {
    const logs = (await getLogs(client, { address: f.pool, topics: [] }, BigInt(f.window.fromBlock), BigInt(f.block), 1_000_000n)).sort((x, y) => Number(x.blockNumber - y.blockNumber) || x.logIndex - y.logIndex);
    const fillSwap = logs.filter((l) => l.transactionHash === f.tx && decodePoolEvent(l)?.kind === "Swap").pop();
    if (!fillSwap) {
      fail(`${f.tx}: no swap`);
      continue;
    }
    const filled = decoded.find((d) => d.transactionHash === f.tx && d.name === "Filled")!.args as { fill: { buy: boolean; stockDecimals: number }; prices: { nav: bigint } };
    const e = await estimate(client, { poolLogs: logs, groupOf: (l) => l.transactionHash, linked: new Set(), first: logs[0], fillSwap, buy: filled.fill.buy, stockDecimals: filled.fill.stockDecimals, nav: filled.prices.nav, stock: f.stock, pool: f.pool });
    if (!e.ok) fail(`${f.tx}: ${e.reason}`);
    else if (e.received !== e.withoutLinked) fail(`${f.tx}: run again ${e.withoutLinked}, fill ${e.received}`);
    else pools += logs.length;
    if (f.trades.length) fail(`${f.tx}: ${f.trades.length} linked trades: ${json(f.trades)}`);
  }
  console.log(`${report.fills.length} fills, ${report.fills.reduce((n, f) => n + f.poolTxs, 0)} other pool transactions in their windows checked; ${pools} pool logs run again`);
}

const mode = process.argv[2] ?? "tape";
await ({ tape, fork, history } as Record<string, () => Promise<void>>)[mode]();
if (failures) {
  console.log(`${failures} failures`);
  process.exit(1);
}
console.log("LINKED OK");

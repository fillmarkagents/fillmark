// Checks the router v3 replay against the router itself, both run on the same chain state.
//   live:       fixed intents at a recent block
//   fuzz:       random intents and client settings at a recent block (FUZZ=<count> SEED=<n>)
//   selfcheck:  rebuilds the state before recent transactions and runs them again
//   history:    every v3 fill, replayed on the state right before it (needs an archive RPC)
// RPC=<url> npx tsx test/replay.ts <mode>
import { createPublicClient, decodeErrorResult, decodeEventLog, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, http, keccak256, type Address, type Hex } from "viem";
import { ROUTER_V3, DEPLOY_BLOCK_V3 } from "../src/config";
import { routerV3Abi } from "../src/routerV3Abi";
import { fillDifferences, replayExecute, type FilledArgs, type Intent, type Replay } from "../src/replay/router";
import { viewAt, viewBeforeTx, type StateOverrides, type View } from "../src/replay/view";
import { getLogs } from "../src/load";
import assets from "../src/assets.json";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { batch: { batchSize: 10 }, retryCount: 10, retryDelay: 400 }) });
const AGENT = 26144n;
const AGENT_WALLET: Address = "0xDCe0AAc0A8E6629A0ae3c739ced29B8B31c960B8";
const TEAM: Address = "0xB5667f1c68bADFc54CE5eaCc60EACb89473Ec37C";
const USDG: Address = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const CBBTC: Address = "0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4";
const TSLA: Address = "0x322F0929c4625eD5bAd873c95208D54E1c003b2d";
const TOKENS = [...assets.stocks, ...assets.crypto].map((a) => a.token as Address);
let failures = 0;

const filledEvent = routerV3Abi.find((x) => x.type === "event" && (x as { name?: string }).name === "Filled")!;
type Filled = FilledArgs;

type Outcome = { error?: string; amountOut?: bigint; filled?: Filled };

// The router itself, run as a call on the same view.
async function routerSide(view: View, intent: Intent, from: Address, gas = 30_000_000n): Promise<Outcome> {
  const r = await view.call({ from, to: ROUTER_V3, data: encodeFunctionData({ abi: routerV3Abi, functionName: "execute", args: [intent] }), gas });
  if (!r.ok) return { error: errorName(r.data) };
  const log = r.logs.map((l) => { try { return decodeEventLog({ abi: [filledEvent] as never, data: l.data, topics: l.topics as never }) as unknown as { eventName: string; args: Filled }; } catch { return undefined; } }).find((e) => e?.eventName === "Filled");
  return { amountOut: BigInt(r.data), filled: log?.args };
}

function errorName(data: Hex): string {
  // A revert the router's ABI cannot name: the account's or a token's own error, or none.
  if (!data || data === "0x") return "Unnamed(0x)";
  try {
    const e = decodeErrorResult({ abi: routerV3Abi, data }) as unknown as { errorName: string; args: readonly unknown[] };
    if (e.errorName === "Error") return `Error:${(e.args as string[])[0]}`;
    if (e.errorName === "Panic") return `Panic:${(e.args as bigint[])[0]}`;
    return e.errorName;
  } catch {
    return `Unnamed(${data.slice(0, 10)})`;
  }
}

const sameFill = (r: Replay, f: Filled) => {
  const d = fillDifferences(r, f);
  return d.length ? d.join(", ") : undefined;
};

function compare(r: Replay, chain: Outcome): string | undefined {
  if (r.ok !== !chain.error) return `replay ${r.ok ? "fills" : r.error} | router ${chain.error ?? "fills"}`;
  if (!r.ok) return r.error === chain.error || (r.error === "TransferFailed" && chain.error!.startsWith("Unnamed(")) ? undefined : `replay ${r.error} | router ${chain.error}`;
  if (r.amountOut !== chain.amountOut) return `amountOut ${r.amountOut} vs ${chain.amountOut}`;
  if (!chain.filled) return "router emitted no Filled event";
  return sameFill(r, chain.filled);
}

async function check(name: string, view: View, intent: Intent, from: Address, tally?: Map<string, number>) {
  const [r, chain] = await Promise.all([replayExecute(view, intent, from), routerSide(view, intent, from)]);
  const d = compare(r, chain);
  const label = r.ok ? "fills" : r.error!.replace(/\(.*/, "");
  tally?.set(label, (tally.get(label) ?? 0) + 1);
  if (d) failures++;
  if (d || !tally) console.log(`${d ? "DIFF" : "SAME"}  ${name}: ${d ?? (r.ok ? `fills ${r.amountOut}, cost ${r.prices?.cost}` : r.error)}`);
}

async function setup() {
  const block = (await client.getBlockNumber()) - 20n;
  const view = await viewAt(client, block);
  const cfg = (await client.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "configs", args: [TEAM], blockNumber: block })) as readonly unknown[];
  const [lot] = (await client.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "positionOf", args: [TEAM, AGENT, CBBTC], blockNumber: block })) as unknown as readonly [{ qty: bigint }];
  const base = { agentId: AGENT, account: TEAM, installId: cfg[5] as bigint, minOut: 0n, sqrtPriceLimitX96: 0n, deadline: view.timestamp + 600n };
  return { block, view, cfg, lot: lot.qty, base };
}
let nonceSeq = 0n;
const freshNonce = () => (1n << 200n) + BigInt(Date.now()) * 1_000_000n + nonceSeq++;

async function live() {
  const { block, view, lot, base } = await setup();
  const n = freshNonce;
  const cases: [string, Intent, Address][] = [
    ["buy cbBTC 11 USDG", { ...base, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, nonce: n() }, AGENT_WALLET],
    ["buy cbBTC 20 USDG", { ...base, tokenIn: USDG, tokenOut: CBBTC, amountIn: 20_000_000n, nonce: n() }, AGENT_WALLET],
    ["buy cbBTC 5 USDG", { ...base, tokenIn: USDG, tokenOut: CBBTC, amountIn: 5_000_000n, nonce: n() }, AGENT_WALLET],
    ["buy TSLA 11 USDG", { ...base, tokenIn: USDG, tokenOut: TSLA, amountIn: 11_000_000n, nonce: n() }, AGENT_WALLET],
    ["buy cbBTC, minOut too high", { ...base, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, minOut: 10n ** 30n, nonce: n() }, AGENT_WALLET],
    ["buy cbBTC from another sender", { ...base, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, nonce: n() }, TEAM],
    ["sell cbBTC, more than the lot", { ...base, tokenIn: CBBTC, tokenOut: USDG, amountIn: lot + 1n, nonce: n() }, AGENT_WALLET],
    ["sell cbBTC, the whole lot", { ...base, tokenIn: CBBTC, tokenOut: USDG, amountIn: lot, nonce: n() }, AGENT_WALLET],
    ["sell cbBTC, half the lot", { ...base, tokenIn: CBBTC, tokenOut: USDG, amountIn: lot / 2n, nonce: n() }, AGENT_WALLET],
    ["sell cbBTC, about 10.5 USDG", { ...base, tokenIn: CBBTC, tokenOut: USDG, amountIn: 17_700n, nonce: n() }, AGENT_WALLET],
    ["sell cbBTC, about 7 USDG (not the whole lot)", { ...base, tokenIn: CBBTC, tokenOut: USDG, amountIn: 11_800n, nonce: n() }, AGENT_WALLET],
    ["wrong install id", { ...base, installId: base.installId + 1n, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, nonce: n() }, AGENT_WALLET],
    ["expired deadline", { ...base, deadline: view.timestamp - 1n, tokenIn: USDG, tokenOut: CBBTC, amountIn: 11_000_000n, nonce: n() }, AGENT_WALLET],
  ];
  console.log(`block ${block}, cbBTC lot ${lot}`);
  for (const [name, intent, from] of cases) await check(name, view, intent, from);
}

// The client's Config sits at keccak256(account, 1): agentId; wallet|maxSlipBps|perfFeeBps|expiry;
// installId|installed|regularOnly|maxPerTrade; dailyLimit. Checked against configs() before use.
const configSlot = (account: Address) => BigInt(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account, 1n])));
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;
type Cfg = { maxSlipBps: bigint; regularOnly: boolean; maxPerTrade: bigint; dailyLimit: bigint };

async function configWords(block: bigint) {
  const s = configSlot(TEAM);
  const raw = await Promise.all([1n, 2n, 3n].map((i) => client.getStorageAt({ address: ROUTER_V3, slot: word(s + i), blockNumber: block }).then((v) => BigInt(v ?? "0x0"))));
  return { s, w1: raw[0], w2: raw[1], w3: raw[2] };
}

// _allowed[account][installId][token] at slot 2: every asset allowed, so more cases reach the swap.
const mapSlot = (key: Hex, slot: bigint) => BigInt(keccak256(`${key}${word(slot).slice(2)}` as Hex));
const allowedSlot = (account: Address, installId: bigint, token: Address) =>
  mapSlot(pad(token), mapSlot(word(installId), mapSlot(pad(account), 2n)));
const pad = (a: Address): Hex => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

function overrideConfig(w: Awaited<ReturnType<typeof configWords>>, c: Cfg, installId: bigint): StateOverrides {
  const m16 = (1n << 16n) - 1n, m128 = (1n << 128n) - 1n;
  const w1 = (w.w1 & ~(m16 << 160n)) | (c.maxSlipBps << 160n);
  const w2 = (w.w2 & ~(0xffn << 72n) & ~(m128 << 80n)) | ((c.regularOnly ? 1n : 0n) << 72n) | (c.maxPerTrade << 80n);
  const w3 = c.dailyLimit & m128;
  const allowed = Object.fromEntries(TOKENS.map((t) => [word(allowedSlot(TEAM, installId, t)), word(1n)]));
  return { [ROUTER_V3]: { stateDiff: { ...allowed, [word(w.s + 1n)]: word(w1), [word(w.s + 2n)]: word(w2), [word(w.s + 3n)]: word(w3) } } } as StateOverrides;
}

// A seeded generator, so a failing case can be run again.
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  const next = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), (x >>> 0) / 4294967296);
  return { next, pick: <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)], int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}

async function fuzz() {
  const count = Number(process.env.FUZZ ?? 200);
  const seed = Number(process.env.SEED ?? Date.now() % 1_000_000);
  const g = rng(seed);
  const { block, view, cfg, lot, base } = await setup();
  const w = await configWords(block);
  // The slot layout must give back what configs() returns, or the overrides would be wrong.
  const decoded = { wallet: `0x${(w.w1 & ((1n << 160n) - 1n)).toString(16).padStart(40, "0")}`, maxSlipBps: (w.w1 >> 160n) & 0xffffn, installId: w.w2 & ((1n << 64n) - 1n), regularOnly: ((w.w2 >> 72n) & 0xffn) === 1n, maxPerTrade: (w.w2 >> 80n) & ((1n << 128n) - 1n), dailyLimit: w.w3 };
  const fromView = { wallet: (cfg[1] as string).toLowerCase(), maxSlipBps: BigInt(cfg[2] as number), installId: cfg[5] as bigint, regularOnly: cfg[7] as boolean, maxPerTrade: cfg[8] as bigint, dailyLimit: cfg[9] as bigint };
  if (JSON.stringify(decoded, (_, v) => (typeof v === "bigint" ? v.toString() : v)) !== JSON.stringify(fromView, (_, v) => (typeof v === "bigint" ? v.toString() : v))) throw new Error("config slot layout does not match configs()");
  const usdgBal = (await client.readContract({ address: USDG, abi: [{ type: "function", name: "balanceOf", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }], stateMutability: "view" }], functionName: "balanceOf", args: [TEAM], blockNumber: block })) as bigint;
  const slot0Abi = [{ type: "function", name: "slot0", inputs: [], outputs: [{ type: "uint160" }, { type: "int24" }, { type: "uint16" }, { type: "uint16" }, { type: "uint16" }, { type: "uint8" }, { type: "bool" }], stateMutability: "view" }] as const;
  const cbPool = ((await client.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "poolOf", args: [CBBTC], blockNumber: block })) as { pool: Address }).pool;
  const [cbPrice] = await client.readContract({ address: cbPool, abi: slot0Abi, functionName: "slot0", blockNumber: block });
  console.log(`block ${block}, seed ${seed}, ${count} cases, USDG ${usdgBal}, cbBTC lot ${lot}`);

  const tally = new Map<string, number>();
  const views = new Map<string, View>();
  for (let i = 0; i < count; i++) {
    // A third of the cases are trades the router should fill, so fills are compared field by field.
    const plain = g.next() < 0.35;
    const c: Cfg = plain ? { maxSlipBps: BigInt(g.pick([100, 150, 300])), regularOnly: false, maxPerTrade: 1_000_000_000n, dailyLimit: 1_000_000_000n } : {
      maxSlipBps: BigInt(g.pick([Number(fromView.maxSlipBps), 1, 5, 10, 20, 30, 40, 60, 100, 300])),
      regularOnly: g.next() < 0.15 ? !fromView.regularOnly : fromView.regularOnly,
      maxPerTrade: g.pick([fromView.maxPerTrade, 15_000_000n, 60_000_000n, 1_000_000_000n]),
      dailyLimit: g.pick([fromView.dailyLimit, 12_000_000n, 1_000_000_000n]),
    };
    // Mostly now; sometimes hours or days later, when sessions change and prices go stale.
    const later = !plain && g.next() < 0.2 ? BigInt(g.pick([3600, 6 * 3600, 26 * 3600, 3 * 86400, 9 * 86400])) : 0n;
    const timestamp = view.timestamp + later;
    const key = `${c.maxSlipBps}|${c.regularOnly}|${c.maxPerTrade}|${c.dailyLimit}|${timestamp}`;
    if (!views.has(key)) {
      const v = await viewAt(client, block, { timestamp, stateOverrides: overrideConfig(w, c, base.installId) });
      if (!views.size) {
        for (const t of TOKENS) {
          const r = await v.call({ to: ROUTER_V3, data: encodeFunctionData({ abi: routerV3Abi, functionName: "isAllowed", args: [TEAM, t] }) });
          if (!r.ok || BigInt(r.data) !== 1n) throw new Error(`allowed override did not take for ${t}`);
        }
      }
      // The override must change exactly the four settings, read back through the router.
      const got = decodeFunctionResult({ abi: routerV3Abi, functionName: "configs", data: (await v.call({ to: ROUTER_V3, data: encodeFunctionData({ abi: routerV3Abi, functionName: "configs", args: [TEAM] }) })).data }) as readonly unknown[];
      const want = [...cfg];
      [want[2], want[7], want[8], want[9]] = [Number(c.maxSlipBps), c.regularOnly, c.maxPerTrade, c.dailyLimit];
      if (got.map(String).join() !== want.map(String).join()) throw new Error(`override gave ${got.map(String)} not ${want.map(String)}`);
      views.set(key, v);
    }
    const v = views.get(key)!;

    const stock = plain ? (g.next() < 0.7 ? CBBTC : (assets.crypto[1].token as Address)) : g.next() < 0.6 ? CBBTC : g.pick(TOKENS);
    const buy = plain && stock !== CBBTC ? true : g.next() < 0.55;
    const usdg = plain ? BigInt(g.int(10_500_000, 45_000_000)) : BigInt(Math.round(10 ** (g.next() * 2.3) * 1e6)); // about 1 to 200 USDG
    const sellQty = plain ? BigInt(g.int(17_700, Number(lot))) : g.pick([lot, lot / 2n, lot / 3n + 1n, BigInt(g.int(1, 30_000)), lot + BigInt(g.int(1, 1000))]);
    const intent: Intent = { ...base, deadline: timestamp + 600n, tokenIn: buy ? USDG : stock, tokenOut: buy ? stock : USDG, amountIn: buy ? (g.next() < 0.1 ? usdgBal + 1n : usdg) : sellQty, nonce: freshNonce() };
    const r = plain ? 1 : g.next();
    if (r < 0.1) intent.minOut = g.pick([1n, 10n ** 30n, BigInt(g.int(1, 20_000))]);
    else if (r < 0.2 && stock === CBBTC) intent.sqrtPriceLimitX96 = (cbPrice * BigInt(g.int(99_990, 100_010))) / 100_000n;
    else if (r < 0.23) intent.tokenOut = intent.tokenIn; // BadPair
    else if (r < 0.26) intent.agentId = AGENT + 1n;
    else if (r < 0.28) intent.deadline = timestamp - 1n;
    else if (r < 0.3) intent.amountIn = 0n; // the pool refuses: AS
    else if (r < 0.32) intent.account = `0x${g.int(1, 2 ** 30).toString(16).padStart(40, "0")}` as Address; // NotInstalled
    const from = !plain && g.next() < 0.04 ? TEAM : AGENT_WALLET;
    await check(`case ${i} (${JSON.stringify({ ...c, later, stock, buy, amountIn: intent.amountIn, minOut: intent.minOut, limit: intent.sqrtPriceLimitX96 }, (_, x) => (typeof x === "bigint" ? x.toString() : x))})`, v, intent, from, tally);
  }
  console.log([...tally.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", "));
}

// Rebuilds the state before transactions late in recent blocks and runs them again.
async function selfcheck() {
  const head = await client.getBlockNumber();
  let checked = 0;
  for (let b = head - 30n; b > head - 2000n && checked < 8; b -= 7n) {
    const block = await client.getBlock({ blockNumber: b, includeTransactions: true });
    const txs = block.transactions as unknown as { hash: Hex; typeHex: Hex }[];
    const plain = txs.filter((t) => t.typeHex !== "0x6a");
    if (plain.length < 2) continue;
    const t = plain[plain.length - 1];
    const rb = await viewBeforeTx(client, t.hash);
    checked++;
    if (!rb.exact) failures++;
    console.log(`${rb.exact ? "SAME" : "DIFF"}  ${t.hash} block ${b}, after ${rb.earlier} earlier transactions${rb.reason ? `: ${rb.reason}` : ""}`);
  }
  if (checked === 0) throw new Error("no block with two user transactions found");
}

async function history() {
  const head = await client.getBlockNumber();
  const logs = await getLogs(client, { address: ROUTER_V3, topics: [] }, DEPLOY_BLOCK_V3, head, 2_000_000n);
  const fills = logs.filter((l) => { try { return decodeEventLog({ abi: [filledEvent] as never, data: l.data, topics: l.topics as never }).eventName === "Filled"; } catch { return false; } });
  console.log(`${fills.length} v3 fills`);
  for (const l of fills) {
    const ev = decodeEventLog({ abi: [filledEvent] as never, data: l.data, topics: l.topics as never }) as unknown as { args: Filled };
    const tx = await client.getTransaction({ hash: l.transactionHash });
    const { args } = decodeFunctionData({ abi: routerV3Abi, data: tx.input }) as unknown as { args: [Intent] };
    const rb = await viewBeforeTx(client, l.transactionHash);
    const r = await replayExecute(rb.view, args[0], tx.from);
    const d = !rb.exact ? `state not rebuilt: ${rb.reason}` : !r.ok ? `replay ${r.error}` : sameFill(r, ev.args);
    if (d) failures++;
    console.log(`${d ? "DIFF" : "SAME"}  ${l.transactionHash} block ${l.blockNumber}, after ${rb.earlier} earlier transactions: ${d ?? `${r.usdgAmount}/${r.stockAmount} cost ${r.prices?.cost}`}`);
  }
}

const mode = process.argv[2] ?? "live";
await ({ live, fuzz, selfcheck, history } as Record<string, () => Promise<void>>)[mode]();
if (failures) {
  console.log(`REPLAY FAILED (${mode}): ${failures} differences`);
  process.exit(1);
}
console.log(`REPLAY OK (${mode})`);

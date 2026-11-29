// Trades by wallets linked to an agent around its clients' fills: for each fill, every swap,
// mint or burn in the fill's pool within the window by a wallet in the agent's wallet map
// (links.ts), before or after the fill. When one comes before the fill, the pool is run again in
// memory from just before it, once as it happened (which must give the fill back exactly) and
// once without the linked transactions, and the difference in what the client received is the
// estimate of what those transactions cost the client. It is evidence to check, not a verdict.
import { getAddress, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { ECDSA_VALIDATOR, ROUTERS, ROUTER_V3, USDG } from "./config";
import { opSenders, orIfAnswered, seedsOf, walletMap, type Hub, type Linked, type MapOptions, type WalletMap } from "./links";
import { getLogs, loadLogs } from "./load";
import { navValueOf } from "./replay/router";
import { MemoryPool, applyLiquidityEvent, applySwapEvent, decodePoolEvent, poolReverted, type PoolEvent, type SwapMode } from "./replay/pool";
import { rerunTx } from "./replay/view";
import type { Decoded, RawLog } from "./record";

const validatorAbi = parseAbi(["function ecdsaValidatorStorage(address) view returns (address owner)"]);
const lower = (a: string) => a.toLowerCase();

export type LinkedTrade = {
  tx: Hex;
  block: string;
  time: number;
  seconds: number; // from the fill, negative before it
  before: boolean; // ahead of the fill in chain order
  wallet: Address; // the linked wallet that acted
  hop: number;
  busy: boolean; // a busy address the agent's wallets funded (a hub), not a linked wallet
  via: string; // how the wallet is linked, in words
  events: ("Swap" | "Mint" | "Burn")[];
};

export type Estimate =
  | { ok: true; received: string; withoutLinked: string; token: Address; costUsdg: string; skipped: number }
  | { ok: false; reason: string };

export type FillCheck = {
  tx: Hex;
  block: string;
  time: number;
  router: Address;
  account: Address;
  pool: Address;
  stock: Address;
  buy: boolean;
  window: { fromBlock: string; toBlock: string };
  poolTxs: number; // other transactions in the pool within the window
  trades: LinkedTrade[];
  estimate?: Estimate; // when a linked trade comes before the fill
};

export type LinkedReport = { agentId: string; toBlock: string; windowSec: number; map: WalletMap; fills: FillCheck[] };

export type LinkedOptions = { toBlock: bigint; windowSec?: number; map?: Omit<MapOptions, "toBlock" | "seeds" | "exclude">; logs?: Decoded[] };

type Block = { number: bigint; timestamp: bigint };

// Block lookups by time, with every block read once.
function clock(client: PublicClient, head: bigint) {
  const cache = new Map<bigint, Promise<bigint>>();
  const time = (b: bigint) => {
    if (!cache.has(b)) cache.set(b, client.getBlock({ blockNumber: b }).then((x: Block) => x.timestamp));
    return cache.get(b)!;
  };
  // The first block at or after `t` (dir 1), or the last at or before it (dir -1), searched from `near`.
  const edge = async (t: bigint, near: bigint, dir: 1 | -1): Promise<bigint> => {
    let step = 64n;
    let a = near;
    let b = near;
    if (dir === -1) {
      while (b < head && (await time(b)) <= t) {
        a = b;
        b = b + step < head ? b + step : head;
        step *= 2n;
        if (a === head) return head;
      }
      if ((await time(b)) <= t) return b;
      while (b - a > 1n) {
        const m = (a + b) / 2n;
        if ((await time(m)) <= t) a = m;
        else b = m;
      }
      return a;
    }
    while (a > 0n && (await time(a)) >= t) {
      b = a;
      a = a > step ? a - step : 0n;
      step *= 2n;
    }
    if ((await time(a)) >= t) return a;
    while (b - a > 1n) {
      const m = (a + b) / 2n;
      if ((await time(m)) >= t) b = m;
      else a = m;
    }
    return b;
  };
  return { time, edge };
}

const pos = (l: { blockNumber: bigint; logIndex: number }) => l.blockNumber * 1_000_000n + BigInt(l.logIndex);

function describe(l: Linked, all: Map<string, Linked>): string {
  const parts: string[] = [];
  let cur: Linked | undefined = l;
  while (cur && cur.via) {
    parts.push(`${cur.via.asset === "ETH" ? "ETH" : "tokens"} from ${cur.via.from} in ${cur.via.tx}`);
    cur = all.get(lower(cur.via.from));
  }
  if (cur) parts.push(cur.role);
  return parts.reverse().join(", then ");
}

/// Trades by wallets linked to agent `agentId` around each of its fills up to `toBlock`.
export async function linkedTrades(client: PublicClient, agentId: bigint, o: LinkedOptions): Promise<LinkedReport> {
  const windowSec = o.windowSec ?? 60;
  const logs = o.logs ?? (await loadLogs(client, { toBlock: o.toBlock })).decoded;
  const mine = logs.filter((l) => (l.args.agentId as bigint | undefined) === agentId && l.blockNumber <= o.toBlock);
  const fills = mine.filter((l) => l.name === "Filled").sort((x, y) => (pos(x) < pos(y) ? -1 : 1));
  const clients = [...new Set(mine.map((l) => getAddress(l.args.account as Address)))];
  // The agent's own fill transactions; within them only the fill itself (its transaction, or its
  // operation in a bundle) is the agent's work and left out.
  const ownFills = new Set(fills.map((f) => f.transactionHash));
  const routers = new Set(ROUTERS.map(lower));

  // Seeds: the agent wallet and identity owner now, and the wallets that sent its fills straight
  // to a router. Router v3 takes a fill only from the agent wallet pinned at install; routers v1
  // and v2 take a signed intent from anyone, so their sender may be a relayer and is checked as a hub.
  const seeds = await seedsOf(client, agentId, o.toBlock);
  const notStraight: Hex[] = [];
  for (const h of ownFills) {
    const t = await client.getTransaction({ hash: h });
    const to = t.to ? lower(t.to) : "";
    if (!routers.has(to)) {
      notStraight.push(h);
      continue;
    }
    const from = getAddress(t.from);
    if (seeds.some((x) => lower(x.address) === lower(from))) continue;
    seeds.push({ address: from, role: to === lower(ROUTER_V3) ? "agent wallet" : "fill sender" });
  }
  const map = await walletMap(client, agentId, { ...o.map, toBlock: o.toBlock, seeds, exclude: clients });
  for (const h of notStraight) map.unfollowed.push({ address: zeroAddress, reason: `fill ${h} was not sent straight to a router, so its sender is not taken as the agent's` });
  const linked = new Map(map.linked.map((l) => [lower(l.address), l]));
  // A busy address the agent's own wallets funded is not followed, but its trades are listed apart.
  const busy = new Map(map.hubs.filter((h) => h.hop === 1).map((h) => [lower(h.address), h]));

  const { time, edge } = clock(client, o.toBlock);
  const owners = new Map<string, Promise<Address | null>>();
  // A contract that acts for a linked wallet: a Kernel account it owns.
  const ownerOf = (a: Address) => {
    if (!owners.has(lower(a)))
      owners.set(
        lower(a),
        client
          .getCode({ address: a, blockNumber: o.toBlock })
          .then((code) =>
            code && code !== "0x" && !code.startsWith("0xef0100")
              ? orIfAnswered(client.readContract({ address: ECDSA_VALIDATOR, abi: validatorAbi, functionName: "ecdsaValidatorStorage", args: [a], blockNumber: o.toBlock }), zeroAddress)
              : zeroAddress,
          )
          .then((x) => (x === zeroAddress ? null : getAddress(x))),
      );
    return owners.get(lower(a))!;
  };
  // A transaction's sender and, for one holding ERC-4337 operations (sent to an EntryPoint or
  // through any wrapper), the account each log's operation belongs to.
  const txCache = new Map<Hex, Promise<{ from: Address; bundle: boolean; opOf: Map<number, Address | null> }>>();
  const txOf = (h: Hex) => {
    if (!txCache.has(h))
      txCache.set(
        h,
        Promise.all([client.getTransaction({ hash: h }), client.getTransactionReceipt({ hash: h })]).then(([t, r]) => {
          const opOf = new Map<number, Address | null>();
          const ops = opSenders(r.logs as never);
          r.logs.forEach((l, i) => opOf.set(l.logIndex, ops[i]));
          return { from: getAddress(t.from), bundle: ops.some((x) => x !== null), opOf };
        }),
      );
    return txCache.get(h)!;
  };
  const groupKey = async (h: Hex, logIndex: number) => {
    const tx = await txOf(h);
    return `${h}:${tx.bundle ? (tx.opOf.get(logIndex) ?? "") : ""}`;
  };
  const match = async (actors: Address[]): Promise<{ wallet: Address; l?: Linked; hub?: Hub } | null> => {
    for (const x of actors) {
      const l = linked.get(lower(x));
      if (l) return { wallet: x, l };
    }
    for (const x of actors) {
      const owner = await ownerOf(x);
      const l = owner ? linked.get(lower(owner)) : undefined;
      if (l) return { wallet: x, l };
    }
    for (const x of actors) {
      const hub = busy.get(lower(x));
      if (hub) return { wallet: x, hub };
    }
    return null;
  };

  const out: FillCheck[] = [];
  for (const f of fills) {
    const a = f.args as { account: Address; pool: Address; stock: Address; fill: { buy: boolean; stockDecimals: number }; prices: { nav: bigint } };
    const t0 = await time(f.blockNumber);
    const lo = await edge(t0 - BigInt(windowSec), f.blockNumber, 1);
    const hi = await edge(t0 + BigInt(windowSec), f.blockNumber, -1);
    const poolLogs = (await getLogs(client, { address: a.pool, topics: [] }, lo, hi, 1_000_000n)).sort((x, y) => (pos(x) < pos(y) ? -1 : 1));
    // Each pool log belongs to a group: its transaction, or its operation within a bundle. The
    // groups holding one of the agent's fills are its work.
    const groupOf = new Map<RawLog, string>();
    for (const l of poolLogs) groupOf.set(l, await groupKey(l.transactionHash, l.logIndex));
    const ownGroups = new Set<string>();
    for (const g of fills) if (g.blockNumber >= lo && g.blockNumber <= hi) ownGroups.add(await groupKey(g.transactionHash, g.logIndex));
    const fillSwap = poolLogs.filter((l) => l.transactionHash === f.transactionHash && decodePoolEvent(l)?.kind === "Swap" && ownGroups.has(groupOf.get(l)!)).pop();
    const check: FillCheck = {
      tx: f.transactionHash, block: f.blockNumber.toString(), time: Number(t0), router: f.router, account: getAddress(a.account), pool: getAddress(a.pool), stock: getAddress(a.stock), buy: a.fill.buy,
      window: { fromBlock: lo.toString(), toBlock: hi.toString() }, poolTxs: new Set(poolLogs.map((l) => groupOf.get(l)!).filter((k) => !ownGroups.has(k))).size, trades: [],
    };
    const groups = new Map<string, { logs: RawLog[]; events: PoolEvent[]; actors: Address[] }>();
    for (const l of poolLogs) {
      const e = decodePoolEvent(l);
      if (!e) continue;
      const key = groupOf.get(l)!;
      if (ownGroups.has(key)) continue;
      const tx = await txOf(l.transactionHash);
      const op = tx.bundle ? (tx.opOf.get(l.logIndex) ?? null) : null;
      const g = groups.get(key) ?? { logs: [], events: [], actors: tx.bundle ? (op ? [op] : []) : [tx.from] };
      g.logs.push(l);
      g.events.push(e);
      if (e.kind === "Swap") g.actors.push(getAddress(e.recipient));
      else g.actors.push(getAddress(e.owner));
      if (e.kind === "Mint") g.actors.push(getAddress(e.sender));
      groups.set(key, g);
    }
    const linkedGroups = new Set<string>();
    for (const [key, g] of groups) {
      const hit = await match(g.actors);
      if (!hit) continue;
      const first = g.logs[0];
      const tb = await time(first.blockNumber);
      const before = fillSwap ? pos(first) < pos(fillSwap) : first.blockNumber < f.blockNumber;
      if (hit.l) linkedGroups.add(key);
      check.trades.push({
        tx: first.transactionHash, block: first.blockNumber.toString(), time: Number(tb), seconds: Number(tb - t0), before, wallet: getAddress(hit.wallet),
        hop: hit.l ? hit.l.hop : hit.hub!.hop,
        busy: !hit.l,
        via: hit.l
          ? lower(hit.wallet) === lower(hit.l.address)
            ? describe(hit.l, linked)
            : `account owned by ${hit.l.address}: ${describe(hit.l, linked)}`
          : `busy address (${hit.hub!.txs} transactions) that received ${hit.hub!.via?.asset === "ETH" ? "ETH" : "tokens"} from ${hit.hub!.via?.from} in ${hit.hub!.via?.tx}`,
        events: [...new Set(g.events.map((e) => e.kind))],
      });
    }
    check.trades.sort((x, y) => Number(BigInt(x.block) - BigInt(y.block)));
    const first = poolLogs.find((l) => linkedGroups.has(groupOf.get(l) ?? "") && fillSwap && pos(l) < pos(fillSwap));
    if (first && fillSwap) {
      check.estimate = await estimate(client, { poolLogs, groupOf: (l) => groupOf.get(l)!, linked: linkedGroups, first, fillSwap, buy: a.fill.buy, stockDecimals: a.fill.stockDecimals, nav: a.prices.nav, stock: a.stock, pool: a.pool });
    }
    out.push(check);
  }
  return { agentId: agentId.toString(), toBlock: o.toBlock.toString(), windowSec, map, fills: out };
}

export type EstimateInput = {
  poolLogs: RawLog[]; // the pool's logs in chain order, from `first` through the fill at least
  groupOf: (l: RawLog) => string; // a transaction, or an operation within a bundle
  linked: Set<string>; // groups left out
  first: RawLog; // the pool is rebuilt from just before this log's transaction
  fillSwap: RawLog;
  buy: boolean;
  stockDecimals: number;
  nav: bigint;
  stock: Address;
  pool: Address;
};

/// What the client would have received without the linked groups, from the pool kept in memory
/// from just before the first of them.
export async function estimate(client: PublicClient, x: EstimateInput): Promise<Estimate> {
  const start = await rerunTx(client, x.first.transactionHash);
  if (!start.exact) return { ok: false, reason: `the state before ${x.first.transactionHash} could not be rebuilt: ${start.reason}` };
  const startAt = x.poolLogs.findIndex((l) => l.transactionHash === x.first.transactionHash);
  const endAt = x.poolLogs.indexOf(x.fillSwap);
  const tape = x.poolLogs.slice(startAt, endAt + 1);
  const base = await MemoryPool.at(start.view, x.pool);
  // As it happened: every swap, mint and burn must come out as its event says.
  const real = base.clone();
  const modes = new Map<RawLog, SwapMode>();
  for (const l of tape) {
    const e = decodePoolEvent(l);
    if (!e) continue;
    try {
      if (e.kind === "Swap") {
        const m = await applySwapEvent(real, e);
        if (!m) return { ok: false, reason: `the pool could not be run again at ${l.transactionHash}` };
        modes.set(l, m);
      } else if (!(await applyLiquidityEvent(real, e))) return { ok: false, reason: `the pool could not be run again at ${l.transactionHash}` };
    } catch (err) {
      if (!poolReverted(err)) throw err;
      return { ok: false, reason: `the pool could not be run again at ${l.transactionHash}` };
    }
  }
  // Without the linked groups. Each other group runs as a whole: one the pool would refuse at the
  // other price leaves the pool as it was and is counted in skipped.
  const fillEvent = decodePoolEvent(x.fillSwap) as Extract<PoolEvent, { kind: "Swap" }>;
  let without = base.clone();
  let skipped = 0;
  let result: { amount0: bigint; amount1: bigint } | null = null;
  for (let i = 0; i < tape.length; ) {
    const key = x.groupOf(tape[i]);
    let j = i;
    while (j < tape.length && x.groupOf(tape[j]) === key) j++;
    const group = tape.slice(i, j);
    i = j;
    if (x.linked.has(key)) continue;
    const tmp = without.clone();
    let got: { amount0: bigint; amount1: bigint } | null = null;
    try {
      for (const l of group) {
        const e = decodePoolEvent(l);
        if (!e) continue;
        if (e.kind === "Swap") {
          const m = modes.get(l)!;
          const r = await tmp.swap(m.zeroForOne, m.amountSpecified, m.sqrtPriceLimitX96);
          if (l === x.fillSwap) got = r;
        } else await applyLiquidityEvent(tmp, e);
      }
    } catch (err) {
      if (!poolReverted(err)) throw err;
      if (group.includes(x.fillSwap)) return { ok: false, reason: `without the linked transactions the fill's swap would revert (${(err as Error).message})` };
      skipped++;
      continue;
    }
    without = tmp;
    if (got) result = got;
  }
  if (!result) return { ok: false, reason: "the fill's swap was not reached" };
  const outOf = (r: { amount0: bigint; amount1: bigint }) => (r.amount0 < 0n ? -r.amount0 : -r.amount1);
  const received = outOf(fillEvent);
  const withoutLinked = outOf(result);
  const diff = withoutLinked - received;
  const costUsdg = x.buy ? (diff >= 0n ? navValueOf(diff, x.nav, x.stockDecimals) : -navValueOf(-diff, x.nav, x.stockDecimals)) : diff;
  return { ok: true, received: received.toString(), withoutLinked: withoutLinked.toString(), token: x.buy ? getAddress(x.stock) : USDG, costUsdg: costUsdg.toString(), skipped };
}

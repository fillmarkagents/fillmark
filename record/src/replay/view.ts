// A point in chain history to read from: the state after `base`, then `prefix` transactions,
// in a block with timestamp `timestamp`. Reads go through eth_simulateV1, so the same point
// can be the end of a block or the state right before a transaction inside one.
import type { Address, Hex, PublicClient } from "viem";

export type Log = { address: Address; topics: Hex[]; data: Hex };
export type CallResult = { ok: boolean; data: Hex; logs: Log[] };
export type Call = { to: Address; data: Hex; from?: Address; gas?: bigint; value?: bigint };
export type StateOverrides = Record<Address, { stateDiff?: Record<Hex, Hex>; balance?: Hex; code?: Hex }>;
export type View = { timestamp: bigint; call(c: Call): Promise<CallResult> };

type SimCall = { from?: Address; to?: Address | null; data?: Hex; gas?: Hex; value?: Hex };
type SimResult = { status: Hex; returnData: Hex; logs: Log[]; error?: { data?: Hex } }[];

const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
const toSim = (c: Call): SimCall => ({ from: c.from, to: c.to, data: c.data, gas: c.gas === undefined ? undefined : hex(c.gas), value: c.value === undefined ? undefined : hex(c.value) });

async function simulate(client: PublicClient, base: bigint, timestamp: bigint, calls: SimCall[], stateOverrides?: StateOverrides): Promise<SimResult> {
  const res = (await client.request({
    method: "eth_simulateV1" as never,
    params: [{ blockStateCalls: [{ blockOverrides: { time: hex(timestamp) }, stateOverrides, calls }], validation: false }, hex(base)] as never,
  })) as { calls: SimResult }[];
  return res[0].calls;
}

export function simulatedView(client: PublicClient, o: { base: bigint; timestamp: bigint; prefix?: SimCall[]; stateOverrides?: StateOverrides }): View {
  const prefix = o.prefix ?? [];
  return {
    timestamp: o.timestamp,
    async call(c) {
      const out = await simulate(client, o.base, o.timestamp, [...prefix, toSim(c)], o.stateOverrides);
      const r = out[out.length - 1];
      const ok = r.status === "0x1";
      return { ok, data: ok ? r.returnData : (r.error?.data ?? "0x"), logs: r.logs ?? [] };
    },
  };
}

/// The state at the end of `blockNumber`, as eth_call at that block sees it.
export async function viewAt(client: PublicClient, blockNumber: bigint, o: { timestamp?: bigint; stateOverrides?: StateOverrides } = {}): Promise<View> {
  const { timestamp } = await client.getBlock({ blockNumber });
  return simulatedView(client, { base: blockNumber, timestamp: o.timestamp ?? timestamp, stateOverrides: o.stateOverrides });
}

// Arbitrum's start-of-block transaction: run by ArbOS, touches no contract state a fill reads.
const INTERNAL = "0x6a";
const PLAIN = new Set(["0x0", "0x1", "0x2"]);

export type Rebuilt = { view: View; earlier: number; exact: boolean; reason?: string };

/// The state right before transaction `hash`: the block before it, then every earlier
/// transaction of its block, with its block's timestamp. `exact` is true only when running
/// the transaction itself on that state gives back its receipt, log for log.
export async function viewBeforeTx(client: PublicClient, hash: Hex): Promise<Rebuilt> {
  const receipt = await client.getTransactionReceipt({ hash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber, includeTransactions: true });
  const txs = block.transactions as unknown as { hash: Hex; from: Address; to: Address | null; input: Hex; gas: bigint; value: bigint; typeHex: Hex; transactionIndex: number }[];
  const prefix: SimCall[] = [];
  const earlier: Hex[] = [];
  for (const t of txs) {
    if (t.transactionIndex >= receipt.transactionIndex) break;
    if (t.typeHex === INTERNAL) continue;
    if (!PLAIN.has(t.typeHex)) {
      const view = simulatedView(client, { base: block.number - 1n, timestamp: block.timestamp, prefix });
      return { view, earlier: earlier.length, exact: false, reason: `earlier transaction ${t.hash} has type ${t.typeHex}` };
    }
    prefix.push({ from: t.from, to: t.to, data: t.input, gas: hex(t.gas), value: hex(t.value) });
    earlier.push(t.hash);
  }
  const view = simulatedView(client, { base: block.number - 1n, timestamp: block.timestamp, prefix });

  const self = txs.find((t) => t.hash === hash)!;
  const out = await simulate(client, block.number - 1n, block.timestamp, [...prefix, { from: self.from, to: self.to, data: self.input, gas: hex(self.gas), value: hex(self.value) }]);
  const receipts = await Promise.all(earlier.map((h) => client.getTransactionReceipt({ hash: h })));
  for (let i = 0; i < earlier.length; i++) {
    if ((out[i].status === "0x1") !== (receipts[i].status === "success")) return { view, earlier: earlier.length, exact: false, reason: `earlier transaction ${earlier[i]} ends differently` };
  }
  const mine = out[out.length - 1];
  if ((mine.status === "0x1") !== (receipt.status === "success")) return { view, earlier: earlier.length, exact: false, reason: "the transaction ends differently" };
  const want = receipt.logs.map((l) => `${l.address.toLowerCase()}|${l.topics.join(",")}|${l.data}`);
  const got = (mine.logs ?? []).map((l) => `${l.address.toLowerCase()}|${l.topics.join(",")}|${l.data}`);
  if (want.join("\n") !== got.join("\n")) return { view, earlier: earlier.length, exact: false, reason: `logs differ (${got.length} vs ${want.length})` };
  return { view, earlier: earlier.length, exact: true };
}

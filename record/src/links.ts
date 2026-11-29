// Wallets linked to an agent: its agent wallets and the owner of its identity, then every
// wallet they sent ETH or tokens to, and every wallet those sent to (two hops). Read from
// standard RPC only, so anyone with an archive node gets the same map:
// - a plain wallet's transactions are found by bisecting its nonce over block history, so none
//   is missed; ETH it sends through a contract call is traced with eth_simulateV1;
// - a Kernel or other ERC-4337 account's transactions come from EntryPoint's UserOperationEvent,
//   a Safe's from its ExecutionSuccess and ExecutionFailure events;
// - tokens pulled from a wallet by a spender are Transfer logs of USDG and the listed assets.
import { getAddress, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { ASSETS, ECDSA_VALIDATOR, IDENTITY, USDG } from "./config";
import { getLogs } from "./load";
import { ETH_TRANSFER_LOG, rerunTx } from "./replay/view";

export const ENTRY_POINTS: Address[] = [
  "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789", // v0.6
  "0x0000000071727De22E5E9d8BAf0edAc6f37da032", // v0.7
  "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108", // v0.8
  "0x433709009B8330FDa32311DF1C2AFA402eD8D009", // v0.9
];
export const TOPICS = {
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  userOperation: "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f",
  safeSuccess: "0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e",
  safeFailure: "0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23",
} as const;
const identityAbi = parseAbi(["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)"]);
const validatorAbi = parseAbi(["function ecdsaValidatorStorage(address) view returns (address owner)"]);
const safeAbi = parseAbi(["function getThreshold() view returns (uint256)"]);
// ERC-4337 accounts name their EntryPoint; Kernel spells it entrypoint().
const accountAbi = parseAbi(["function entryPoint() view returns (address)", "function entrypoint() view returns (address)"]);

// A call that got an answer from the node, just not one the ABI wants: it reverted (viem's
// ExecutionRevertedError, from code 3 or "execution reverted"), returned nothing or returned
// something else. A transport failure or a node's internal error (-32603, which viem also files
// under ContractFunctionRevertedError) is none of these and is passed on, so a read that did not
// happen is never taken for "not that kind of contract".
const ANSWERED = new Set(["ExecutionRevertedError", "ContractFunctionZeroDataError", "PositionOutOfBoundsError", "InvalidBytesBooleanError", "SliceOffsetOutOfBoundsError"]);
export function answered(e: unknown): boolean {
  let yes = false;
  for (let cur = e as { name?: string; code?: unknown; cause?: unknown } | undefined, i = 0; cur && i < 12; cur = cur.cause as never, i++) {
    if (cur.code === -32603) return false;
    if (cur.name && (ANSWERED.has(cur.name) || cur.name.startsWith("AbiDecoding"))) yes = true;
  }
  return yes;
}
export const orIfAnswered = <T>(p: Promise<T>, fallback: T): Promise<T> =>
  p.catch((e) => {
    if (answered(e)) return fallback;
    throw e;
  });

export type Kind = "wallet" | "kernel" | "safe" | "account" | "contract";
export type Edge = { from: Address; to: Address; asset: "ETH" | Address; amount: string; tx: Hex; block: string };
export type Role = "agent wallet" | "identity owner" | "fill sender" | "funded";
export type Linked = { address: Address; hop: number; kind: Kind; role: Role; via?: Edge; txs?: number };
export type Hub = { address: Address; hop: number; role: Role; txs: number; via?: Edge };
export type WalletMap = {
  agentId: string;
  toBlock: string;
  linked: Linked[]; // hop 0 are the seeds
  hubs: Hub[]; // plain wallets too busy to be one person's: not followed, and their trades are listed apart
  contracts: { address: Address; via: Edge }[]; // contracts that received funds: not followed
  unfollowed: { address: Address; reason: string }[]; // linked, but what it sent could not be read in full
};

export type MapOptions = {
  toBlock: bigint;
  fromBlock?: bigint; // history read from this block (default 0, the whole chain)
  seeds?: { address: Address; role: Role }[]; // default: the agent wallet and identity owner at toBlock
  exclude?: Address[]; // never counted: the agent's client accounts, Fillmark contracts
  hubTxs?: number; // a funded wallet, or a fill sender that is not the agent wallet, that sent more transactions than this is a hub (default 1000)
  seedTxs?: number; // most transactions read for one seed (default 20000)
  hops?: number; // default 2
  span?: bigint; // blocks per eth_getLogs (default 5,000,000)
};

const lower = (a: string) => a.toLowerCase();
const word = (a: Address): Hex => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const fromWord = (w: Hex): Address => getAddress(`0x${w.slice(26)}`);
const tokens = (): Address[] => [USDG, ...ASSETS.map((a) => a.token)];

type Tx = { hash: Hex; from: Address; to: Address | null; value: bigint; input: Hex; blockNumber: bigint };

/// Every block in (lo, hi] where `address`'s nonce grows, with how much: bisection over
/// eth_getTransactionCount, so a block with a transaction from it is never skipped. The splits
/// sit on fixed power-of-two block numbers, so a later read up to a higher block asks mostly the
/// same questions and a cache answers them.
export async function nonceSteps(client: PublicClient, address: Address, lo: bigint, hi: bigint, max: number): Promise<{ block: bigint; count: number }[]> {
  const asked = new Map<bigint, Promise<number>>();
  const at = (x: bigint): Promise<number> => {
    const b = x < lo ? lo : x > hi ? hi : x;
    if (b < 0n) return Promise.resolve(0);
    if (!asked.has(b)) asked.set(b, client.getTransactionCount({ address, blockNumber: b }));
    return asked.get(b)!;
  };
  let top = 1n;
  while (top <= hi) top <<= 1n;
  const [n0, n1] = await Promise.all([at(-1n), at(top - 1n)]);
  if (n1 - n0 > max) throw new TooMany(n1 - n0);
  const out: { block: bigint; count: number }[] = [];
  // Blocks [s, e): ns is the nonce after block s - 1, ne after block e - 1.
  const walk = async (s: bigint, e: bigint, ns: number, ne: number): Promise<void> => {
    if (ns === ne) return;
    if (e - s === 1n) {
      out.push({ block: s, count: ne - ns });
      return;
    }
    const m = (s + e) / 2n;
    const nm = await at(m - 1n);
    await Promise.all([walk(s, m, ns, nm), walk(m, e, nm, ne)]);
  };
  await walk(0n, top, n0, n1);
  return out.sort((x, y) => (x.block < y.block ? -1 : 1));
}

export class TooMany extends Error {
  constructor(readonly txs: number) {
    super(`${txs} transactions`);
  }
}

/// Every transaction a plain wallet sent up to `toBlock`, checked against its nonce. `gaps` are
/// blocks where the nonce and its own transactions there do not match (an EIP-7702
/// authorization someone else sent, a contract it delegates to creating one, or a transaction
/// type that does not count).
export async function walletTxs(client: PublicClient, address: Address, fromBlock: bigint, toBlock: bigint, max: number): Promise<{ txs: Tx[]; gaps: bigint[] }> {
  const steps = await nonceSteps(client, address, fromBlock - 1n, toBlock, max);
  const txs: Tx[] = [];
  const gaps: bigint[] = [];
  await Promise.all(
    steps.map(async ({ block, count }) => {
      const b = await client.getBlock({ blockNumber: block, includeTransactions: true });
      const mine = (b.transactions as unknown as (Tx & { transactionIndex: number })[]).filter((t) => lower(t.from) === lower(address));
      if (mine.length !== count) gaps.push(block);
      txs.push(...mine.map((t) => ({ ...t, blockNumber: block })));
    }),
  );
  const order = (t: Tx) => t.blockNumber * 100_000n + BigInt((t as Tx & { transactionIndex: number }).transactionIndex);
  return { txs: txs.sort((x, y) => (order(x) < order(y) ? -1 : 1)), gaps: gaps.sort((x, y) => (x < y ? -1 : 1)) };
}

export const BEFORE_EXECUTION = "0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972";

/// For a transaction's logs in order: the ERC-4337 account whose operation each log belongs to.
/// After EntryPoint's BeforeExecution, each operation's logs end with its UserOperationEvent.
/// Logs outside every operation (validation, the bundler's payment) get null; so do all logs of
/// a transaction with no UserOperationEvent.
export function opSenders(logs: { address: Address; topics: Hex[] }[]): (Address | null)[] {
  const isEp = (a: Address) => ENTRY_POINTS.some((e) => lower(e) === lower(a));
  const out: (Address | null)[] = logs.map(() => null);
  let start = -1;
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    if (!isEp(l.address)) continue;
    if (l.topics[0] === BEFORE_EXECUTION) start = i + 1;
    else if (l.topics[0] === TOPICS.userOperation && start >= 0 && l.topics[2]) {
      const sender = fromWord(l.topics[2]);
      for (let j = start; j <= i; j++) out[j] = sender;
      start = i + 1;
    }
  }
  return out;
}

/// What `address` is at `block`: a plain wallet (no code, or an EIP-7702 delegation), a Kernel
/// account, a Safe, another ERC-4337 account, or a contract.
export async function kindOf(client: PublicClient, address: Address, block: bigint): Promise<Kind> {
  const code = (await client.getCode({ address, blockNumber: block })) ?? "0x";
  if (code === "0x" || code.startsWith("0xef0100")) return "wallet";
  const owner = await orIfAnswered(client.readContract({ address: ECDSA_VALIDATOR, abi: validatorAbi, functionName: "ecdsaValidatorStorage", args: [address], blockNumber: block }), zeroAddress);
  if (owner !== zeroAddress) return "kernel";
  const threshold = await orIfAnswered(client.readContract({ address, abi: safeAbi, functionName: "getThreshold", blockNumber: block }), 0n);
  if (threshold > 0n) return "safe";
  return (await entryPointOf(client, address, block)) ? "account" : "contract";
}

/// The EntryPoint an ERC-4337 account uses, or null.
export async function entryPointOf(client: PublicClient, address: Address, block: bigint): Promise<Address | null> {
  for (const functionName of ["entrypoint", "entryPoint"] as const) {
    const ep = await orIfAnswered(client.readContract({ address, abi: accountAbi, functionName, blockNumber: block }), zeroAddress);
    const known = ENTRY_POINTS.find((e) => lower(e) === lower(ep));
    if (known) return known;
  }
  return null;
}

// Hashes of the transactions an account or Safe acted in.
async function accountTxs(client: PublicClient, address: Address, kind: Kind, fromBlock: bigint, toBlock: bigint, span: bigint): Promise<Hex[]> {
  if (kind === "safe") {
    // One value per topic position: the public RPC refuses wide ranges with OR lists.
    const logs = (await Promise.all([TOPICS.safeSuccess, TOPICS.safeFailure].map((t) => getLogs(client, { address, topics: [t] }, fromBlock, toBlock, span)))).flat();
    return [...new Set(logs.map((l) => l.transactionHash))];
  }
  const ep = await entryPointOf(client, address, toBlock);
  const eps = ep ? [ep] : ENTRY_POINTS;
  const logs = (await Promise.all(eps.map((e) => getLogs(client, { address: e, topics: [TOPICS.userOperation, null, word(address)] }, fromBlock, toBlock, span)))).flat();
  return [...new Set(logs.map((l) => l.transactionHash))];
}

type Out = { to: Address; asset: "ETH" | Address; amount: bigint; tx: Hex; block: bigint };

/// Everything `address` sent up to `toBlock`: ETH and any token in its own transactions, and
/// USDG or a listed asset pulled from it by a spender.
export async function sentBy(client: PublicClient, address: Address, kind: Kind, toBlock: bigint, o: { maxTxs: number; span: bigint; fromBlock?: bigint }): Promise<{ out: Out[]; txs: number; partial: string[] }> {
  const out: Out[] = [];
  const a = lower(address);
  const fromLogs = (all: { address: Address; topics: Hex[]; data: Hex }[], tx: Hex, block: bigint) => {
    // For an account, in a bundle, only the logs of its own operations: another operation in the
    // same transaction can move its tokens too, and that is not the account sending.
    const ops = opSenders(all);
    const bundle = kind !== "wallet" && ops.some((x) => x !== null);
    const logs = bundle ? all.filter((_, i) => ops[i] !== null && lower(ops[i]!) === a) : all;
    for (const l of logs) {
      if (l.topics[0] !== TOPICS.transfer || l.topics.length !== 3 || l.data.length !== 66) continue;
      if (lower(fromWord(l.topics[1])) !== a) continue;
      const asset = lower(l.address) === ETH_TRANSFER_LOG ? "ETH" : getAddress(l.address);
      out.push({ to: fromWord(l.topics[2]), asset, amount: BigInt(l.data), tx, block });
    }
  };
  const partial: string[] = [];
  let hashes: Hex[] = [];
  if (kind === "wallet") {
    const { txs, gaps } = await walletTxs(client, address, o.fromBlock ?? 0n, toBlock, o.maxTxs);
    if (gaps.length) partial.push(`its nonce does not match its own transactions in block ${gaps.join(", ")}`);
    await Promise.all(
      txs.map(async (t) => {
        const receipt = await client.getTransactionReceipt({ hash: t.hash });
        if (receipt.status !== "success") return;
        fromLogs(receipt.logs as never, t.hash, t.blockNumber);
        if (t.value === 0n || t.to === null) return;
        const code = (await client.getCode({ address: t.to, blockNumber: t.blockNumber })) ?? "0x";
        if (code === "0x" || code.startsWith("0xef0100")) {
          out.push({ to: getAddress(t.to), asset: "ETH", amount: t.value, tx: t.hash, block: t.blockNumber });
          return;
        }
        // ETH sent into a contract call: where the contract sends it on, in the same transaction.
        const r = await rerunTx(client, t.hash, { traceTransfers: true });
        if (!r.exact) {
          out.push({ to: getAddress(t.to), asset: "ETH", amount: t.value, tx: t.hash, block: t.blockNumber });
          partial.push(`ETH sent in ${t.hash} could not be traced: ${r.reason}`);
          return;
        }
        const via = lower(t.to);
        for (const l of r.transfers) {
          const from = lower(fromWord(l.topics[1]));
          if (from === a || from === via) out.push({ to: fromWord(l.topics[2]), asset: "ETH", amount: BigInt(l.data), tx: t.hash, block: t.blockNumber });
        }
      }),
    );
    hashes = txs.map((t) => t.hash);
  } else if (kind === "kernel" || kind === "safe" || kind === "account") {
    hashes = await accountTxs(client, address, kind, o.fromBlock ?? 0n, toBlock, o.span);
    if (hashes.length > o.maxTxs) throw new TooMany(hashes.length);
    await Promise.all(
      hashes.map(async (h) => {
        const r = await rerunTx(client, h, { traceTransfers: true });
        if (!r.exact) {
          partial.push(`${h} could not be run again: ${r.reason}`);
          const receipt = await client.getTransactionReceipt({ hash: h });
          fromLogs(receipt.logs as never, h, receipt.blockNumber);
          return;
        }
        const block = (await client.getTransactionReceipt({ hash: h })).blockNumber;
        fromLogs(r.all, h, block);
      }),
    );
  } else {
    return { out, txs: 0, partial: ["a contract: what it sends is not followed"] };
  }
  // Tokens a spender moved out of it, in transactions it did not send.
  const seen = new Set(hashes);
  const pulled = (await Promise.all(tokens().map((t) => getLogs(client, { address: t, topics: [TOPICS.transfer, word(address)] }, o.fromBlock ?? 0n, toBlock, o.span)))).flat();
  for (const l of pulled) {
    if (seen.has(l.transactionHash) || l.topics.length !== 3) continue;
    out.push({ to: fromWord(l.topics[2]), asset: getAddress(l.address), amount: BigInt(l.data), tx: l.transactionHash, block: l.blockNumber });
  }
  // By block, then transaction hash, so the first link to a wallet is the same whatever order the reads came back in.
  out.sort((x, y) => (x.block !== y.block ? (x.block < y.block ? -1 : 1) : x.tx < y.tx ? -1 : x.tx > y.tx ? 1 : 0));
  return { out, txs: hashes.length, partial: partial.sort() };
}

/// The agent's seeds at `block`: its agent wallet and the owner of its identity.
export async function seedsOf(client: PublicClient, agentId: bigint, block: bigint): Promise<{ address: Address; role: Role }[]> {
  const [wallet, owner] = await Promise.all([
    client.readContract({ address: IDENTITY, abi: identityAbi, functionName: "getAgentWallet", args: [agentId], blockNumber: block }),
    client.readContract({ address: IDENTITY, abi: identityAbi, functionName: "ownerOf", args: [agentId], blockNumber: block }),
  ]);
  const out: { address: Address; role: Role }[] = [];
  if (wallet !== zeroAddress) out.push({ address: getAddress(wallet), role: "agent wallet" });
  if (lower(owner) !== lower(wallet)) out.push({ address: getAddress(owner), role: "identity owner" });
  return out;
}

/// The wallets linked to agent `agentId` up to `toBlock`.
export async function walletMap(client: PublicClient, agentId: bigint, o: MapOptions): Promise<WalletMap> {
  const span = o.span ?? 5_000_000n;
  const hops = o.hops ?? 2;
  const hubTxs = o.hubTxs ?? 1000;
  const seeds = o.seeds ?? (await seedsOf(client, agentId, o.toBlock));
  const exclude = new Set((o.exclude ?? []).map(lower));
  exclude.add(lower(zeroAddress));
  const map: WalletMap = { agentId: agentId.toString(), toBlock: o.toBlock.toString(), linked: [], hubs: [], contracts: [], unfollowed: [] };
  const known = new Map<string, Linked>();
  const kinds = new Map<string, Promise<Kind>>();
  const kind = (a: Address) => {
    if (!kinds.has(lower(a))) kinds.set(lower(a), kindOf(client, a, o.toBlock));
    return kinds.get(lower(a))!;
  };
  let frontier: Linked[] = [];
  for (const s of seeds) {
    if (known.has(lower(s.address))) continue;
    const l: Linked = { address: s.address, hop: 0, kind: await kind(s.address), role: s.role };
    known.set(lower(s.address), l);
    map.linked.push(l);
    frontier.push(l);
  }
  for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
    const next: Linked[] = [];
    for (const node of frontier) {
      let sent: Awaited<ReturnType<typeof sentBy>>;
      try {
        // The agent's own wallets are read in full; a fill sender that is not one of them (a relayer
        // of a signed intent on router v1 or v2) and funded addresses are hubs past hubTxs.
        const own = node.hop === 0 && node.role !== "fill sender";
        sent = await sentBy(client, node.address, node.kind, o.toBlock, { maxTxs: own ? (o.seedTxs ?? 20000) : hubTxs, span, fromBlock: o.fromBlock });
      } catch (e) {
        if (!(e instanceof TooMany)) throw e;
        if (node.hop === 0 && node.role !== "fill sender") {
          map.unfollowed.push({ address: node.address, reason: `${e.txs} transactions, more than this map reads for one wallet` });
        } else {
          // A busy address is a service (an exchange, a bridge, a relayer, a bot), or made to look like one.
          map.linked.splice(map.linked.indexOf(node), 1);
          map.hubs.push({ address: node.address, hop: node.hop, role: node.role, txs: e.txs, via: node.via });
        }
        continue;
      }
      node.txs = sent.txs;
      for (const reason of sent.partial) map.unfollowed.push({ address: node.address, reason });
      for (const s of sent.out) {
        const to = lower(s.to);
        if (s.amount === 0n || exclude.has(to) || known.has(to) || to === lower(node.address)) continue;
        const via: Edge = { from: node.address, to: getAddress(s.to), asset: s.asset, amount: s.amount.toString(), tx: s.tx, block: s.block.toString() };
        const k = await kind(s.to);
        if (k === "contract") {
          if (!map.contracts.some((c) => lower(c.address) === to)) map.contracts.push({ address: getAddress(s.to), via });
          continue;
        }
        const l: Linked = { address: getAddress(s.to), hop: hop + 1, kind: k, role: "funded", via };
        known.set(to, l);
        map.linked.push(l);
        next.push(l);
      }
    }
    frontier = next;
  }
  // The last hop is not followed further, but a busy address there is still a hub.
  for (const node of frontier) {
    if (node.kind !== "wallet") continue;
    const txs = await client.getTransactionCount({ address: node.address, blockNumber: o.toBlock });
    node.txs = txs;
    if (txs > hubTxs) {
      map.linked.splice(map.linked.indexOf(node), 1);
      map.hubs.push({ address: node.address, hop: node.hop, role: node.role, txs, via: node.via });
    }
  }
  return map;
}


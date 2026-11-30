// The record read from storage alone (Reputation Registry clients and
// entries, router v3 stats and books) must equal the record built from logs.
import { createPublicClient, encodeAbiParameters, getAddress, hexToBigInt, http, keccak256, pad, toHex, type Address, type Hex } from "viem";
import { ASSETS, REPUTATION, ROUTER_V3 } from "../src/config";
import { loadRecord } from "../src/load";
import { routerV3Abi } from "../src/routerV3Abi";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { batch: { batchSize: 20 }, retryCount: 10, retryDelay: 400 }) });
const AGENT = BigInt(process.env.AGENT ?? "26144");

// ERC-7201 root of the registry's storage (ReputationRegistryUpgradeable, verified source).
const REP_ROOT = hexToBigInt("0xa03d7693f2b3746b2d03f163c788147b71aa82854399a21fdf4de143ba778300");
const F_FEEDBACK = 0n, F_LAST = 1n, F_CLIENTS = 5n;
// Router v3 slots (forge inspect storageLayout).
const S_STATS = 4n, S_BOOKS = 8n, S_HOLDS = 10n, S_LATER = 11n, S_OUTS = 12n, S_TOKENS = 13n;

const enc = (types: string[], values: unknown[]) => encodeAbiParameters(types.map((t) => ({ type: t })), values);
const mapSlot = (keyType: string, key: unknown, slot: bigint) => hexToBigInt(keccak256(enc([keyType, "uint256"], [key, slot])));
const at = (slot: bigint) => pad(toHex(slot), { size: 32 });

async function read(address: Address, slot: bigint, block: bigint): Promise<bigint> {
  return hexToBigInt((await client.getStorageAt({ address, slot: at(slot), blockNumber: block })) ?? "0x0");
}
const signed = (v: bigint, bits: number) => (v >= 1n << BigInt(bits - 1) ? v - (1n << BigInt(bits)) : v);
const field = (word: bigint, offset: number, bytes: number) => (word >> BigInt(offset * 8)) & ((1n << BigInt(bytes * 8)) - 1n);

async function readString(address: Address, slot: bigint, block: bigint): Promise<string> {
  const w = await read(address, slot, block);
  if ((w & 1n) === 0n) {
    const len = Number((w & 0xffn) / 2n);
    return Buffer.from(toHex(w, { size: 32 }).slice(2, 2 + len * 2), "hex").toString("utf8");
  }
  const len = Number((w - 1n) / 2n);
  const base = hexToBigInt(keccak256(at(slot)));
  let hex = "";
  for (let i = 0n; i * 32n < BigInt(len); i++) hex += toHex(await read(address, base + i, block), { size: 32 }).slice(2);
  return Buffer.from(hex.slice(0, len * 2), "hex").toString("utf8");
}

type Key = { stock: Address; bucket: number; ext: boolean };
const byTicker = new Map(ASSETS.map((a) => [a.ticker, a]));

async function main() {
  const head = await client.getBlockNumber();
  const block = BigInt(process.env.BLOCK ?? head - 20n);

  // 1. Clients of the agent, from the registry's own array.
  const clientsSlot = mapSlot("uint256", AGENT, REP_ROOT + F_CLIENTS);
  const n = await read(REPUTATION, clientsSlot, block);
  const base = hexToBigInt(keccak256(at(clientsSlot)));
  const clients: Address[] = [];
  for (let i = 0n; i < n; i++) clients.push(getAddress(toHex(await read(REPUTATION, base + i, block), { size: 20 })));
  const viaCall = (await client.readContract({ address: REPUTATION, abi: [{ type: "function", name: "getClients", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address[]" }] }], functionName: "getClients", args: [AGENT], blockNumber: block })) as Address[];
  if (viaCall.join() !== clients.join()) throw new Error("clients from storage differ from getClients");

  // 2. Per client: the keys named by the router's entries, then stats and the book.
  const storage = { fills: 0, fails: 0, notional: 0n, sumCost: 0n, worst: null as bigint | null, realized: 0n };
  const perAccount: Record<string, unknown> = {};
  let unknownTickers = 0;
  for (const c of clients) {
    const lastSlot = mapSlot("address", c, mapSlot("uint256", AGENT, REP_ROOT + F_LAST));
    const last = await read(REPUTATION, lastSlot, block);
    const fbRoot = mapSlot("address", c, mapSlot("uint256", AGENT, REP_ROOT + F_FEEDBACK));
    const keys = new Map<string, Key>();
    let entries = 0;
    for (let i = 1n; i <= last; i++) {
      const s = mapSlot("uint64", i, fbRoot);
      const tag1 = await readString(REPUTATION, s + 1n, block);
      if (tag1 !== "fillmark-cost" && tag1 !== "fillmark-cost-ext") continue;
      entries++;
      const tag2 = await readString(REPUTATION, s + 2n, block);
      const m = /^(.+):B([0-7])$/.exec(tag2);
      const a = m && byTicker.get(m[1]);
      if (!m || !a) { unknownTickers++; continue; }
      const k: Key = { stock: a.token as Address, bucket: Number(m[2]), ext: tag1.endsWith("-ext") };
      keys.set(`${k.stock}:${k.bucket}:${k.ext}`, k);
    }
    let fills = 0, fails = 0, notional = 0n, sumCost = 0n, worst: bigint | null = null;
    for (const k of keys.values()) {
      const sk = keccak256(enc(["uint256", "address", "address", "uint8", "bool"], [AGENT, c, k.stock, k.bucket, k.ext]));
      const slot = mapSlot("bytes32", sk, S_STATS);
      const w0 = await read(ROUTER_V3, slot, block);
      const w1 = await read(ROUTER_V3, slot + 1n, block);
      const f = Number(field(w0, 0, 4));
      if (f === 0) continue;
      fills += f;
      fails += Number(field(w0, 4, 4));
      notional += field(w0, 8, 16);
      const wst = signed(field(w0, 24, 8), 64);
      if (worst === null || wst > worst) worst = wst;
      sumCost += signed(field(w1, 0, 16), 128);
    }
    const bookKey = keccak256(enc(["address", "uint256"], [c, AGENT]));
    const realized = signed(field(await read(ROUTER_V3, mapSlot("bytes32", bookKey, S_BOOKS), block), 0, 16), 128);
    const book = (await client.readContract({ address: ROUTER_V3, abi: routerV3Abi, functionName: "bookOf", args: [c, AGENT], blockNumber: block })) as { realized: bigint };
    if (book.realized !== realized) throw new Error(`book of ${c}: storage ${realized} vs bookOf ${book.realized}`);
    // Gains still held (7-day hold, later hold, units moved out), per token the book still lists.
    const tokSlot = mapSlot("bytes32", bookKey, S_TOKENS);
    const nTok = await read(ROUTER_V3, tokSlot, block);
    const tokBase = hexToBigInt(keccak256(at(tokSlot)));
    let held = 0n;
    for (let i = 0n; i < nTok; i++) {
      const stock = getAddress(toHex(await read(ROUTER_V3, tokBase + i, block), { size: 20 }));
      for (const [root, off] of [[S_HOLDS, 0], [S_LATER, 0], [S_OUTS, 16]] as const) {
        const w = await read(ROUTER_V3, mapSlot("address", stock, mapSlot("bytes32", bookKey, root)), block);
        held += field(w, off, 16);
      }
    }
    const bookedLogs = (await client.getContractEvents({ address: ROUTER_V3, abi: routerV3Abi, eventName: "Booked", args: { account: c, agentId: AGENT }, fromBlock: 121544597n, toBlock: block })).reduce((sum, l) => sum + ((l.args as { pnl: bigint }).pnl), 0n);
    perAccount[c] = { entries: Number(last), costEntries: entries, keys: keys.size, fills, fails, notional: notional.toString(), sumCost: sumCost.toString(), worst: worst?.toString() ?? null, realized: realized.toString(), held: held.toString(), bookedLogs: bookedLogs.toString() };
    storage.fills += fills;
    storage.fails += fails;
    storage.notional += notional;
    storage.sumCost += sumCost;
    if (worst !== null && (storage.worst === null || worst > storage.worst)) storage.worst = worst;
    storage.realized += realized;
  }

  // 3. The same totals from logs (what api.fillmark.trade serves), router v3 only.
  const rec = await loadRecord(client, { toBlock: block });
  const fills = rec.fills.filter((f) => f.version === 3 && f.agentId === AGENT);
  const logs = {
    fills: fills.length,
    notional: fills.reduce((s, f) => s + f.usdg, 0n),
    sumCost: fills.reduce((s, f) => s + f.cost, 0n),
    worst: fills.length ? fills.map((f) => (f.cost * 1_000_000n) / f.usdg).reduce((m, v) => (v > m ? v : m)) : null,
    fails: rec.feedbackFails.filter((x) => x.agentId === AGENT).length / 2,
  };
  const same = storage.fills === logs.fills && storage.notional === logs.notional && storage.sumCost === logs.sumCost && storage.worst === logs.worst;
  console.log(JSON.stringify({ block: block.toString(), agent: AGENT.toString(), clients: clients.length, unknownTickers, perAccount, storage: { ...storage, notional: storage.notional.toString(), sumCost: storage.sumCost.toString(), worst: storage.worst?.toString() ?? null, realized: storage.realized.toString() }, logs: { ...logs, notional: logs.notional.toString(), sumCost: logs.sumCost.toString(), worst: logs.worst?.toString() ?? null } }, null, 1));
  if (!same) throw new Error("storage record differs from the log record");
  console.log("ZK_COMPLETENESS_SAME");
}
main().catch((e) => { console.error(e); process.exit(1); });

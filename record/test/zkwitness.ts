// Writes the witness the zkVM record guest reads: the block header and eth_getProof answers for
// every slot the record needs at that block. Usage: tsx test/zkwitness.ts <out.json> [block]
import { writeFileSync } from "node:fs";
import { createPublicClient, encodeAbiParameters, getAddress, hexToBigInt, http, keccak256, numberToHex, pad, toHex, toRlp, type Address, type Hex } from "viem";
import { ASSETS, ECDSA_VALIDATOR, IDENTITY, REPUTATION, ROUTER_V3 } from "../src/config";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { batch: { batchSize: 20 }, retryCount: 10, retryDelay: 400, timeout: 60_000 }) });
const AGENT = BigInt(process.env.AGENT ?? "26144");

const REP_ROOT = hexToBigInt("0xa03d7693f2b3746b2d03f163c788147b71aa82854399a21fdf4de143ba778300");
const ID_ROOT = hexToBigInt("0xa040f782729de4970518741823ec1276cbcd41a0c7493f62d173341566a04e00");
const ERC721_ROOT = hexToBigInt("0x80bb2b638cc20bc4d0a60d66940f3ab4a00c1d7b313497ca82fb0b4ab0079300");
const S_STATS = 4n, S_BOOKS = 8n, S_HOLDS = 10n, S_LATER = 11n, S_OUTS = 12n, S_TOKENS = 13n;

const enc = (types: string[], values: unknown[]) => encodeAbiParameters(types.map((t) => ({ type: t })), values);
const mapSlot = (t: string, key: unknown, slot: bigint) => hexToBigInt(keccak256(enc([t, "uint256"], [key, slot])));
const at = (slot: bigint) => pad(toHex(slot), { size: 32 });
const field = (w: bigint, offset: number, bytes: number) => (w >> BigInt(offset * 8)) & ((1n << BigInt(bytes * 8)) - 1n);

// Every slot read is recorded, per contract, so its proof can be fetched afterwards.
const used = new Map<Address, Set<Hex>>();
let block = 0n;
async function read(a: Address, slot: bigint): Promise<bigint> {
  if (!used.has(a)) used.set(a, new Set());
  used.get(a)!.add(at(slot));
  return hexToBigInt((await client.getStorageAt({ address: a, slot: at(slot), blockNumber: block })) ?? "0x0");
}
async function short(a: Address, slot: bigint): Promise<string | null> {
  const w = await read(a, slot);
  if (w & 1n) return null;
  const len = Number((w & 0xffn) / 2n);
  return Buffer.from(toHex(w, { size: 32 }).slice(2, 2 + len * 2), "hex").toString("latin1");
}

// Header fields in RLP order; optional ones only when the node returns them.
const BASE = ["parentHash", "sha3Uncles", "miner", "stateRoot", "transactionsRoot", "receiptsRoot", "logsBloom", "difficulty", "number", "gasLimit", "gasUsed", "timestamp", "extraData", "mixHash", "nonce"];
const OPTIONAL = ["baseFeePerGas", "withdrawalsRoot", "blobGasUsed", "excessBlobGas", "parentBeaconBlockRoot", "requestsHash"];
const QTY = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp", "baseFeePerGas", "blobGasUsed", "excessBlobGas"]);
export function headerRlp(raw: Record<string, Hex>): Hex {
  const fields = [...BASE, ...OPTIONAL.filter((f) => raw[f] !== undefined && raw[f] !== null)];
  const rlp = toRlp(fields.map((f) => (QTY.has(f) ? (hexToBigInt(raw[f]) === 0n ? "0x" : numberToHex(hexToBigInt(raw[f]))) : raw[f])));
  if (keccak256(rlp) !== raw.hash.toLowerCase()) throw new Error("header RLP does not hash to the block hash");
  return rlp;
}

export async function witness(blockArg?: bigint) {
  block = blockArg ?? (await client.getBlockNumber()) - 20n;
  used.clear();
  const raw = (await client.request({ method: "eth_getBlockByNumber", params: [numberToHex(block), false] })) as Record<string, Hex>;
  const header = headerRlp(raw);

  // The same walk as the guest (core/src/lib.rs record()).
  const IMPL = hexToBigInt("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
  await read(REPUTATION, IMPL);
  await read(IDENTITY, IMPL);
  await read(IDENTITY, mapSlot("uint256", AGENT, ERC721_ROOT + 2n));
  const meta = mapSlot("uint256", AGENT, ID_ROOT + 1n);
  await short(IDENTITY, hexToBigInt(keccak256(("0x" + Buffer.from("agentWallet").toString("hex") + toHex(meta, { size: 32 }).slice(2)) as Hex)));
  const clientsSlot = mapSlot("uint256", AGENT, REP_ROOT + 5n);
  const n = await read(REPUTATION, clientsSlot);
  const cBase = hexToBigInt(keccak256(at(clientsSlot)));
  for (let i = 0n; i < n; i++) {
    const c = getAddress(toHex(await read(REPUTATION, cBase + i), { size: 20 }));
    const bookKey = keccak256(enc(["address", "uint256"], [c, AGENT]));
    const book = mapSlot("bytes32", bookKey, S_BOOKS);
    if (field(await read(ROUTER_V3, book + 3n), 0, 20) === 0n) continue;
    const statsSlots = ASSETS.flatMap((a) => [0, 1, 2, 3, 4, 5, 6, 7].flatMap((b) => [false, true].map((ext) =>
      mapSlot("bytes32", keccak256(enc(["uint256", "address", "address", "uint8", "bool"], [AGENT, c, a.token as Address, b, ext])), S_STATS))));
    await Promise.all(statsSlots.map(async (slot) => { if (field(await read(ROUTER_V3, slot), 0, 4) !== 0n) await read(ROUTER_V3, slot + 1n); }));
    await read(ROUTER_V3, book);
    const tokSlot = mapSlot("bytes32", bookKey, S_TOKENS);
    const nTok = await read(ROUTER_V3, tokSlot);
    const tBase = hexToBigInt(keccak256(at(tokSlot)));
    for (let j = 0n; j < nTok; j++) {
      const stock = getAddress(toHex(await read(ROUTER_V3, tBase + j), { size: 20 }));
      for (const root of [S_HOLDS, S_LATER, S_OUTS]) await read(ROUTER_V3, mapSlot("address", stock, mapSlot("bytes32", bookKey, root)));
    }
    await read(ECDSA_VALIDATOR, mapSlot("address", c, 0n));
  }

  const accounts = [];
  for (const a of [ROUTER_V3, REPUTATION, IDENTITY, ECDSA_VALIDATOR] as Address[]) {
    const slots = [...(used.get(a) ?? [])];
    let proof: Hex[] = [];
    const storage: { slot: Hex; proof: Hex[] }[] = [];
    for (let k = 0; k < Math.max(1, slots.length); k += 100) {
      const p = (await client.request({ method: "eth_getProof", params: [a, slots.slice(k, k + 100), numberToHex(block)] })) as { accountProof: Hex[]; storageProof: { key: Hex; proof: Hex[] }[] };
      proof = p.accountProof;
      for (const s of p.storageProof) storage.push({ slot: pad(s.key, { size: 32 }), proof: s.proof });
    }
    accounts.push({ address: a, proof, storage });
  }
  return {
    agentId: Number(AGENT), router: ROUTER_V3, registry: REPUTATION, identity: IDENTITY, validator: ECDSA_VALIDATOR,
    assets: ASSETS.map((x) => ({ ticker: x.ticker, token: x.token })), header, accounts,
    block: block.toString(), slots: [...used.values()].reduce((s, x) => s + x.size, 0),
  };
}

if (process.argv[1]?.endsWith("zkwitness.ts")) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: tsx test/zkwitness.ts <out.json> [block]");
  witness(process.argv[3] ? BigInt(process.argv[3]) : undefined)
    .then((w) => { writeFileSync(out, JSON.stringify(w)); console.log(`witness for block ${w.block}: ${w.slots} slots, ${out}`); })
    .catch((e) => { console.error(e); process.exit(1); });
}

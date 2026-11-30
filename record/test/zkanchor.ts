// From a Robinhood Chain block hash to router v3 storage, checked locally.
// The header RLP must hash to the block hash, and eth_getProof must verify against its state root.
import { createPublicClient, fromRlp, hexToBigInt, http, keccak256, numberToHex, pad, toHex, toRlp, type Address, type Hex } from "viem";
import { REPUTATION, ROUTER_V3 } from "../src/config";

const rpc = process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com";
const client = createPublicClient({ transport: http(rpc, { retryCount: 5, retryDelay: 500 }) });

// Header fields in RLP order; the optional ones are appended only when the node returns them.
const BASE = ["parentHash", "sha3Uncles", "miner", "stateRoot", "transactionsRoot", "receiptsRoot", "logsBloom", "difficulty", "number", "gasLimit", "gasUsed", "timestamp", "extraData", "mixHash", "nonce"] as const;
const OPTIONAL = ["baseFeePerGas", "withdrawalsRoot", "blobGasUsed", "excessBlobGas", "parentBeaconBlockRoot", "requestsHash"] as const;
const QUANTITY = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp", "baseFeePerGas", "blobGasUsed", "excessBlobGas"]);
const qty = (v: Hex): Hex => (hexToBigInt(v) === 0n ? "0x" : numberToHex(hexToBigInt(v)));

export function headerHash(raw: Record<string, Hex>): { hash: Hex; fields: string[] } {
  const fields: string[] = [...BASE];
  for (const f of OPTIONAL) if (raw[f] !== undefined && raw[f] !== null) fields.push(f);
  const list = fields.map((f) => (QUANTITY.has(f) ? qty(raw[f]) : raw[f]));
  return { hash: keccak256(toRlp(list)), fields };
}

// Merkle-Patricia proof check: returns the RLP value at the key, or null when the proof shows absence.
function nibbles(h: Hex): number[] {
  return [...h.slice(2)].map((c) => parseInt(c, 16));
}
function decodePath(p: Hex): { path: number[]; leaf: boolean } {
  const n = nibbles(p);
  const flag = n[0];
  return { path: flag % 2 === 1 ? n.slice(1) : n.slice(2), leaf: flag >= 2 };
}
export function verifyProof(root: Hex, key: Hex, proof: Hex[]): Hex | null {
  const path = nibbles(keccak256(key));
  let want: Hex = root;
  let i = 0;
  for (const node of proof) {
    const h = node.length - 2 < 64 ? node : keccak256(node);
    if (h.toLowerCase() !== want.toLowerCase()) throw new Error(`proof node hash mismatch at depth ${i}`);
    const items = fromRlp(node) as (Hex | Hex[])[];
    if (items.length === 17) {
      if (i === path.length) return (items[16] as Hex) === "0x" ? null : (items[16] as Hex);
      const next = items[path[i]] as Hex;
      if (next === "0x") return null;
      want = next;
      i++;
    } else if (items.length === 2) {
      const { path: p, leaf } = decodePath(items[0] as Hex);
      const rest = path.slice(i, i + p.length);
      if (rest.length !== p.length || rest.some((x, j) => x !== p[j])) return null;
      i += p.length;
      if (leaf) return i === path.length ? (items[1] as Hex) : null;
      want = items[1] as Hex;
    } else throw new Error("bad proof node");
  }
  throw new Error("proof ended early");
}

export async function checkAt(blockHash: Hex, address: Address, slots: Hex[]): Promise<{ number: bigint; values: bigint[] }> {
  const raw = (await client.request({ method: "eth_getBlockByHash", params: [blockHash, false] })) as Record<string, Hex>;
  const { hash, fields } = headerHash(raw);
  if (hash !== blockHash.toLowerCase()) throw new Error(`header hash ${hash} != ${blockHash} (fields ${fields.join(",")})`);
  const number = hexToBigInt(raw.number);
  const p = (await client.request({ method: "eth_getProof", params: [address, slots, numberToHex(number)] })) as {
    accountProof: Hex[]; storageHash: Hex; codeHash: Hex; nonce: Hex; balance: Hex; storageProof: { key: Hex; value: Hex; proof: Hex[] }[];
  };
  const acct = verifyProof(raw.stateRoot, address, p.accountProof);
  if (!acct) throw new Error("account absent");
  const [nonce, balance, storageRoot, codeHash] = fromRlp(acct) as Hex[];
  if (storageRoot.toLowerCase() !== p.storageHash.toLowerCase() || codeHash.toLowerCase() !== p.codeHash.toLowerCase()) throw new Error("account fields differ");
  void nonce; void balance;
  const values = p.storageProof.map((s, j) => {
    const v = verifyProof(storageRoot, pad(slots[j], { size: 32 }), s.proof);
    const val = v === null ? 0n : hexToBigInt(fromRlp(v) as Hex || "0x0");
    if (val !== hexToBigInt(s.value)) throw new Error(`slot ${slots[j]}: proof ${val} vs value ${s.value}`);
    return val;
  });
  return { number, values };
}

async function main() {
  const head = await client.getBlockNumber();
  const n = BigInt(process.env.BLOCK ?? head - 20n);
  const b = await client.getBlock({ blockNumber: n });
  const raw = (await client.request({ method: "eth_getBlockByNumber", params: [numberToHex(n), false] })) as Record<string, Hex>;
  console.log("header fields", headerHash(raw).fields.join(","));
  // Router stats slot of the team account (TSLA bucket 1, regular) and the registry's client array length.
  const statsKey = keccak256(("0x" + [26144n, 0xb5667f1c68badfc54ce5eacc60eacb89473ec37cn, 0x322f0929c4625ed5bad873c95208d54e1c003b2dn, 1n, 0n].map((x) => x.toString(16).padStart(64, "0")).join("")) as Hex);
  const statsSlot = keccak256(("0x" + statsKey.slice(2) + (4n).toString(16).padStart(64, "0")) as Hex);
  const r1 = await checkAt(b.hash!, ROUTER_V3, [statsSlot, toHex(hexToBigInt(statsSlot) + 1n)]);
  const clientsSlot = keccak256(("0x" + (26144n).toString(16).padStart(64, "0") + (hexToBigInt("0xa03d7693f2b3746b2d03f163c788147b71aa82854399a21fdf4de143ba778300") + 5n).toString(16).padStart(64, "0")) as Hex);
  const r2 = await checkAt(b.hash!, REPUTATION, [clientsSlot]);
  console.log(JSON.stringify({ block: n.toString(), hash: b.hash, statsWord0: toHex(r1.values[0]), sumCost: r1.values[1].toString(), clients: r2.values[0].toString() }));
  console.log("ZK_ANCHOR_OK");
}
if (process.argv[1]?.endsWith("zkanchor.ts")) main().catch((e) => { console.error(e); process.exit(1); });

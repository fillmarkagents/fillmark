// Checks a published zkVM record proof and prints the record it proves.
// Usage: RPC=<robinhood archive url> L1_RPC=<ethereum url> BASE_RPC=<base url> tsx test/zkverify.ts <proof.json>
// 1. SP1's Groth16 verifier on Base (v6.1.0, SP1 6.10 key) accepts the proof for the program key
//    below, and refuses it with one byte of the record changed.
// 2. The committed block is a Robinhood Chain block confirmed on Ethereum: the assertion named in the
//    file was confirmed with that block hash, and the rollup still holds it as confirmed.
// 3. The committed contracts are Fillmark's router v3, the ERC-8004 registries and the Kernel ECDSA
//    validator, with the code and registry implementations the program was written for, and the
//    asset list is every token FillmarkFeeds registered up to that block.
// Without 2 and 3 a proof only says the record follows from some state with that block hash.
// It also reports what FillmarkRecordVerifier on Base keeps for the agent. That contract makes 1 and 2
// and the pinned values of 3 on chain; for the asset list it relies on retire() (zk/README.md).
import { readFileSync } from "node:fs";
import { createPublicClient, getAddress, hexToBigInt, http, keccak256, parseAbi, type Address, type Hex } from "viem";
import { base, mainnet } from "viem/chains";
import { ECDSA_VALIDATOR, IDENTITY, REPUTATION, ROUTER_V3 } from "../src/config";
import { assetsComplete } from "./zkassets";

export const SP1_VERIFIER: Address = "0xb69f2584CBcFf99a58C4e7002E8b89Af54a6f4e2";
const VERIFIER_HASH = "0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696";
export const PROGRAM_VKEY = "0x0067d4d97ef0fdbbb0d9c37a2b6ae7b46de18d717892c2db539cce8046476b48";

export const PINNED: Record<string, string> = {
  routerCodeHash: "0x5ecb6f0345b3fc54cf491cb68e5f91d6aff328ea346752f8857da4c73dbecdaa",
  registryImpl: "0x16e0FA7f7C56B9a767E34B192B51f921BE31dA34",
  identityImpl: "0x7274e874CA62410a93Bd8bf61c69d8045E399c02",
  validatorCodeHash: "0x2f8b585e669feb673b21af5666d38b5a9ef3c361cf29a48299240fa97c890708",
};
export const RECORD_VERIFIER: Address = "0x8142A4E2E5f4c12BbeC2D4355FF11f10c4AA9457";
const ROLLUP: Address = "0x23A19d23e89166adedbDcB432518AB01e4272D94";
const rollupAbi = parseAbi([
  "struct AssertionNode { uint64 firstChildBlock; uint64 secondChildBlock; uint64 createdAtBlock; bool isFirstChild; uint8 status; bytes32 configHash; }",
  "function getAssertion(bytes32) view returns (AssertionNode)",
  "event AssertionConfirmed(bytes32 indexed assertionHash, bytes32 blockHash, bytes32 sendRoot)",
]);
const confirmedEvent = rollupAbi.find((x) => x.type === "event" && x.name === "AssertionConfirmed")!;
const recordAbi = parseAbi(["function isValid(uint256) view returns (bool)"]);
// recordOf returns the stored record as the same 33 words the journal holds.
const recordOfAbi = parseAbi(["function recordOf(uint256) view returns (bytes32[33])"]);

const abi = parseAbi([
  "function VERIFIER_HASH() pure returns (bytes32)",
  "function VERSION() pure returns (string)",
  "function verifyProof(bytes32 programVKey, bytes publicValues, bytes proofBytes) view",
]);

// The journal: abi.encode of the record, one 32-byte word per field (zk/core/src/lib.rs).
const TOTALS = ["fills", "feedbackFails", "notional", "sumCost", "hasWorst", "worst"];
const FIELDS = [
  "version", "agentId", "blockHash", "blockNumber", "timestamp", "router", "routerCodeHash", "registry", "registryImpl",
  "identity", "identityImpl", "validator", "validatorCodeHash", "assetsDigest", "identityOwner", "agentWallet",
  "clients", "routerClients", ...TOTALS.map((t) => `all.${t}`), "ownAccounts", ...TOTALS.map((t) => `own.${t}`), "realized", "held",
];
const ADDRESSES = new Set(["router", "registry", "registryImpl", "identity", "identityImpl", "validator", "identityOwner", "agentWallet"]);
const HASHES = new Set(["blockHash", "routerCodeHash", "validatorCodeHash", "assetsDigest"]);
const SIGNED = new Set(["all.sumCost", "all.worst", "own.sumCost", "own.worst", "realized"]);

export function decodeJournal(pv: Hex): Record<string, string> {
  const words = (pv.length - 2) / 64;
  if (words !== FIELDS.length) throw new Error(`journal has ${words} words, expected ${FIELDS.length}`);
  const out: Record<string, string> = {};
  FIELDS.forEach((f, i) => {
    const w = ("0x" + pv.slice(2 + i * 64, 2 + (i + 1) * 64)) as Hex;
    const v = hexToBigInt(w);
    out[f] = ADDRESSES.has(f) ? getAddress("0x" + w.slice(26)) : HASHES.has(f) ? w : (SIGNED.has(f) && v >= 1n << 255n ? v - (1n << 256n) : v).toString();
  });
  if (out.version !== "1") throw new Error(`journal version ${out.version}`);
  return out;
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("usage: tsx test/zkverify.ts <proof.json>");
  const p = JSON.parse(readFileSync(file, "utf8")) as { vkey: Hex; publicValues: Hex; proof: Hex; anchor?: { assertion: Hex; l1ConfirmBlock: string } };
  if (p.vkey !== PROGRAM_VKEY) throw new Error(`proof is for program ${p.vkey}, not ${PROGRAM_VKEY}`);
  const record = decodeJournal(p.publicValues);

  // 1. The proof on Base.
  const c = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC) });
  const code = await c.getCode({ address: SP1_VERIFIER });
  const [hash, version] = await Promise.all([
    c.readContract({ address: SP1_VERIFIER, abi, functionName: "VERIFIER_HASH" }),
    c.readContract({ address: SP1_VERIFIER, abi, functionName: "VERSION" }),
  ]);
  if (hash !== VERIFIER_HASH || version !== "v6.1.0") throw new Error(`verifier is ${version} with key hash ${hash}`);
  const block = await c.getBlockNumber();
  await c.readContract({ address: SP1_VERIFIER, abi, functionName: "verifyProof", args: [p.vkey, p.publicValues, p.proof], blockNumber: block });
  const last = parseInt(p.publicValues.slice(-2), 16) ^ 1;
  const changed = (p.publicValues.slice(0, -2) + last.toString(16).padStart(2, "0")) as Hex;
  const refused = await c
    .readContract({ address: SP1_VERIFIER, abi, functionName: "verifyProof", args: [p.vkey, changed, p.proof], blockNumber: block })
    .then(() => false, () => true);
  if (!refused) throw new Error("the verifier accepted a changed record");

  // 2. The block, confirmed on Ethereum.
  if (!p.anchor) throw new Error("the proof file names no confirmed assertion");
  const l1 = createPublicClient({ chain: mainnet, transport: http(process.env.L1_RPC) });
  const rh = createPublicClient({ transport: http(process.env.RPC) });
  const at = BigInt(p.anchor.l1ConfirmBlock);
  const [ev] = await l1.getLogs({ address: ROLLUP, event: confirmedEvent, args: { assertionHash: p.anchor.assertion }, fromBlock: at, toBlock: at });
  if (!ev || ev.args.blockHash !== record.blockHash) throw new Error(`assertion ${p.anchor.assertion} was not confirmed with block hash ${record.blockHash}`);
  // The outbox's root for a send root is overwritten by later assertions with the same send root,
  // so the lasting fact is the assertion's own status (2, Confirmed) in the rollup.
  const node = await l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "getAssertion", args: [p.anchor.assertion] });
  if (node.status !== 2) throw new Error(`assertion ${p.anchor.assertion} has status ${node.status} in the rollup`);
  const rhBlock = await rh.getBlock({ blockNumber: BigInt(record.blockNumber) });
  if (rhBlock.hash !== record.blockHash || rhBlock.timestamp.toString() !== record.timestamp) throw new Error("block number or time does not match the committed block hash");

  // 3. The contracts and the asset list.
  const want: Record<string, Address> = { router: ROUTER_V3, registry: REPUTATION, identity: IDENTITY, validator: ECDSA_VALIDATOR };
  for (const [k, a] of Object.entries(want)) if (record[k] !== getAddress(a)) throw new Error(`${k} is ${record[k]}, not ${a}`);
  // The code the program's slot layout was written for. A registry upgrade needs a fresh review.
  for (const [k, v] of Object.entries(PINNED)) if (record[k].toLowerCase() !== v.toLowerCase()) throw new Error(`${k} is ${record[k]}, not ${v}`);
  const digest = await assetsComplete(BigInt(record.blockNumber));
  if (digest !== record.assetsDigest) throw new Error(`asset digest ${record.assetsDigest} is not FillmarkFeeds' list ${digest}`);

  // 4. What FillmarkRecordVerifier on Base keeps for the agent.
  const kept = await c.readContract({ address: RECORD_VERIFIER, abi: recordOfAbi, functionName: "recordOf", args: [BigInt(record.agentId)], blockNumber: block });
  const keptJournal = ("0x" + kept.map((w) => w.slice(2)).join("")) as Hex;
  const keptBlock = hexToBigInt(kept[3]);
  let onBase: string;
  if (keptBlock === 0n) onBase = "not submitted";
  else if (keptBlock.toString() === record.blockNumber) {
    if (keptJournal.toLowerCase() !== p.publicValues.toLowerCase()) throw new Error("the Base verifier keeps a different record at this block");
    const valid = await c.readContract({ address: RECORD_VERIFIER, abi: recordAbi, functionName: "isValid", args: [BigInt(record.agentId)], blockNumber: block });
    onBase = valid ? "this record, valid" : "this record, retired";
  } else onBase = `a record at block ${keptBlock}`;

  console.log(JSON.stringify({ verifier: SP1_VERIFIER, version, verifierCodeHash: keccak256(code!), baseBlock: block.toString(), assertion: p.anchor.assertion, l1ConfirmBlock: p.anchor.l1ConfirmBlock, recordVerifier: RECORD_VERIFIER, onBase, record }, null, 1));
  console.log("ZK_PROOF_VERIFIED_ON_BASE");
}
if (process.argv[1]?.endsWith("zkverify.ts")) main().catch((e) => { console.error(String(e instanceof Error ? e.message : e).replace(/https?:\/\/\S+/g, "<rpc>")); process.exit(1); });

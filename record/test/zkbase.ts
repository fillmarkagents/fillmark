// Builds the fixture for test/RecordVerifier.t.sol from live chains: the published proof, the
// AssertionCreated fields of the assertion that confirmed its block, the Ethereum header a recent
// Base block held with the rollup storage proof of that assertion's node, a later Base block
// whose L1Block has moved on, and for retire() the proof's Robinhood Chain header with
// FillmarkFeeds' proof for the last listed token, plus the same for a later confirmed assertion
// and for a pending one.
// Usage: L1_RPC=<ethereum> BASE_RPC=<base> RPC=<robinhood> tsx test/zkbase.ts <proof.json> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import {
  concat, createPublicClient, encodeAbiParameters, http, keccak256, numberToHex, parseAbi, stringToHex, toHex, toRlp,
  type Address, type Hex, type PublicClient,
} from "viem";
import { ASSETS, ECDSA_VALIDATOR, IDENTITY, REPUTATION, ROUTER_V3 } from "../src/config";
import { FEEDS, assetsComplete } from "./zkassets";
import { PINNED, PROGRAM_VKEY, SP1_VERIFIER, decodeJournal } from "./zkverify";
import { headerRlp } from "./zkwitness";

export const ROLLUP: Address = "0x23A19d23e89166adedbDcB432518AB01e4272D94";
export const ASSERTIONS_SLOT = 117n;
const L1_BLOCK: Address = "0x4200000000000000000000000000000000000015";
const LATER = 60n; // Base blocks, two minutes

const mk = (url: string) => createPublicClient({ transport: http(url, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) }) as PublicClient;
const l1 = mk(process.env.L1_RPC!);
const base = mk(process.env.BASE_RPC!);
const rh = mk(process.env.RPC ?? "https://rpc.mainnet.chain.robinhood.com");

const rollupAbi = parseAbi([
  "struct GlobalState { bytes32[2] bytes32Vals; uint64[2] u64Vals; }",
  "struct AssertionState { GlobalState globalState; uint8 machineStatus; bytes32 endHistoryRoot; }",
  "struct ConfigData { bytes32 wasmModuleRoot; uint256 requiredStake; address challengeManager; uint64 confirmPeriodBlocks; uint64 nextInboxPosition; }",
  "struct BeforeStateData { bytes32 prevPrevAssertionHash; bytes32 sequencerBatchAcc; ConfigData configData; }",
  "struct AssertionInputs { BeforeStateData beforeStateData; AssertionState beforeState; AssertionState afterState; }",
  "event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, AssertionInputs assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)",
]);
const created = rollupAbi.find((x) => x.type === "event" && x.name === "AssertionCreated")!;
const l1BlockAbi = parseAbi(["function number() view returns (uint64)", "function hash() view returns (bytes32)"]);
const word = (a: Hex, t: "address" | "bytes32", n: bigint) => keccak256(encodeAbiParameters([{ type: t }, { type: "uint256" }], [a, n]));

// Minimal big-endian bytes, as RLP wants integers.
const int = (h: string): Hex => {
  const v = BigInt(h);
  if (v === 0n) return "0x";
  const s = v.toString(16);
  return `0x${s.length % 2 ? "0" + s : s}`;
};

// An Ethereum header's RLP, from debug_getRawHeader when the node has it, else from its fields.
export async function rawHeader(n: bigint): Promise<Hex> {
  const b = (await l1.request({ method: "eth_getBlockByNumber", params: [numberToHex(n), false] })) as Record<string, string>;
  let raw = (await l1.request({ method: "debug_getRawHeader" as "eth_chainId", params: [numberToHex(n)] as never }).catch(() => null)) as Hex | null;
  if (!raw || keccak256(raw) !== b.hash) {
    const f: Hex[] = [
      b.parentHash, b.sha3Uncles, b.miner, b.stateRoot, b.transactionsRoot, b.receiptsRoot, b.logsBloom,
      int(b.difficulty), int(b.number), int(b.gasLimit), int(b.gasUsed), int(b.timestamp), b.extraData, b.mixHash, b.nonce,
    ] as Hex[];
    const opt: [string, boolean][] = [["baseFeePerGas", true], ["withdrawalsRoot", false], ["blobGasUsed", true], ["excessBlobGas", true], ["parentBeaconBlockRoot", false], ["requestsHash", false]];
    for (const [k, isInt] of opt) {
      if (b[k] === undefined) break;
      f.push(isInt ? int(b[k]) : (b[k] as Hex));
    }
    raw = toRlp(f);
  }
  if (keccak256(raw) !== b.hash) throw new Error(`header ${n} does not hash to ${b.hash}`);
  return raw;
}

type Created = {
  blockNumber: bigint;
  args: {
    parentAssertionHash: Hex; afterInboxBatchAcc: Hex;
    assertion: { afterState: { globalState: { bytes32Vals: readonly Hex[]; u64Vals: readonly bigint[] }; machineStatus: number; endHistoryRoot: Hex } };
  };
};

// The AssertionCreated fields the verifier rebuilds the assertion hash from, checked against it.
export async function assertionFields(assertion: Hex, blockHash: Hex, confirmedAt: bigint) {
  let ev: Created | undefined;
  for (let to = confirmedAt; to > confirmedAt - 200_000n && !ev; to -= 10_000n) {
    [ev] = (await l1.getLogs({ address: ROLLUP, event: created as never, args: { assertionHash: assertion } as never, fromBlock: to - 9_999n, toBlock: to })) as unknown as Created[];
  }
  if (!ev) throw new Error(`no AssertionCreated for ${assertion}`);
  const s = ev.args.assertion.afterState;
  const f = {
    parentAssertionHash: ev.args.parentAssertionHash, sendRoot: s.globalState.bytes32Vals[1],
    inboxPosition: Number(s.globalState.u64Vals[0]), positionInMessage: Number(s.globalState.u64Vals[1]),
    machineStatus: s.machineStatus, endHistoryRoot: s.endHistoryRoot, inboxAcc: ev.args.afterInboxBatchAcc,
  };
  if (s.globalState.bytes32Vals[0] !== blockHash) throw new Error("assertion does not end at the block hash");
  if (!s.globalState.u64Vals.every((v) => v <= BigInt(Number.MAX_SAFE_INTEGER))) throw new Error("inbox position too large for JSON");
  const state = keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
    [blockHash, f.sendRoot, BigInt(f.inboxPosition), BigInt(f.positionInMessage), f.machineStatus, f.endHistoryRoot],
  ));
  if (keccak256(concat([f.parentAssertionHash, state, f.inboxAcc])) !== assertion) throw new Error("rebuilt assertion hash differs");
  return f;
}

// The rollup proofs of an assertion's node at an Ethereum block, with the status it must have
// (1 Pending, 2 Confirmed).
export async function nodeProof(assertion: Hex, l1Block: bigint, status = 2n) {
  const gp = await l1.getProof({ address: ROLLUP, storageKeys: [word(assertion, "bytes32", ASSERTIONS_SLOT)], blockNumber: l1Block });
  if (((gp.storageProof[0].value >> 200n) & 0xffn) !== status) throw new Error(`assertion ${assertion} does not have status ${status} at ${l1Block}`);
  return { accountProof: gp.accountProof, storageProof: gp.storageProof[0].proof };
}

// For retire(): a Robinhood Chain header by hash and Feeds' entry for a token at that block.
async function feedsAt(blockHash: Hex, token: Address) {
  const raw = (await rh.request({ method: "eth_getBlockByHash", params: [blockHash, false] })) as Record<string, Hex>;
  const rhHeader = headerRlp(raw);
  const fp = await rh.getProof({ address: FEEDS, storageKeys: [word(token, "address", 0n)], blockNumber: BigInt(raw.number) });
  if (fp.storageProof[0].value === 0n) throw new Error(`Feeds has no entry for ${token} at ${raw.number}`);
  return { rhBlock: Number(BigInt(raw.number)), rhHeader, feedsAccountProof: fp.accountProof, feedsStorageProof: fp.storageProof[0].proof };
}

// Another assertion around Ethereum block n: the newest confirmed one, or the newest created one
// (still pending, as confirmation takes about 6.4 days), with everything retire() needs.
async function another(n: bigint, kind: "confirmed" | "pending", token: Address) {
  const event = kind === "confirmed"
    ? parseAbi(["event AssertionConfirmed(bytes32 indexed assertionHash, bytes32 blockHash, bytes32 sendRoot)"])[0]
    : created;
  const logs = (await l1.getLogs({ address: ROLLUP, event: event as never, fromBlock: n - 2_000n, toBlock: n })) as unknown as
    { blockNumber: bigint; args: { assertionHash: Hex; blockHash?: Hex; assertion?: Created["args"]["assertion"] } }[];
  const last = logs[logs.length - 1];
  if (!last) throw new Error(`no ${kind} assertion in the 2,000 Ethereum blocks before ${n}`);
  const hash = last.args.assertionHash;
  const blockHash = kind === "confirmed" ? last.args.blockHash! : last.args.assertion!.afterState.globalState.bytes32Vals[0];
  return {
    assertion: hash, ...(await assertionFields(hash, blockHash, last.blockNumber)),
    ...(await nodeProof(hash, n, kind === "confirmed" ? 2n : 1n)), ...(await feedsAt(blockHash, token)),
  };
}

const assetBytes = (list: { ticker: string; token: Address }[]): Hex =>
  concat(list.flatMap((a) => [toHex(Buffer.byteLength(a.ticker), { size: 1 }), stringToHex(a.ticker), a.token]));

async function main() {
  const [file, out] = process.argv.slice(2);
  if (!file || !out) throw new Error("usage: tsx test/zkbase.ts <proof.json> <out.json>");
  const p = JSON.parse(readFileSync(file, "utf8")) as { vkey: Hex; publicValues: Hex; proof: Hex; anchor: { assertion: Hex; l1ConfirmBlock: string } };
  if (p.vkey !== PROGRAM_VKEY) throw new Error(`proof is for ${p.vkey}`);
  const record = decodeJournal(p.publicValues);
  const fields = await assertionFields(p.anchor.assertion, record.blockHash as Hex, BigInt(p.anchor.l1ConfirmBlock));

  // A Base block two minutes ago, the Ethereum header it held, and the node proof there.
  const baseBlock = (await base.getBlockNumber()) - LATER;
  const laterBaseBlock = baseBlock + LATER;
  const [n, held, laterHash] = await Promise.all([
    base.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "number", blockNumber: baseBlock }),
    base.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "hash", blockNumber: baseBlock }),
    base.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "hash", blockNumber: laterBaseBlock }),
  ]);
  if (laterHash === held) throw new Error("L1Block did not move between the two Base blocks");
  const l1Header = await rawHeader(n);
  if (keccak256(l1Header) !== held) throw new Error("header is not the one Base held");
  const node = await nodeProof(p.anchor.assertion, n);
  const last = ASSETS[ASSETS.length - 1];
  const later = await another(n, "confirmed", last.token);
  if (later.rhBlock <= Number(record.blockNumber)) throw new Error("the newest confirmed block is not after the proof's");
  const pending = await another(n, "pending", last.token);

  // retire(): the proof's Robinhood Chain header, and Feeds' entry for the last listed token.
  const digest = await assetsComplete(BigInt(record.blockNumber));
  if (keccak256(assetBytes(ASSETS)) !== digest) throw new Error("asset bytes do not hash to the digest");
  const routerFeeds = await rh.readContract({ address: ROUTER_V3, abi: parseAbi(["function feeds() view returns (address)"]), functionName: "feeds" });
  if (routerFeeds.toLowerCase() !== FEEDS.toLowerCase()) throw new Error(`router v3 reads feeds ${routerFeeds}`);
  const own = await feedsAt(record.blockHash as Hex, last.token);
  if (own.rhBlock !== Number(record.blockNumber)) throw new Error("Robinhood header is not the proof's block");

  const fixture = {
    baseBlock: Number(baseBlock), laterBaseBlock: Number(laterBaseBlock), l1Block: Number(n),
    sp1Verifier: SP1_VERIFIER, programVKey: PROGRAM_VKEY, rollup: ROLLUP, feeds: FEEDS,
    pinned: {
      router: ROUTER_V3, routerCodeHash: PINNED.routerCodeHash, registry: REPUTATION, registryImpl: PINNED.registryImpl,
      identity: IDENTITY, identityImpl: PINNED.identityImpl, validator: ECDSA_VALIDATOR, validatorCodeHash: PINNED.validatorCodeHash, assetsDigest: digest,
    },
    assertion: p.anchor.assertion, l1Header, ...fields, ...node,
    publicValues: p.publicValues, proof: p.proof,
    assets: assetBytes(ASSETS), assetsButLast: assetBytes(ASSETS.slice(0, -1)), lastToken: last.token,
    rhHeader: own.rhHeader, feedsAccountProof: own.feedsAccountProof, feedsStorageProof: own.feedsStorageProof,
    later, pending,
  };
  writeFileSync(out, JSON.stringify(fixture, null, 1) + "\n");
  console.log(JSON.stringify({
    baseBlock: fixture.baseBlock, laterBaseBlock: fixture.laterBaseBlock, l1Block: fixture.l1Block, assertion: fixture.assertion,
    assets: ASSETS.length, assetsDigest: digest, lastToken: `${last.ticker} ${last.token}`, rollupProof: [node.accountProof.length, node.storageProof.length],
    later: `${later.assertion} block ${later.rhBlock}`, pending: `${pending.assertion} block ${pending.rhBlock}`,
  }));
  console.log("ZK_BASE_FIXTURE_OK");
}
if (process.argv[1]?.endsWith("zkbase.ts")) main().catch((e) => { console.error(e); process.exit(1); });

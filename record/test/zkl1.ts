// Run with Ethereum, Base and archive Robinhood Chain RPCs: the newest Robinhood Chain block
// Ethereum has confirmed (the zkVM record's anchor), storage proven at it, how far back the
// archive serves proofs, and the rollup facts the docs state.
import { createPublicClient, getAddress, hexToBigInt, http, keccak256, numberToHex, parseAbi, toHex, type Address, type Hex, type PublicClient } from "viem";
import { REPUTATION, ROUTER_V3 } from "../src/config";
import { checkAt } from "./zkanchor";

const mk = (url: string) => createPublicClient({ transport: http(url, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) }) as PublicClient;
const l1 = mk(process.env.L1_RPC!);
const base = mk(process.env.BASE_RPC!);
const rh = mk(process.env.RPC!);

const ROLLUP: Address = "0x23A19d23e89166adedbDcB432518AB01e4272D94";
const BASE_L1BLOCK: Address = "0x4200000000000000000000000000000000000015";
const FIRST_V3_FILL_BLOCK = 121809430n;
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const rollupAbi = parseAbi([
  "function latestConfirmed() view returns (bytes32)",
  "function confirmPeriodBlocks() view returns (uint64)",
  "function validatorWhitelistDisabled() view returns (bool)",
  "function getValidators() view returns (address[])",
  "function baseStake() view returns (uint256)",
  "function stakeToken() view returns (address)",
  "function outbox() view returns (address)",
  "function challengeGracePeriodBlocks() view returns (uint64)",
  "function validatorAfkBlocks() view returns (uint64)",
  "event AssertionConfirmed(bytes32 indexed assertionHash, bytes32 blockHash, bytes32 sendRoot)",
]);
const outboxAbi = parseAbi(["function roots(bytes32) view returns (bytes32)"]);
const ownerAbi = parseAbi(["function owner() view returns (address)", "function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"]);
const l1BlockAbi = parseAbi(["function number() view returns (uint64)", "function hash() view returns (bytes32)", "function timestamp() view returns (uint64)"]);

const opt = async <T>(p: Promise<T>): Promise<T | string> => p.catch((e) => `n/a (${String(e?.shortMessage ?? e).slice(0, 80)})`);
const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const addrAt = async (c: PublicClient, a: Address, slot: Hex) => getAddress(toHex(hexToBigInt((await c.getStorageAt({ address: a, slot })) ?? "0x0"), { size: 20 }));

async function ownerFacts(c: PublicClient, a: Address) {
  const code = await c.getCode({ address: a });
  const owner = await opt(c.readContract({ address: a, abi: ownerAbi, functionName: "owner" }));
  const threshold = await opt(c.readContract({ address: a, abi: ownerAbi, functionName: "getThreshold" }));
  const owners = await opt(c.readContract({ address: a, abi: ownerAbi, functionName: "getOwners" }));
  return { address: a, code: code ? code.length / 2 - 1 : 0, owner, threshold, owners };
}

async function main() {
  const out: Record<string, unknown> = {};
  const [l1Id, baseId, rhId] = await Promise.all([l1.getChainId(), base.getChainId(), rh.getChainId()]);
  if (l1Id !== 1 || baseId !== 8453 || rhId !== 4663) throw new Error(`chain ids ${l1Id} ${baseId} ${rhId}`);

  // 1. The newest confirmed assertion and the Robinhood Chain block it fixes.
  const l1Head = await l1.getBlockNumber();
  const confirmed = await l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "latestConfirmed" });
  let ev: { blockHash: Hex; sendRoot: Hex; l1Block: bigint } | null = null;
  for (let to = l1Head; to > l1Head - 200_000n && !ev; to -= 5_000n) {
    const logs = await l1.getLogs({ address: ROLLUP, event: rollupAbi[9], args: { assertionHash: confirmed }, fromBlock: to - 4_999n, toBlock: to });
    if (logs.length) ev = { blockHash: logs[0].args.blockHash!, sendRoot: logs[0].args.sendRoot!, l1Block: logs[0].blockNumber };
  }
  if (!ev) throw new Error("AssertionConfirmed for latestConfirmed not found");
  const outbox = await l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "outbox" });
  const root = await l1.readContract({ address: outbox, abi: outboxAbi, functionName: "roots", args: [ev.sendRoot] });
  if (root !== ev.blockHash) throw new Error("Outbox root differs from the assertion's block hash");
  const anchor = await rh.getBlock({ blockHash: ev.blockHash });
  const rhHead = await rh.getBlock();
  const ageSec = Number(rhHead.timestamp - anchor.timestamp);
  out.anchor = { assertion: confirmed, l1ConfirmBlock: ev.l1Block, robinhoodBlock: anchor.number, blockHash: ev.blockHash, robinhoodHead: rhHead.number, ageHours: +(ageSec / 3600).toFixed(1), firstV3FillCovered: anchor.number! >= FIRST_V3_FILL_BLOCK };

  // 2. Storage proven at the anchor: router v3 stats of the team account and the registry's clients.
  const statsKey = keccak256(("0x" + [26144n, 0xb5667f1c68badfc54ce5eacc60eacb89473ec37cn, 0x322f0929c4625ed5bad873c95208d54e1c003b2dn, 1n, 0n].map((x) => x.toString(16).padStart(64, "0")).join("")) as Hex);
  const statsSlot = keccak256(("0x" + statsKey.slice(2) + (4n).toString(16).padStart(64, "0")) as Hex);
  const r1 = await checkAt(ev.blockHash, ROUTER_V3, [statsSlot]);
  const clientsSlot = keccak256(("0x" + (26144n).toString(16).padStart(64, "0") + (hexToBigInt("0xa03d7693f2b3746b2d03f163c788147b71aa82854399a21fdf4de143ba778300") + 5n).toString(16).padStart(64, "0")) as Hex);
  const r2 = await checkAt(ev.blockHash, REPUTATION, [clientsSlot]);
  out.anchorProof = { teamTslaB1Fills: Number(r1.values[0] & 0xffffffffn), clients: r2.values[0] };

  // 3. How far back the archive serves eth_getProof.
  const depth: Record<string, string> = {};
  for (const days of [7, 10, 14, 21, 30]) {
    const n = rhHead.number! - BigInt(Math.round((days * 86400) / 0.134));
    depth[`${days}d`] = await rh
      .request({ method: "eth_getProof", params: [ROUTER_V3, [statsSlot], numberToHex(n)] })
      .then(() => "ok")
      .catch((e) => `no (${String(e?.shortMessage ?? e).slice(0, 60)})`);
  }
  out.archive = depth;

  // 4. Rollup facts for the docs.
  out.rollup = {
    implementation: await addrAt(l1, ROLLUP, IMPL_SLOT),
    proxyAdmin: await ownerFacts(l1, await addrAt(l1, ROLLUP, ADMIN_SLOT)),
    confirmPeriodBlocks: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "confirmPeriodBlocks" })),
    challengeGracePeriodBlocks: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "challengeGracePeriodBlocks" })),
    validatorAfkBlocks: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "validatorAfkBlocks" })),
    whitelistDisabled: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "validatorWhitelistDisabled" })),
    validators: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "getValidators" })),
    baseStake: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "baseStake" })),
    stakeToken: await opt(l1.readContract({ address: ROLLUP, abi: rollupAbi, functionName: "stakeToken" })),
  };
  const pa = out.rollup as { proxyAdmin: { owner: unknown } };
  if (typeof pa.proxyAdmin.owner === "string" && pa.proxyAdmin.owner.startsWith("0x")) (out.rollup as Record<string, unknown>).proxyAdminOwner = await ownerFacts(l1, pa.proxyAdmin.owner as Address);

  // 5. Base: L1Block follows Ethereum.
  const [n, h] = await Promise.all([base.readContract({ address: BASE_L1BLOCK, abi: l1BlockAbi, functionName: "number" }), base.readContract({ address: BASE_L1BLOCK, abi: l1BlockAbi, functionName: "hash" })]);
  const l1b = await l1.getBlock({ blockNumber: n });
  out.base = { l1BlockNumber: n, l1BlockHashMatchesEthereum: l1b.hash === h, behindL1Head: l1Head - n };

  console.log(show(out));
  console.log("ZK_L1_OK");
}
main().catch((e) => { console.error(e); process.exit(1); });

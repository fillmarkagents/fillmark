// Replay of FillmarkRouterV3.execute on chain state read through a View: the router's checks
// in its order, with its errors, mirroring src/FillmarkRouterV3.sol; the swap is Uniswap v3
// math (./v3math), and the two token transfers run as calls on the same state. Not modelled:
// gas (the router forwards fixed gas to its payment and feedback calls) and tokens whose
// balance does not grow by exactly the amount sent.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { CHAIN_ID, ROUTER_V3 } from "../config";
import { routerV3Abi } from "../routerV3Abi";
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, mulDiv, simulateSwap, type TickSource } from "./v3math";
import { viewAt, type View } from "./view";

export type Intent = {
  agentId: bigint;
  account: Address;
  installId: bigint;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minOut: bigint;
  sqrtPriceLimitX96: bigint;
  nonce: bigint;
  deadline: bigint;
};

export type Session = "Closed" | "Extended" | "Regular";
export type Prices = { nav: bigint; spot: bigint; fill: bigint; shortfall: bigint; premium: bigint; impact: bigint; cost: bigint };
export type Check = { name: string; pass: boolean; detail?: string };
export type Replay = {
  timestamp: bigint;
  ok: boolean;
  agentId?: bigint;
  account?: Address;
  pool?: Address;
  fillId?: Hex;
  error?: string; // the router's custom error; "Error:<reason>" for a pool revert, "Panic:<code>" for a Solidity panic; "TransferFailed" when the account cannot pay the pool
  checks: Check[];
  amountOut?: bigint;
  usdgAmount?: bigint;
  stockAmount?: bigint;
  fillFee?: bigint;
  stock?: Address;
  buy?: boolean;
  sqrtPriceX96?: bigint;
  sqrtPriceAfter?: bigint;
  stockDecimals?: number;
  tickAfter?: number;
  twapTick?: number;
  roundId?: bigint;
  answer?: bigint;
  updatedAt?: bigint;
  session?: Session;
  prices?: Prices;
};

const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function tickBitmap(int16) view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);
const feedsAbi = parseAbi([
  "struct Source { address feed; uint32 maxAge; bool crypto; bool multiplierInFeed; uint8 decimals; uint8 session; }",
  "function sourceOf(address token, uint256 t) view returns (Source)",
]);
const aggAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
const tokenAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function oraclePaused() view returns (bool)",
  "function effectiveAt() view returns (uint256)",
  "function uiMultiplier() view returns (uint256)",
]);
const identityAbi = parseAbi(["function getAgentWallet(uint256 agentId) view returns (address)"]);
const accountAbi = parseAbi(["function isModuleInstalled(uint256 moduleTypeId, address module, bytes additionalContext) view returns (bool)"]);
const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const MAX_INT256 = (1n << 255n) - 1n;

const SESSIONS: Session[] = ["Closed", "Extended", "Regular"];
const SELL_GRACE = 7n * 86400n;
const MIN_NOTIONAL = 10_000_000n;

const lt = (a: Address, b: Address) => BigInt(a) < BigInt(b);
const scale = (decimals: number) => 10n ** BigInt(decimals + 2);
export const navValueOf = (amount: bigint, price: bigint, decimals: number) => mulDiv(amount, price, scale(decimals));
export const navValueCeil = (amount: bigint, price: bigint, decimals: number) => {
  const d = scale(decimals);
  return (amount * price) / d + ((amount * price) % d > 0n ? 1n : 0n);
};
export function spotPrice(sqrtPriceX96: bigint, stockIsToken0: boolean, decimals: number): bigint {
  const e = BigInt(decimals + 2);
  if (stockIsToken0) return mulDiv(mulDiv(sqrtPriceX96, sqrtPriceX96, 1n << 96n), 10n ** e, 1n << 96n);
  return mulDiv(mulDiv(1n << 192n, 10n ** (e / 2n), sqrtPriceX96), 10n ** (e - e / 2n), sqrtPriceX96);
}
// Solidity int division truncates toward zero, like bigint division.
const diff = (a: bigint, b: bigint) => ((a - b) * 1_000_000n) / b;
export function pricesOf(f: { answer: bigint; sqrtPriceX96: bigint; stock: Address; usdg: Address; stockDecimals: number; usdgAmount: bigint; stockAmount: bigint; buy: boolean }): Prices {
  const nav = f.answer;
  const spot = spotPrice(f.sqrtPriceX96, lt(f.stock, f.usdg), f.stockDecimals);
  const fill = mulDiv(f.usdgAmount, scale(f.stockDecimals), f.stockAmount);
  const sign = f.buy ? 1n : -1n;
  const navValue = navValueOf(f.stockAmount, nav, f.stockDecimals);
  return { nav, spot, fill, shortfall: sign * diff(fill, nav), premium: sign * diff(spot, nav), impact: sign * diff(fill, spot), cost: sign * (f.usdgAmount - navValue) };
}

type Ctx = { view: View; cache: Map<string, Promise<Hex>> };

/// A read the chain answered with a revert. Any other error (the node, the network) is not
/// an answer and is never turned into a router error.
export class Reverted extends Error {}

async function read<T>(c: Ctx, address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const key = `${address.toLowerCase()}:${data}`;
  if (!c.cache.has(key)) {
    c.cache.set(key, c.view.call({ to: address, data }).then((r) => {
      if (!r.ok) throw new Reverted(`${functionName} reverted on ${address}`);
      return r.data;
    }));
  }
  return decodeFunctionResult({ abi, functionName, data: await c.cache.get(key)! } as never) as T;
}

// Starts a read the replay will likely need, so reads that do not depend on each other
// travel together. Its result, or its revert, waits in the cache for the real read.
function warm(c: Ctx, address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) {
  read(c, address, abi, functionName, args).catch(() => undefined);
}

function tickSource(c: Ctx, pool: Address): TickSource {
  const words = new Map<number, Promise<bigint>>();
  const nets = new Map<number, Promise<bigint>>();
  return {
    word: (pos) => {
      if (!words.has(pos)) words.set(pos, read<bigint>(c, pool, poolAbi, "tickBitmap", [pos]));
      return words.get(pos)!;
    },
    liquidityNet: (tick) => {
      if (!nets.has(tick)) nets.set(tick, read<readonly [bigint, bigint]>(c, pool, poolAbi, "ticks", [tick]).then((t) => t[1]));
      return nets.get(tick)!;
    },
  };
}

// Mean tick over the window, rounded down: FillmarkRouterV3._twapTick.
export function meanTick(cum0: bigint, cum1: bigint, window: bigint): number {
  const delta = cum1 - cum0;
  let t = delta / window;
  if (delta < 0n && delta % window !== 0n) t--;
  return Number(t);
}

/// Replays `execute(intent)` at the end of `blockNumber`, as eth_call at that block sees it.
export async function replayAt(client: PublicClient, intent: Intent, from: Address, blockNumber: bigint, router: Address = ROUTER_V3): Promise<Replay> {
  return replayExecute(await viewAt(client, blockNumber), intent, from, router);
}

/// Replays `execute(intent)` sent by `from` on the state `view` reads. Returns the first
/// error the router would revert with, or the fill it would make.
export async function replayExecute(view: View, intent: Intent, from: Address, router: Address = ROUTER_V3): Promise<Replay> {
  const c: Ctx = { view, cache: new Map() };
  const checks: Check[] = [];
  const now = view.timestamp;
  const out: Replay = { timestamp: now, ok: false, checks };
  const fail = (error: string, name: string, detail?: string): Replay => {
    checks.push({ name, pass: false, detail });
    out.error = error;
    return out;
  };
  const pass = (name: string, detail?: string) => checks.push({ name, pass: true, detail });

  warm(c, router, routerV3Abi, "configs", [intent.account]);
  warm(c, router, routerV3Abi, "nonceUsed", [intent.account, intent.nonce]);
  for (const t of [intent.tokenIn, intent.tokenOut]) {
    warm(c, router, routerV3Abi, "isAllowed", [intent.account, t]);
    warm(c, router, routerV3Abi, "poolOf", [t]);
    warm(c, router, routerV3Abi, "positionOf", [intent.account, intent.agentId, t]);
    for (const f of ["decimals", "oraclePaused", "effectiveAt", "uiMultiplier"]) warm(c, t, tokenAbi, f);
    warm(c, t, tokenAbi, "balanceOf", [intent.account]);
  }
  warm(c, router, routerV3Abi, "bookOf", [intent.account, intent.agentId]);
  warm(c, router, routerV3Abi, "windowSpent", [intent.account]);
  const [usdg, feeds, identity, twapWindow, fillFeeBps, minCard] = await Promise.all([
    read<Address>(c, router, routerV3Abi, "usdg"),
    read<Address>(c, router, routerV3Abi, "feeds"),
    read<Address>(c, router, routerV3Abi, "identity"),
    read<number>(c, router, routerV3Abi, "twapWindow"),
    read<number>(c, router, routerV3Abi, "fillFeeBps"),
    read<bigint>(c, router, routerV3Abi, "minCardinality"),
  ]);
  warm(c, identity, identityAbi, "getAgentWallet", [intent.agentId]);
  for (const t of [intent.tokenIn, intent.tokenOut]) warm(c, feeds, feedsAbi, "sourceOf", [t, now]);
  const cfg = await read<readonly [bigint, Address, number, number, bigint, bigint, boolean, boolean, bigint, bigint]>(c, router, routerV3Abi, "configs", [intent.account]);
  const [agentId, wallet, maxSlipBps, , expiry, installId, installed, regularOnly, maxPerTrade, dailyLimit] = cfg;

  // _checkIntent
  if (!installed) return fail("NotInstalled", "installed");
  if (intent.installId !== installId) return fail("WrongInstall", "install id", `${intent.installId} vs ${installId}`);
  if (intent.agentId !== agentId) return fail("WrongAgent", "agent");
  if (now > intent.deadline) return fail("Expired", "deadline");
  if (from.toLowerCase() !== wallet.toLowerCase()) return fail("NotAgentWallet", "sender is the pinned agent wallet");
  if (await read<boolean>(c, router, routerV3Abi, "nonceUsed", [intent.account, intent.nonce])) return fail("NonceUsed", "nonce unused");
  const pinned = await read<Address>(c, identity, identityAbi, "getAgentWallet", [intent.agentId]);
  if (pinned.toLowerCase() !== wallet.toLowerCase()) return fail("WalletChanged", "agent wallet unchanged");
  pass("intent", "installed, agent, deadline, sender, nonce, wallet");

  // _prepare
  const buy = intent.tokenIn.toLowerCase() === usdg.toLowerCase();
  if (buy === (intent.tokenOut.toLowerCase() === usdg.toLowerCase())) return fail("BadPair", "one side is USDG");
  const stock = buy ? intent.tokenOut : intent.tokenIn;
  out.stock = stock;
  out.buy = buy;
  if (!(await read<boolean>(c, router, routerV3Abi, "isAllowed", [intent.account, stock]))) return fail("StockNotAllowed", "asset allowed by the client");
  if (now > expiry + (buy ? 0n : SELL_GRACE)) return fail("Expired", "permission expiry");
  const pc = await read<{ pool: Address; fee: number; capBps: number; twapCapBps: number; active: boolean }>(c, router, routerV3Abi, "poolOf", [stock]);
  if (!pc.active) return fail("NoPool", "official pool active");
  for (const f of ["liquidity", "tickSpacing"]) warm(c, pc.pool, poolAbi, f);
  warm(c, pc.pool, poolAbi, "observe", [[twapWindow, 0]]);
  const slot0 = await read<readonly [bigint, number, number, number, number, number, boolean]>(c, pc.pool, poolAbi, "slot0");
  if (BigInt(slot0[3]) < minCard) return fail("NoTwap", "pool keeps enough observations");
  let twapTick: number;
  try {
    const [cum] = await read<readonly [readonly bigint[], readonly bigint[]]>(c, pc.pool, poolAbi, "observe", [[twapWindow, 0]]);
    twapTick = meanTick(cum[0], cum[1], BigInt(twapWindow));
  } catch (e) {
    if (e instanceof Reverted) return fail("NoTwap", "pool TWAP readable");
    throw e;
  }
  out.twapTick = twapTick;
  out.sqrtPriceX96 = slot0[0];

  // _priced
  const src = await read<{ feed: Address; maxAge: number; crypto: boolean; multiplierInFeed: boolean; decimals: number; session: number }>(c, feeds, feedsAbi, "sourceOf", [stock, now]);
  if (src.feed === "0x0000000000000000000000000000000000000000") return fail("UnknownStock", "asset known to the feeds");
  warm(c, src.feed, aggAbi, "latestRoundData");
  warm(c, src.feed, aggAbi, "decimals");
  const session = SESSIONS[src.session];
  out.session = session;
  const [tokDec, usdgDec] = await Promise.all([read<number>(c, stock, tokenAbi, "decimals"), read<number>(c, usdg, tokenAbi, "decimals")]);
  if (tokDec !== src.decimals || usdgDec !== 6) return fail("DecimalsChanged", "token decimals unchanged");
  if (session === "Closed") return fail("MarketClosed", "market open");
  const [rd, feedDec] = await Promise.all([
    read<readonly [bigint, bigint, bigint, bigint, bigint]>(c, src.feed, aggAbi, "latestRoundData"),
    read<number>(c, src.feed, aggAbi, "decimals"),
  ]);
  const [roundId, answer, startedAt, updatedAt] = rd;
  if (answer <= 0n || feedDec !== 8) return fail("BadFeed", "feed answer valid");
  if (updatedAt > now || now - updatedAt > BigInt(src.maxAge)) return fail("StaleFeed", "feed answer fresh", `age ${now - updatedAt}s, max ${src.maxAge}s`);
  if (!src.crypto) {
    if (await read<boolean>(c, stock, tokenAbi, "oraclePaused")) return fail("OraclePaused", "stock oracle not paused");
    if (src.multiplierInFeed) {
      const eff = await read<bigint>(c, stock, tokenAbi, "effectiveAt");
      if (eff >= startedAt && eff <= now) return fail("MultiplierNotPriced", "multiplier priced in the feed");
    } else if ((await read<bigint>(c, stock, tokenAbi, "uiMultiplier")) !== 10n ** 18n) return fail("MultiplierNotPriced", "no pending multiplier");
  }
  if (regularOnly && session !== "Regular") return fail("RegularHoursOnly", "regular hours");
  Object.assign(out, { roundId, answer, updatedAt, stockDecimals: src.decimals });
  pass("price", `NAV ${answer}, ${now - updatedAt}s old, ${session}`);

  // InDebt, then _syncToken's effect on the agent's units
  const book = await read<{ debt: bigint }>(c, router, routerV3Abi, "bookOf", [intent.account, intent.agentId]);
  if (buy && book.debt !== 0n) return fail("InDebt", "no unpaid fee");
  const [lot, , , moved] = await read<readonly [{ qty: bigint; cost: bigint }, unknown, unknown, { qty: bigint; until: bigint }]>(c, router, routerV3Abi, "positionOf", [intent.account, intent.agentId, stock]);
  const stockBal = await read<bigint>(c, stock, tokenAbi, "balanceOf", [intent.account]);
  // _mature first drops units moved out whose hold has ended.
  const movedOut = moved.until !== 0n && moved.until <= now ? 0n : moved.qty;
  let lotQty = lot.qty;
  if (stockBal < lotQty) lotQty = stockBal;
  else if (stockBal > lotQty && movedOut !== 0n) lotQty += stockBal - lotQty < movedOut ? stockBal - lotQty : movedOut;
  if (!buy && intent.amountIn > lotQty) return fail("NotAgentUnits", "sells only units the agent bought", `${intent.amountIn} > ${lotQty}`);
  if (intent.amountIn > MAX_INT256) return fail("SafeCastOverflowedUintToInt", "amount fits an int256");

  // _swap: the pool computes the swap, then the callback checks the amount and the account pays
  const zeroForOne = lt(intent.tokenIn, intent.tokenOut);
  let limit = intent.sqrtPriceLimitX96;
  if (limit === 0n) limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  const [liquidity, spacing] = await Promise.all([read<bigint>(c, pc.pool, poolAbi, "liquidity"), read<number>(c, pc.pool, poolAbi, "tickSpacing")]);
  let sw: Awaited<ReturnType<typeof simulateSwap>>;
  try {
    sw = await simulateSwap({ sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, fee: pc.fee, tickSpacing: spacing }, tickSource(c, pc.pool), zeroForOne, intent.amountIn, limit);
  } catch (e) {
    const reason = (e as Error).message;
    if (["SPL", "AS", "LS", "LA"].includes(reason)) return fail(`Error:${reason}`, "pool accepts the swap");
    throw e;
  }
  // The pool sends the output first, then calls back; the callback checks the amount, then the
  // account pays through executeFromExecutor. Each transfer runs as a call on the same state.
  const transfer = (token: Address, from: Address, to: Address, amount: bigint) =>
    view.call({ from, to: token, data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [to, amount] }) });
  if (sw.amountOut > 0n) {
    // v3-core's TransferHelper (ABI v1 decode): no data, or a first word that is not zero.
    const r = await transfer(intent.tokenOut, pc.pool, intent.account, sw.amountOut);
    if (!r.ok || (r.data !== "0x" && (r.data.length < 66 || BigInt(r.data.slice(0, 66)) === 0n))) return fail("Error:TF", "pool can send the output");
  }
  if (sw.amountIn !== intent.amountIn) return fail("PartialFill", "whole input swapped");
  // Anything but a clean "true" (a revert, an EOA's empty answer) means the router is not an executor.
  const mod = await view.call({ to: intent.account, data: encodeFunctionData({ abi: accountAbi, functionName: "isModuleInstalled", args: [2n, router, "0x"] }) });
  if (!mod.ok || mod.data.length !== 66 || BigInt(mod.data) !== 1n) return fail("TransferFailed", "the router is an executor of the account");
  // The callback decodes the token's answer with ABI v2: no data or true pays; false is
  // PaymentFailed; a revert or any other word reverts with the account's own error or none.
  const paid = await transfer(intent.tokenIn, intent.account, pc.pool, intent.amountIn);
  if (paid.ok && paid.data.length >= 66 && BigInt(paid.data.slice(0, 66)) === 0n) return fail("PaymentFailed", "the token answers true");
  if (!paid.ok || (paid.data !== "0x" && (paid.data.length < 66 || BigInt(paid.data.slice(0, 66)) !== 1n))) return fail("TransferFailed", "account pays the pool");
  const amountOut = sw.amountOut;
  out.amountOut = amountOut;
  out.sqrtPriceAfter = sw.sqrtPriceX96;
  out.tickAfter = sw.tick;
  if (amountOut < intent.minOut) return fail("TooLittleOut", "at least minOut");
  const usdgAmount = buy ? intent.amountIn : amountOut;
  const stockAmount = buy ? amountOut : intent.amountIn;
  Object.assign(out, { usdgAmount, stockAmount });
  pass("swap", `${intent.amountIn} in, ${amountOut} out`);

  // _checkPath
  let cap = maxSlipBps > fillFeeBps ? BigInt(maxSlipBps - fillFeeBps) : 0n;
  if (BigInt(pc.capBps) < cap) cap = BigInt(pc.capBps);
  const twapCap = BigInt(pc.twapCapBps) < cap ? BigInt(pc.twapCapBps) : cap;
  const stock0 = lt(stock, usdg);
  const spot = spotPrice(sw.sqrtPriceX96, stock0, src.decimals);
  const fee = BigInt(pc.fee);
  if (buy ? spot * 1_000_000n * 10_000n > answer * (10_000n + cap) * (1_000_000n - fee) : spot * (1_000_000n - fee) * 10_000n < answer * (10_000n - cap) * 1_000_000n) {
    return fail("PriceOutOfRange", "pool price after the swap within the NAV bound", `cap ${cap} bps`);
  }
  const up = stock0 ? BigInt(sw.tick - twapTick) : BigInt(twapTick - sw.tick);
  if (buy ? up > twapCap : -up > twapCap) return fail("PriceOutOfRange", "pool tick within the TWAP bound", `${up} ticks, cap ${twapCap}`);
  pass("path", `NAV bound ${cap} bps, TWAP bound ${twapCap} ticks`);

  // _settleFill
  const fillFee = (usdgAmount * BigInt(fillFeeBps)) / 10_000n;
  out.fillFee = fillFee;
  const navValue = navValueOf(stockAmount, answer, src.decimals);
  if (buy ? (usdgAmount + fillFee) * 10_000n > navValue * (10_000n + BigInt(maxSlipBps)) : (usdgAmount - fillFee) * 10_000n < navValue * (10_000n - BigInt(maxSlipBps))) {
    return fail("WorseThanNav", "fill within the client's limit", `${maxSlipBps} bps`);
  }
  if (usdgAmount < MIN_NOTIONAL && (buy || stockAmount !== lotQty)) return fail("TooSmall", "at least 10 USDG");
  if ((buy ? usdgAmount : usdgAmount > navValue ? usdgAmount : navValue) > maxPerTrade) return fail("OverTradeLimit", "within the per-trade limit", `limit ${maxPerTrade}`);
  if (buy) {
    const spent = await read<bigint>(c, router, routerV3Abi, "windowSpent", [intent.account]);
    if (spent + usdgAmount + fillFee > dailyLimit) return fail("OverDailyLimit", "within the 24-hour limit", `${spent} spent of ${dailyLimit}`);
  }
  if (fillFee !== 0n) {
    const usdgBal = await read<bigint>(c, usdg, tokenAbi, "balanceOf", [intent.account]);
    // A buy has already paid amountIn; a sale has received amountOut.
    const after = buy ? usdgBal - intent.amountIn : usdgBal + amountOut;
    if (after < fillFee) return fail("PaymentFailed", "account pays the fill fee");
  }
  pass("limits", `client limit ${maxSlipBps} bps, per trade ${maxPerTrade}, 24 h ${dailyLimit}`);
  // _tally divides by the USDG amount: a whole-lot sale that brings no USDG reverts.
  if (usdgAmount === 0n) return fail("Panic:18", "the fill brings some USDG");

  Object.assign(out, {
    agentId: intent.agentId,
    account: intent.account,
    pool: pc.pool,
    fillId: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }], [BigInt(CHAIN_ID), router, intent.account, intent.nonce])),
  });
  out.prices = pricesOf({ answer, sqrtPriceX96: slot0[0], stock, usdg, stockDecimals: src.decimals, usdgAmount, stockAmount, buy });
  out.ok = true;
  return out;
}

/// The Filled event's arguments, as viem decodes them.
export type FilledArgs = { account?: Address; agentId?: bigint; stock?: Address; pool?: Address; fillId?: Hex; fill: Record<string, unknown>; prices: Record<string, bigint> };

/// Every field of a Filled event the replay also computes that differs from it; empty when the
/// replay gives the same fill.
export function fillDifferences(r: Replay, f: FilledArgs): string[] {
  if (!r.ok) return [`replay ends with ${r.error}`];
  const lower = (a: unknown) => (typeof a === "string" ? a.toLowerCase() : a);
  const pairs: [string, unknown, unknown][] = [
    ["account", lower(r.account), lower(f.account)], ["agentId", r.agentId, f.agentId], ["pool", lower(r.pool), lower(f.pool)], ["fillId", lower(r.fillId), lower(f.fillId)],
    ["fill.account", lower(r.account), lower(f.fill.account)], ["fill.agentId", r.agentId, f.fill.agentId], ["stockDecimals", r.stockDecimals, f.fill.stockDecimals],
    ["usdgAmount", r.usdgAmount, f.fill.usdgAmount], ["stockAmount", r.stockAmount, f.fill.stockAmount], ["fillFee", r.fillFee, f.fill.fillFee],
    ["buy", r.buy, f.fill.buy], ["stock", r.stock?.toLowerCase(), String(f.fill.stock).toLowerCase()],
    ["sqrtPriceX96", r.sqrtPriceX96, f.fill.sqrtPriceX96], ["sqrtPriceAfter", r.sqrtPriceAfter, f.fill.sqrtPriceAfter], ["twapTick", r.twapTick, f.fill.twapTick],
    ["roundId", r.roundId, f.fill.roundId], ["answer", r.answer, f.fill.answer], ["updatedAt", r.updatedAt, f.fill.updatedAt],
    ["session", r.session, SESSIONS[Number(f.fill.session)]],
    ...(["nav", "spot", "fill", "shortfall", "premium", "impact", "cost"] as const).map((k): [string, unknown, unknown] => [k, r.prices?.[k], f.prices[k]]),
  ];
  return pairs.filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k}: replay ${a}, event ${b}`);
}

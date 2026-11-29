// A Uniswap v3 pool kept in memory from a point in chain history: swaps (exact input or exact
// output) and liquidity changes as UniswapV3Pool runs them, without fees owed to positions or
// oracle writes, which change no amount. Ticks are read from the chain at the starting point and
// changed in memory by mints and burns.
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import {
  MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK, getAmount0Delta, getAmount1Delta, getSqrtRatioAtTick, getTickAtSqrtRatio, mulDiv, mulDivUp,
  nextFromAmount0RoundingUp, nextFromAmount1RoundingDown, nextInitializedTickWithinOneWord, type TickSource,
} from "./v3math";
import type { Log, View } from "./view";

export const poolEventsAbi = parseAbi([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  "event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
  "event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
]);
const readAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function tickBitmap(int16) view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
]);

export type PoolEvent =
  | { kind: "Swap"; amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; liquidity: bigint; tick: number; sender: Address; recipient: Address }
  | { kind: "Mint"; tickLower: number; tickUpper: number; amount: bigint; amount0: bigint; amount1: bigint; owner: Address; sender: Address }
  | { kind: "Burn"; tickLower: number; tickUpper: number; amount: bigint; amount0: bigint; amount1: bigint; owner: Address };

/// The Swap, Mint or Burn a pool log carries; null for any other log.
export function decodePoolEvent(l: Pick<Log, "topics" | "data">): PoolEvent | null {
  let d: { eventName: string; args: Record<string, unknown> };
  try {
    d = decodeEventLog({ abi: poolEventsAbi, data: l.data, topics: l.topics as never }) as never;
  } catch {
    return null;
  }
  const a = d.args as never as Record<string, never>;
  if (d.eventName === "Swap") return { kind: "Swap", amount0: a.amount0, amount1: a.amount1, sqrtPriceX96: a.sqrtPriceX96, liquidity: a.liquidity, tick: Number(a.tick), sender: a.sender, recipient: a.recipient };
  if (d.eventName === "Mint") return { kind: "Mint", tickLower: Number(a.tickLower), tickUpper: Number(a.tickUpper), amount: a.amount, amount0: a.amount0, amount1: a.amount1, owner: a.owner, sender: a.sender };
  return { kind: "Burn", tickLower: Number(a.tickLower), tickUpper: Number(a.tickUpper), amount: a.amount, amount0: a.amount0, amount1: a.amount1, owner: a.owner };
}

type Base = { word(pos: number): Promise<bigint>; tick(t: number): Promise<{ gross: bigint; net: bigint }> };

/// The pool itself would revert (UniswapV3Pool's AS, SPL, LS, LA, LO, or a math overflow). Any
/// other error, such as a failed read of the chain, is not the pool's answer and is passed on.
export class PoolReverted extends Error {}
const MATH = new Set(["price underflow", "mulDiv overflow", "mulDiv by zero", "sqrt price 0"]);
export const poolReverted = (e: unknown) => e instanceof PoolReverted || (e instanceof Error && MATH.has(e.message));

export type SwapResult = { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; tick: number; liquidity: bigint };

// SwapMath.computeSwapStep, exact input (remaining > 0) or exact output (remaining < 0).
function step(current: bigint, target: bigint, liquidity: bigint, remaining: bigint, feePips: number) {
  const fee = BigInt(feePips);
  const zeroForOne = current >= target;
  const exactIn = remaining >= 0n;
  let amountIn = 0n;
  let amountOut = 0n;
  let next: bigint;
  if (exactIn) {
    const lessFee = mulDiv(remaining, 1_000_000n - fee, 1_000_000n);
    amountIn = zeroForOne ? getAmount0Delta(target, current, liquidity, true) : getAmount1Delta(current, target, liquidity, true);
    next = lessFee >= amountIn ? target : zeroForOne ? nextFromAmount0RoundingUp(current, liquidity, lessFee, true) : nextFromAmount1RoundingDown(current, liquidity, lessFee, true);
  } else {
    amountOut = zeroForOne ? getAmount1Delta(target, current, liquidity, false) : getAmount0Delta(current, target, liquidity, false);
    next = -remaining >= amountOut ? target : zeroForOne ? nextFromAmount1RoundingDown(current, liquidity, -remaining, false) : nextFromAmount0RoundingUp(current, liquidity, -remaining, false);
  }
  const max = target === next;
  if (zeroForOne) {
    amountIn = max && exactIn ? amountIn : getAmount0Delta(next, current, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount1Delta(next, current, liquidity, false);
  } else {
    amountIn = max && exactIn ? amountIn : getAmount1Delta(current, next, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount0Delta(current, next, liquidity, false);
  }
  if (!exactIn && amountOut > -remaining) amountOut = -remaining;
  const feeAmount = exactIn && next !== target ? remaining - amountIn : mulDivUp(amountIn, fee, 1_000_000n - fee);
  return { next, amountIn, amountOut, feeAmount };
}

export class MemoryPool {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  readonly fee: number;
  readonly tickSpacing: number;
  private base: Base;
  private flips = new Map<number, Set<number>>(); // word -> bits toggled since the start
  private deltas = new Map<number, { gross: bigint; net: bigint }>();

  private constructor(s: { sqrtPriceX96: bigint; tick: number; liquidity: bigint; fee: number; tickSpacing: number }, base: Base) {
    this.sqrtPriceX96 = s.sqrtPriceX96;
    this.tick = s.tick;
    this.liquidity = s.liquidity;
    this.fee = s.fee;
    this.tickSpacing = s.tickSpacing;
    this.base = base;
  }

  /// The pool as `view` reads it.
  static async at(view: View, pool: Address): Promise<MemoryPool> {
    const read = async <T>(functionName: "slot0" | "liquidity" | "fee" | "tickSpacing" | "tickBitmap" | "ticks", args: unknown[] = []): Promise<T> => {
      const r = await view.call({ to: pool, data: encodeFunctionData({ abi: readAbi, functionName, args } as never) });
      if (!r.ok) throw new Error(`pool ${pool} ${functionName} reverted`);
      return decodeFunctionResult({ abi: readAbi, functionName, data: r.data } as never) as T;
    };
    const words = new Map<number, Promise<bigint>>();
    const ticks = new Map<number, Promise<{ gross: bigint; net: bigint }>>();
    const base: Base = {
      word: (pos) => {
        if (!words.has(pos)) words.set(pos, read<bigint>("tickBitmap", [pos]));
        return words.get(pos)!;
      },
      tick: (t) => {
        if (!ticks.has(t)) ticks.set(t, read<readonly [bigint, bigint]>("ticks", [t]).then((x) => ({ gross: x[0], net: x[1] })));
        return ticks.get(t)!;
      },
    };
    const [slot0, liquidity, fee, tickSpacing] = await Promise.all([
      read<readonly [bigint, number]>("slot0"), read<bigint>("liquidity"), read<number>("fee"), read<number>("tickSpacing"),
    ]);
    return new MemoryPool({ sqrtPriceX96: slot0[0], tick: Number(slot0[1]), liquidity, fee: Number(fee), tickSpacing: Number(tickSpacing) }, base);
  }

  clone(): MemoryPool {
    const p = new MemoryPool(this, this.base);
    for (const [w, bits] of this.flips) p.flips.set(w, new Set(bits));
    for (const [t, d] of this.deltas) p.deltas.set(t, { ...d });
    return p;
  }

  private source(): TickSource {
    return {
      word: async (pos) => {
        let w = await this.base.word(pos);
        for (const bit of this.flips.get(pos) ?? []) w ^= 1n << BigInt(bit);
        return w;
      },
      liquidityNet: async (t) => (await this.base.tick(t)).net + (this.deltas.get(t)?.net ?? 0n),
    };
  }

  // Tick.update and TickBitmap.flipTick for one side of a position.
  private async updateTick(t: number, delta: bigint, upper: boolean) {
    const b = await this.base.tick(t);
    const d = this.deltas.get(t) ?? { gross: 0n, net: 0n };
    const before = b.gross + d.gross;
    const after = before + delta;
    if (after < 0n) throw new PoolReverted("LS");
    if (after > (1n << 128n) - 1n) throw new PoolReverted("LO");
    d.gross += delta;
    d.net += upper ? -delta : delta;
    this.deltas.set(t, d);
    if ((after === 0n) !== (before === 0n)) {
      const c = t / this.tickSpacing;
      const word = c >> 8;
      const bit = ((c % 256) + 256) % 256;
      const bits = this.flips.get(word) ?? new Set<number>();
      if (bits.has(bit)) bits.delete(bit);
      else bits.add(bit);
      this.flips.set(word, bits);
    }
  }

  /// UniswapV3Pool._modifyPosition: a mint adds liquidity, a burn removes it. Returns the token
  /// amounts the pool takes (rounded up) or owes (rounded down), as its Mint and Burn events log them.
  async modify(tickLower: number, tickUpper: number, delta: bigint): Promise<{ amount0: bigint; amount1: bigint }> {
    const up = delta > 0n;
    const l = up ? delta : -delta;
    const [lo, hi] = [getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper)];
    let amount0 = 0n;
    let amount1 = 0n;
    if (this.tick < tickLower) amount0 = getAmount0Delta(lo, hi, l, up);
    else if (this.tick < tickUpper) {
      amount0 = getAmount0Delta(this.sqrtPriceX96, hi, l, up);
      amount1 = getAmount1Delta(lo, this.sqrtPriceX96, l, up);
    } else amount1 = getAmount1Delta(lo, hi, l, up);
    if (delta === 0n) return { amount0, amount1 };
    // Both ticks are checked before either changes, so a refused change leaves the pool as it was.
    for (const t of [tickLower, tickUpper]) {
      const after = (await this.base.tick(t)).gross + (this.deltas.get(t)?.gross ?? 0n) + delta;
      if (after < 0n) throw new PoolReverted("LS");
      if (after > (1n << 128n) - 1n) throw new PoolReverted("LO");
    }
    if (this.tick >= tickLower && this.tick < tickUpper && this.liquidity + delta < 0n) throw new PoolReverted("LS");
    await this.updateTick(tickLower, delta, false);
    await this.updateTick(tickUpper, delta, true);
    if (this.tick >= tickLower && this.tick < tickUpper) this.liquidity += delta;
    return { amount0, amount1 };
  }

  /// UniswapV3Pool.swap: `amountSpecified` > 0 for an exact input, < 0 for an exact output.
  async swap(zeroForOne: boolean, amountSpecified: bigint, sqrtPriceLimitX96?: bigint): Promise<SwapResult> {
    if (amountSpecified === 0n) throw new PoolReverted("AS");
    const limit = sqrtPriceLimitX96 === undefined || sqrtPriceLimitX96 === 0n ? (zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n) : sqrtPriceLimitX96;
    if (zeroForOne ? !(limit < this.sqrtPriceX96 && limit > MIN_SQRT_RATIO) : !(limit > this.sqrtPriceX96 && limit < MAX_SQRT_RATIO)) throw new PoolReverted("SPL");
    const exactInput = amountSpecified > 0n;
    const src = this.source();
    let remaining = amountSpecified;
    let calculated = 0n;
    let sqrtP = this.sqrtPriceX96;
    let tick = this.tick;
    let liquidity = this.liquidity;
    while (remaining !== 0n && sqrtP !== limit) {
      const start = sqrtP;
      let [tickNext, initialized] = await nextInitializedTickWithinOneWord(src, tick, this.tickSpacing, zeroForOne);
      if (tickNext < MIN_TICK) tickNext = MIN_TICK;
      else if (tickNext > MAX_TICK) tickNext = MAX_TICK;
      const sqrtNext = getSqrtRatioAtTick(tickNext);
      const target = (zeroForOne ? sqrtNext < limit : sqrtNext > limit) ? limit : sqrtNext;
      const s = step(sqrtP, target, liquidity, remaining, this.fee);
      sqrtP = s.next;
      if (exactInput) {
        remaining -= s.amountIn + s.feeAmount;
        calculated -= s.amountOut;
      } else {
        remaining += s.amountOut;
        calculated += s.amountIn + s.feeAmount;
      }
      if (sqrtP === sqrtNext) {
        if (initialized) {
          let net = await src.liquidityNet(tickNext);
          if (zeroForOne) net = -net;
          liquidity += net;
          if (liquidity < 0n) throw new PoolReverted("LS");
          if (liquidity >= 1n << 128n) throw new PoolReverted("LA");
        }
        tick = zeroForOne ? tickNext - 1 : tickNext;
      } else if (sqrtP !== start) {
        tick = getTickAtSqrtRatio(sqrtP);
      }
    }
    this.sqrtPriceX96 = sqrtP;
    this.tick = tick;
    this.liquidity = liquidity;
    const [amount0, amount1] = zeroForOne === exactInput ? [amountSpecified - remaining, calculated] : [calculated, amountSpecified - remaining];
    return { amount0, amount1, sqrtPriceX96: sqrtP, tick, liquidity };
  }
}

export type SwapMode = { zeroForOne: boolean; amountSpecified: bigint; sqrtPriceLimitX96?: bigint };

const sameSwap = (r: SwapResult, e: Extract<PoolEvent, { kind: "Swap" }>) =>
  r.amount0 === e.amount0 && r.amount1 === e.amount1 && r.sqrtPriceX96 === e.sqrtPriceX96 && r.tick === e.tick && r.liquidity === e.liquidity;

/// Applies a Swap event to `pool` and returns the swap that gives it back exactly: its exact
/// input, its exact output, or a price limit at the price it stopped at. Null, with `pool`
/// unchanged, when none of them does.
export async function applySwapEvent(pool: MemoryPool, e: Extract<PoolEvent, { kind: "Swap" }>, known?: SwapMode): Promise<SwapMode | null> {
  const zeroForOne = e.amount0 > 0n || (e.amount0 === 0n && e.amount1 < 0n);
  const inAmount = zeroForOne ? e.amount0 : e.amount1;
  const outAmount = zeroForOne ? e.amount1 : e.amount0;
  const tries: SwapMode[] = known
    ? [known]
    : [
        { zeroForOne, amountSpecified: inAmount },
        ...(outAmount < 0n ? [{ zeroForOne, amountSpecified: outAmount }] : []),
        { zeroForOne, amountSpecified: inAmount, sqrtPriceLimitX96: e.sqrtPriceX96 },
      ];
  for (const m of tries) {
    if (m.amountSpecified === 0n) continue;
    const p = pool.clone();
    try {
      const r = await p.swap(m.zeroForOne, m.amountSpecified, m.sqrtPriceLimitX96);
      if (!sameSwap(r, e)) continue;
    } catch (err) {
      if (poolReverted(err)) continue;
      throw err;
    }
    await pool.swap(m.zeroForOne, m.amountSpecified, m.sqrtPriceLimitX96);
    return m;
  }
  return null;
}

/// Applies a Mint or Burn event to `pool`; true when the token amounts equal the event's.
export async function applyLiquidityEvent(pool: MemoryPool, e: Extract<PoolEvent, { kind: "Mint" | "Burn" }>): Promise<boolean> {
  const r = await pool.modify(e.tickLower, e.tickUpper, e.kind === "Mint" ? e.amount : -e.amount);
  return r.amount0 === e.amount0 && r.amount1 === e.amount1;
}

export type TapeEntry = { tx: Hex; logIndex: number; event: PoolEvent };

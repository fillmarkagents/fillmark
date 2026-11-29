// Uniswap v3 swap math, ported line for line from v3-core (TickMath, SqrtPriceMath,
// SwapMath, FullMath, TickBitmap) to bigint. Pure: every input comes from chain reads.

const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const MAX_U256 = (1n << 256n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (d === 0n) throw new Error("mulDiv by zero");
  const r = (a * b) / d;
  if (r > MAX_U256) throw new Error("mulDiv overflow");
  return r;
}

export function mulDivUp(a: bigint, b: bigint, d: bigint): bigint {
  const r = mulDiv(a, b, d);
  return (a * b) % d > 0n ? r + 1n : r;
}

const divUp = (a: bigint, b: bigint): bigint => a / b + (a % b > 0n ? 1n : 0n);

const RATIO_STEPS: [number, bigint][] = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

export function getSqrtRatioAtTick(tick: number): bigint {
  const absTick = Math.abs(tick);
  if (absTick > MAX_TICK) throw new Error("T");
  let ratio = (absTick & 0x1) !== 0 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, mul] of RATIO_STEPS) if ((absTick & bit) !== 0) ratio = (ratio * mul) >> 128n;
  if (tick > 0) ratio = MAX_U256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

// Exact inverse used by v3-core: the greatest tick whose sqrt ratio is <= sqrtPriceX96.
export function getTickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) throw new Error("R");
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (getSqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function getAmount0Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  let [lo, hi] = a > b ? [b, a] : [a, b];
  const n1 = liquidity << 96n;
  const n2 = hi - lo;
  if (lo <= 0n) throw new Error("sqrt price 0");
  return roundUp ? divUp(mulDivUp(n1, n2, hi), lo) : mulDiv(n1, n2, hi) / lo;
}

export function getAmount1Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  const [lo, hi] = a > b ? [b, a] : [a, b];
  return roundUp ? mulDivUp(liquidity, hi - lo, Q96) : mulDiv(liquidity, hi - lo, Q96);
}

export function nextFromAmount0RoundingUp(sqrtP: bigint, liquidity: bigint, amount: bigint, add: boolean): bigint {
  if (amount === 0n) return sqrtP;
  const n1 = liquidity << 96n;
  if (add) {
    const product = amount * sqrtP;
    if (product / amount === sqrtP && product <= MAX_U256) {
      const denominator = n1 + product;
      if (denominator >= n1 && denominator <= MAX_U256) return mulDivUp(n1, sqrtP, denominator);
    }
    return divUp(n1, n1 / sqrtP + amount);
  }
  const product = amount * sqrtP;
  if (product > MAX_U256 || n1 <= product) throw new Error("price underflow");
  return mulDivUp(n1, sqrtP, n1 - product);
}

export function nextFromAmount1RoundingDown(sqrtP: bigint, liquidity: bigint, amount: bigint, add: boolean): bigint {
  if (add) {
    const quotient = amount <= (1n << 160n) - 1n ? (amount << 96n) / liquidity : mulDiv(amount, Q96, liquidity);
    return sqrtP + quotient;
  }
  const quotient = amount <= (1n << 160n) - 1n ? divUp(amount << 96n, liquidity) : mulDivUp(amount, Q96, liquidity);
  if (sqrtP <= quotient) throw new Error("price underflow");
  return sqrtP - quotient;
}

function nextFromInput(sqrtP: bigint, liquidity: bigint, amountIn: bigint, zeroForOne: boolean): bigint {
  return zeroForOne ? nextFromAmount0RoundingUp(sqrtP, liquidity, amountIn, true) : nextFromAmount1RoundingDown(sqrtP, liquidity, amountIn, true);
}

// SwapMath.computeSwapStep for exact input (the router only swaps exact input).
export function computeSwapStep(current: bigint, target: bigint, liquidity: bigint, remaining: bigint, feePips: number) {
  const fee = BigInt(feePips);
  const zeroForOne = current >= target;
  const lessFee = mulDiv(remaining, 1_000_000n - fee, 1_000_000n);
  let amountIn = zeroForOne ? getAmount0Delta(target, current, liquidity, true) : getAmount1Delta(current, target, liquidity, true);
  const next = lessFee >= amountIn ? target : nextFromInput(current, liquidity, lessFee, zeroForOne);
  const max = target === next;
  let amountOut: bigint;
  if (zeroForOne) {
    if (!max) amountIn = getAmount0Delta(next, current, liquidity, true);
    amountOut = getAmount1Delta(next, current, liquidity, false);
  } else {
    if (!max) amountIn = getAmount1Delta(current, next, liquidity, true);
    amountOut = getAmount0Delta(current, next, liquidity, false);
  }
  const feeAmount = next !== target ? remaining - amountIn : mulDivUp(amountIn, fee, 1_000_000n - fee);
  return { next, amountIn, amountOut, feeAmount };
}

export type TickSource = {
  word(pos: number): Promise<bigint>; // tickBitmap(int16)
  liquidityNet(tick: number): Promise<bigint>; // ticks(int24).liquidityNet
};

const msb = (x: bigint): number => x.toString(2).length - 1;
const lsb = (x: bigint): number => {
  let i = 0;
  while (((x >> BigInt(i)) & 1n) === 0n) i++;
  return i;
};

export async function nextInitializedTickWithinOneWord(src: TickSource, tick: number, spacing: number, lte: boolean): Promise<[number, boolean]> {
  let compressed = Math.trunc(tick / spacing);
  if (tick < 0 && tick % spacing !== 0) compressed--;
  if (lte) {
    const wordPos = compressed >> 8;
    const bitPos = ((compressed % 256) + 256) % 256;
    const mask = (1n << BigInt(bitPos)) - 1n + (1n << BigInt(bitPos));
    const masked = (await src.word(wordPos)) & mask;
    const initialized = masked !== 0n;
    const next = initialized ? (compressed - (bitPos - msb(masked))) * spacing : (compressed - bitPos) * spacing;
    return [next, initialized];
  }
  const c1 = compressed + 1;
  const wordPos = c1 >> 8;
  const bitPos = ((c1 % 256) + 256) % 256;
  const mask = MAX_U256 ^ ((1n << BigInt(bitPos)) - 1n);
  const masked = (await src.word(wordPos)) & mask;
  const initialized = masked !== 0n;
  const next = initialized ? (c1 + (lsb(masked) - bitPos)) * spacing : (c1 + (255 - bitPos)) * spacing;
  return [next, initialized];
}

export type PoolState = { sqrtPriceX96: bigint; tick: number; liquidity: bigint; fee: number; tickSpacing: number };

// UniswapV3Pool.swap for an exact input, without fee growth (it does not change amounts).
export async function simulateSwap(pool: PoolState, src: TickSource, zeroForOne: boolean, amountIn: bigint, sqrtPriceLimitX96: bigint) {
  if (amountIn <= 0n) throw new Error("AS");
  if (zeroForOne ? !(sqrtPriceLimitX96 < pool.sqrtPriceX96 && sqrtPriceLimitX96 > MIN_SQRT_RATIO) : !(sqrtPriceLimitX96 > pool.sqrtPriceX96 && sqrtPriceLimitX96 < MAX_SQRT_RATIO)) throw new Error("SPL");
  let remaining = amountIn;
  let calculated = 0n;
  let sqrtP = pool.sqrtPriceX96;
  let tick = pool.tick;
  let liquidity = pool.liquidity;
  while (remaining !== 0n && sqrtP !== sqrtPriceLimitX96) {
    const start = sqrtP;
    let [tickNext, initialized] = await nextInitializedTickWithinOneWord(src, tick, pool.tickSpacing, zeroForOne);
    if (tickNext < MIN_TICK) tickNext = MIN_TICK;
    else if (tickNext > MAX_TICK) tickNext = MAX_TICK;
    const sqrtNext = getSqrtRatioAtTick(tickNext);
    const target = (zeroForOne ? sqrtNext < sqrtPriceLimitX96 : sqrtNext > sqrtPriceLimitX96) ? sqrtPriceLimitX96 : sqrtNext;
    const step = computeSwapStep(sqrtP, target, liquidity, remaining, pool.fee);
    sqrtP = step.next;
    remaining -= step.amountIn + step.feeAmount;
    calculated += step.amountOut;
    if (sqrtP === sqrtNext) {
      if (initialized) {
        let net = await src.liquidityNet(tickNext);
        if (zeroForOne) net = -net;
        liquidity += net;
        // LiquidityMath.addDelta: LS when liquidity would go below zero, LA above uint128.
        if (liquidity < 0n) throw new Error("LS");
        if (liquidity >= 1n << 128n) throw new Error("LA");
      }
      tick = zeroForOne ? tickNext - 1 : tickNext;
    } else if (sqrtP !== start) {
      tick = getTickAtSqrtRatio(sqrtP);
    }
  }
  return { amountIn: amountIn - remaining, amountOut: calculated, sqrtPriceX96: sqrtP, tick, liquidity };
}

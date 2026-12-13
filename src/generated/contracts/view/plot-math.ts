// Generated from packages/core/src/view/plot-math.ts in Onyx's monorepo (bun run agent:contracts): don't edit.
import type { ScaleKind } from "./plot-state"
/** The most items a frame holds (about 2–3 MB with every field). */
export const FRAME_MAX = 20_000

/** Is `n` a power of two (≥ 1)? */
export const isPow2 = (n: number) => Number.isInteger(n) && n >= 1 && (n & (n - 1)) === 0

/**
 * The sample rate for a scope of `count` items: the smallest power of two that brings it to at
 * most `max`. Given the rate in use, it's kept while the scope stays within a quarter past `max`
 * and above half of it, so a scope growing live doesn't refetch at every crossing.
 */
export function rateFor(count: number, prev: number | null = null, max = FRAME_MAX): number {
  if (prev !== null && isPow2(prev)) {
    const n = count / prev
    if (n <= max * 1.25 && (prev === 1 || n > max / 2)) return prev
  }
  let rate = 1
  while (count / rate > max) rate *= 2
  return rate
}

// ------------------------------------------------------------------------------------- the grid

/** Cells across a grid of level 0; each level doubles them, so levels nest exactly. */
export const GRID_N = 128
/** Bins of a lane's marginal over an axis's domain. */
export const MARGINAL_BINS = 256
/** A cell with at most this many items sends them (outliers are always real points). */
export const OUTLIER_N = 3
/** The most outliers a grid sends. */
export const OUTLIERS_MAX = 5000

/** Cells across at a level. */
export const cellsAt = (level: number) => GRID_N * 2 ** level

/** A value on an axis's scale: log₁₀ on a log scale (null when it isn't positive). */
export function transform(v: number | null | undefined, scale: ScaleKind): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null
  if (scale === "log") return v > 0 ? Math.log10(v) : null
  return v
}

/**
 * The bin of `u` among `n` across [lo, hi] (the last includes hi), or null outside it. The same
 * arithmetic as the SQL (onyx_private.plot_bin), in the same order.
 */
export function binOf(u: number | null, lo: number, hi: number, n: number): number | null {
  if (u === null || u < lo || u > hi) return null
  return Math.min(n - 1, Math.floor(((u - lo) / (hi - lo)) * n))
}

/** Keep boundaries fixed across pans. Sixteen base cells of slack let a
 * client merge up to sixteen neighbors without shifting the grouping phase. */
export function alignedGrid([lo, hi]: [number, number]): [number, number] {
  const step = 2 ** Math.ceil(Math.log2((hi - lo) / (GRID_N - 16)))
  const a = Math.floor(lo / (16 * step)) * 16 * step,
    b = a + step * GRID_N
  return Number.isFinite(a) && Number.isFinite(b) && a <= lo && b >= hi ? [a, b] : [lo, hi]
}

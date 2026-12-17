// Turning a raw popularity number into SourceRecord.rank.

/**
 * Per-mille percentile ranks, one per input value and in the same order.
 *
 * With the values sorted ascending, a value at position p out of n gets
 * floor(1000 * p / (n - 1)): 0 for the smallest, 1000 for the largest. Equal
 * values share the lowest of their positions, so they get the same rank. The
 * scale says where an entry stands inside its own collection, which keeps it
 * comparable with other collections whatever their raw numbers look like.
 * A lone value gets 0.
 */
export function permilleRanks(values: number[]): number[] {
  const n = values.length;
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const ranks = new Array<number>(n).fill(0);
  let position = 0;
  order.forEach((item, i) => {
    if (i > 0 && item.value !== order[i - 1]!.value) position = i;
    ranks[item.index] = n > 1 ? Math.floor((1000 * position) / (n - 1)) : 0;
  });
  return ranks;
}

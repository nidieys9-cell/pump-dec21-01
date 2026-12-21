// Offline comparison runner: node tools/sweep.ts <kitDir> [overridesJson]
// Prints full-window, first-half and second-half results for the default
// parameters and for each override object in the JSON array argument, so
// parameter choices can be checked for stability across halves of the dev
// window instead of fitting the whole window only.

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, simulate, sliceDataset } from './sim.ts';

const kitDir = process.argv[2];
if (!kitDir) {
  console.error('usage: node tools/sweep.ts <kitDir> [overridesJsonArray]');
  process.exit(2);
}
const overrides: Partial<Params>[] = process.argv[3] ? JSON.parse(process.argv[3]) : [{}];
const ds = loadDataset(kitDir);
const firstTime = ds.batches[0]!.events[0].block_time as number;
const lastBatch = ds.batches[ds.batches.length - 1]!;
const lastTime = lastBatch.events[lastBatch.events.length - 1].block_time as number;
const mid = firstTime + (lastTime - firstTime) / 2;
const quarter = (lastTime - firstTime) / 4;
const windows = {
  full: ds,
  h1: sliceDataset(ds, firstTime, mid),
  h2: sliceDataset(ds, mid, lastTime + 1),
  q1: sliceDataset(ds, firstTime, firstTime + quarter),
  q2: sliceDataset(ds, firstTime + quarter, mid),
  q3: sliceDataset(ds, mid, mid + quarter),
  q4: sliceDataset(ds, mid + quarter, lastTime + 1),
};
console.error(
  `dataset: ${ds.events} events, ${ds.batches.length} batches, ` +
    `${((lastTime - firstTime) / 3600).toFixed(1)}h`,
);

for (const over of overrides) {
  const params: Params = { ...DEFAULT_PARAMS, ...over };
  const parts: string[] = [];
  for (const [name, w] of Object.entries(windows)) {
    const r = simulate(w, createStrategy(params));
    parts.push(
      `${name} pnl=${r.netPnlSol.toFixed(4)} fills=${r.fills} rt=${r.roundTripCoins} ` +
        `rej=${r.rejected} dd=${r.maxDrawdown.toFixed(3)}`,
    );
  }
  console.log(`${JSON.stringify(over)}\n  ${parts.join('\n  ')}`);
}

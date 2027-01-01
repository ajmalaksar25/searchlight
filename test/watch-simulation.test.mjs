import { test } from "node:test";
import assert from "node:assert/strict";
import { clickFall } from "../dist/watchclicks.js";

// Repeat a year with the same seed. Each shock is a counterfactual for that week alone.
test("52-week simulation of watch alerts", (t) => {
  let seed = 37;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const sample = (mean) => {
    if (mean > 30) return Math.max(0, Math.round(mean + Math.sqrt(mean) * normal()));
    const end = Math.exp(-mean);
    let p = 1, n = 0;
    while ((p *= random()) > end) n++;
    return n;
  };
  const week = (clicks, pages) => {
    const volume = clicks * (1 + 0.08 * normal());
    const weights = Array.from({ length: pages }, () => 1 + 0.12 * normal());
    const total = weights.reduce((s, n) => s + n);
    const counts = weights.map((weight) => [17, 17, 17, 16, 15, 10, 8]
      .reduce((s, share) => s + sample(volume * weight / total * share / 100), 0));
    return [counts.reduce((s, n) => s + n), ...counts];
  };
  const runs = 52 * 10;
  for (const [size, pages] of [[15, 1], [50, 5], [200, 10], [2000, 30], [20000, 100]]) {
    const alarms = { steady: 0, growing: 0, declining: 0, holiday: 0, shifted: 0, drop: 0, halfLastYear: 0, missing: 0 };
    for (let trial = 0; trial < runs / 52; trial++) {
      const series = (trend, scale = 1) => Array.from({ length: 67 }, (_, i) => week(size * scale * trend ** (i - 40), pages));
      const old = series(1);
      const smaller = series(1, 0.5);
      const half = series(1, 0.5);
      for (const [scenario, trend] of [["steady", 1], ["growing", 1.005], ["declining", 0.995]]) {
        const history = series(trend);
        const open = new Map();
        for (let w = 15; w < 67; w++) {
          const fired = new Set();
          for (let p = 0; p <= pages; p++) {
            const current = history.slice(w - 15, w + 1).map((v) => v[p]);
            const year = old.slice(w - 10, w + 1).map((v) => v[p]);
            const prev = open.get(p);
            const change = clickFall(current, year, p === 0, prev);
            if (change?.bad && (!prev || (prev.level && 10 * change.count <= prev.level * 7))) {
              fired.add(scenario);
              open.set(p, { reference: change.reference, level: change.count });
            } else if (change && !change.bad) open.delete(p);
            if (scenario !== "steady") continue;
            current[15] = NaN;
            if (clickFall(current, year, p === 0)?.bad) fired.add("missing");
            current[15] = half[w][p];
            if (p === 0) {
              if (clickFall(current, year, true)?.bad) fired.add("drop");
              if (clickFall(current, smaller.slice(w - 10, w + 1).map((v) => v[0]), true)?.bad) fired.add("halfLastYear");
            }
            for (const [name, i] of [["holiday", 9], ["shifted", 8]]) {
              const seasonal = [...year];
              seasonal[i] = smaller[w][p];
              if (clickFall(current, seasonal, p === 0)?.bad) fired.add(name);
            }
          }
          for (const name of fired) alarms[name]++;
        }
      }
    }
    t.diagnostic(size + "/" + pages + " " + Object.entries(alarms).map(([name, n]) => name + " " + (100 * n / runs).toFixed(2) + "%").join(", "));
    assert.equal(alarms.missing, 0);
    assert.ok(Math.max(alarms.growing, alarms.declining) < runs * 0.05);
    if (size >= 50) assert.ok(alarms.steady < runs * 0.02);
    if (size >= 200) assert.ok(Math.max(alarms.holiday, alarms.shifted) < runs * 0.1);
    if (size >= 2000) assert.ok(Math.min(alarms.drop, alarms.halfLastYear) >= runs * 0.95);
  }
});

/**
 * What the client report is drawn with: every colour it needs from the client's one colour, and dots. One dot is one
 * visit (or a round number of them), so a baker can count the month instead of reading a chart.
 */
type Rgb = number[];

const WHITE: Rgb = [255, 255, 255];
const INK: Rgb = [22, 24, 29];
const rgb = (h: string): Rgb => {
  const s = h.length === 4 ? [...h.slice(1)].map((c) => c + c).join("") : h.slice(1);
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
};
const hex = (c: Rgb) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((v, i) => v + (b[i] - v) * t);
const light = (c: Rgb) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
export const contrast = (a: string, b: string) => ratio(rgb(a), rgb(b));

/** `c` moved towards `to` only as far as it must to stand out from `on`. */
function until(c: Rgb, to: Rgb, on: Rgb, want: number): Rgb {
  for (let t = 0; t < 1; t += 0.02) if (ratio(mix(c, to, t), on) >= want) return mix(c, to, t);
  return to;
}

export interface Palette {
  ground: string; // the opening and the closing
  on: string; // words and this period's dots on it
  soft: string; // quieter words on it
  was: string; // the period before, on it
  mark: string; // dots on white: more than before
  pale: string; // dots on white: as many as before
}

/** A yellow or a pastel keeps its colour and takes dark words; anything else takes white ones. */
export function palette(accent: string): Palette {
  const a = rgb(accent);
  const bright = ratio(a, WHITE) < 3;
  const ground = bright ? until(a, WHITE, INK, 7) : until(a, INK, WHITE, 5.2);
  const on = bright ? INK : WHITE;
  const mark = until(a, INK, WHITE, 4.6);
  const all = { ground, on, soft: until(mix(on, ground, 0.35), on, ground, 4.6), was: mix(ground, on, 0.4), mark, pale: mix(mark, WHITE, 0.62) };
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, hex(v)])) as unknown as Palette;
}

const NICE = [1, 10, 100, 1e3, 1e4, 1e5, 1e6].flatMap((k) => [k, 2 * k, 5 * k]);
/** How many visits one dot stands for, so that `max` takes at most `dots` dots. */
export const unitFor = (max: number, dots: number) => NICE.find((u) => max / u <= dots) ?? Math.ceil(max / dots);

const PITCH = 10;
const SIZE = 7.6;
type Spot = [number, number];
/** A line of no length with round ends is a dot, so any number of them is one short path. */
const path = (at: Spot[], cls: string, size = SIZE) =>
  at.length ? `<path class="${cls}" stroke-width="${size}" d="${at.map(([x, y]) => `M${x} ${y}h.01`).join("")}"/>` : "";

/** Days (or weeks, `wide` dots across) standing side by side on one line. What does not fill a dot is a smaller one. */
export function field(values: number[], o: { unit: number; rows: number; columns: number; wide: number; cls: string; label: string }): string {
  const gap = o.wide > 1 ? 4 : 0;
  const step = o.wide * PITCH + gap;
  const full: Spot[] = [], none: Spot[] = [];
  const part = new Map<string, Spot[]>();
  const spot = (i: number, k: number): Spot => [i * step + (k % o.wide) * PITCH + PITCH / 2, (o.rows - Math.floor(k / o.wide)) * PITCH - PITCH / 2];
  values.forEach((v, i) => {
    const whole = Math.floor(v / o.unit);
    for (let k = 0; k < whole; k++) full.push(spot(i, k));
    const left = (v % o.unit) / o.unit;
    if (left) {
      const size = (Math.max(0.42, Math.sqrt(left)) * SIZE).toFixed(1);
      part.set(size, [...(part.get(size) ?? []), spot(i, whole)]);
    }
    if (!v) none.push(spot(i, 0));
  });
  return `<svg class="field" viewBox="0 0 ${o.columns * step - gap} ${o.rows * PITCH}" role="img" aria-label="${o.label}">${path(none, o.cls, 2)}${path(full, o.cls)}${[...part].map(([size, at]) => path(at, o.cls, Number(size))).join("")}</svg>`;
}

/** Five dots to a column, like a tally: pale ones were there before, full ones came on top, rings are gone. */
export function tally(now: number, before: number | null, unit: number, px: number): string {
  const a = Math.round(now / unit), b = Math.round((before ?? 0) / unit);
  const columns = Math.ceil(Math.max(a, b, 1) / 5);
  const from = (i: number, to: number): Spot[] =>
    Array.from({ length: Math.max(0, to - i) }, (_, k) => [Math.floor((i + k) / 5) * PITCH + PITCH / 2, ((i + k) % 5) * PITCH + PITCH / 2]);
  const gone = from(a, b).map(([x, y]) => `<circle class="gone" cx="${x}" cy="${y}" r="3.1"/>`).join("");
  return `<svg class="tally" width="${columns * px}" viewBox="0 0 ${columns * PITCH} ${5 * PITCH}" aria-hidden="true">${path(from(0, Math.min(a, b)), "was")}${path(from(Math.min(a, b), a), "now")}${gone}</svg>`;
}

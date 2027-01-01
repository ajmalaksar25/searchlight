// Preload in a real CLI or stdio server. No web request leaves the process.
import fs from "node:fs";
import path from "node:path";
import google from "./fake-google.cjs";

google.signIn();
const mode = () => fs.readFileSync(path.join(google.home, "mode"), "utf8");
const weeks = ["first", "quiet", "bad", "open", "fixed", "expired", "both"];
globalThis.Date = class extends Date {
  static now() { return Date.parse("2027-01-06T12:00:00Z") + Math.max(0, weeks.indexOf(mode())) * 7 * 86400000; }
  constructor(...args) { super(...(args.length ? args : [Date.now()])); }
};
globalThis.fetch = async (url) => {
  const state = mode();
  const bad = ["bad", "open", "missed", "both", "cancel"].includes(state);
  const page = new URL(url).pathname;
  if (state === "cancel" && page === "/") {
    fs.writeFileSync(path.join(google.home, "started"), "");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const html = page === "/" ? '<a href="/a">a</a><a href="/b">b</a>'
    : page === "/a" ? (bad ? '<meta name="robots" content="noindex">' : "")
    : page === "/b" && !bad ? "" : null;
  return html === null ? new Response(null, { status: 404 })
    : new Response("<title>Shop</title>" + html, { headers: { "content-type": "text/html" } });
};
google.state.api = (_, body) => {
  if (["expired", "both"].includes(mode())) throw new Error("invalid_grant");
  if (body?.inspectionUrl) return { inspectionResult: { indexStatusResult: { verdict: "PASS" } } };
  if (body?.dimensions?.join() !== "date" || body.dataState === "all") return {};
  const rows = [];
  for (let d = Date.parse(body.startDate); d <= Date.parse(body.endDate); d += 86400000) {
    rows.push({ keys: [new Date(d).toISOString().slice(0, 10)], clicks: 100 });
  }
  return { rows };
};
const timer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 44000 && mode() === "missed" ? 1 : ms, ...args);

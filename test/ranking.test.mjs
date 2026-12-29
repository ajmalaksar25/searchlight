import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRankingUpdates, updatesDuring } from "../dist/ranking.js";

// Shapes copied from https://status.search.google.com/incidents.json on 2026-12-29.
const feed = [
  { service_name: "Serving", external_desc: "Serving was experiencing an issue", end: "2026-02-25T10:00:00+00:00", updates: [] },
  {
    service_name: "Ranking", external_desc: "December 2026 core update", begin: "2026-11-24T15:02:00+00:00", end: "2026-12-18T10:10:00+00:00", uri: "incidents/x",
    updates: [
      { when: "2026-12-18T10:09:00+00:00", text: "The rollout was complete as of December 18, 2026." },
      { when: "2026-12-16T16:35:00+00:00", text: "Released the December 2026 core update on December 2, 2026. This core update applies to all locations." },
      { when: "2026-11-24T15:03:00+00:00", text: "Preannounced the December 2026 core update, which focuses on relevance." },
    ],
  },
  {
    service_name: "Ranking", external_desc: "December 2026 spam update", end: "2026-12-09T12:45:00+00:00",
    updates: [
      { when: "2026-12-09T12:43:00+00:00", text: "The rollout was complete as of December 9, 2026." },
      { when: "2026-12-08T08:29:00+00:00", text: "Released the December 2026 spam update <https://example.com/x>, which applies globally." },
    ],
  },
  {
    service_name: "Ranking", external_desc: "January 2027 core update", begin: "2026-12-16T18:00:00+00:00",
    updates: [{ when: "2026-12-16T22:51:00+00:00", text: "Preannounced the January 2027 core update." }],
  },
];

test("ranking updates start on the release day, not on the day Google announced them", () => {
  const list = parseRankingUpdates(feed);
  assert.deepEqual(
    list.map((u) => [u.name, u.status, u.released, u.completed]),
    [
      ["January 2027 core update", "announced", undefined, undefined],
      ["December 2026 spam update", "complete", "2026-12-08", "2026-12-09"],
      ["December 2026 core update", "complete", "2026-12-02", "2026-12-18"],
    ]
  );
});

test("updatesDuring counts any shared day and leaves out updates that are only announced", () => {
  const list = parseRankingUpdates(feed);
  const names = (a, b) => updatesDuring(list, a, b).map((u) => u.name);
  assert.deepEqual(names("2026-11-20", "2026-12-01"), []);
  assert.deepEqual(names("2026-11-20", "2026-12-02"), ["December 2026 core update"]);
  assert.deepEqual(names("2026-12-18", "2027-02-01"), ["December 2026 core update"]);
});

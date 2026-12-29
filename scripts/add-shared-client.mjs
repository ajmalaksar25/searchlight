// Release only: writes bundled-client.json from the SHARED_GOOGLE_CLIENT secret, and stops the release when it is
// missing or npm would leave it out. Without it a release would quietly ask every user for a Google Cloud project.
import { execSync } from "node:child_process";
import fs from "node:fs";

const { client_id, client_secret } = JSON.parse(process.env.SHARED_GOOGLE_CLIENT || "{}").installed ?? {};
if (!client_id || !client_secret) throw new Error("SHARED_GOOGLE_CLIENT is not a desktop client file from Google Cloud");
fs.writeFileSync("bundled-client.json", JSON.stringify({ installed: { client_id, client_secret } }));

const [{ files }] = JSON.parse(execSync("npm pack --dry-run --ignore-scripts --json", { encoding: "utf8" }));
if (!files.some((f) => f.path === "bundled-client.json")) throw new Error("npm would not publish bundled-client.json");
console.log(`shared client ${client_id.split("-")[0]} added`);

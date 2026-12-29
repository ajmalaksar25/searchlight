import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../context.js";
import { register as diagnostics } from "./diagnostics.js";
import { register as sites } from "./sites.js";
import { register as analytics } from "./analytics.js";
import { register as insights } from "./insights.js";
import { register as visibility } from "./visibility.js";
import { register as inspection } from "./inspection.js";
import { register as coverage } from "./coverage.js";
import { register as crawl } from "./crawl.js";
import { register as diagnose } from "./diagnose.js";
import { register as audit } from "./audit.js";
import { register as speed } from "./speed.js";
import { register as keywords } from "./keywords.js";
import { register as ga } from "./ga.js";
import { register as setup } from "./setup.js";
import { register as snapshot } from "./snapshot.js";
import { register as sitemaps } from "./sitemaps.js";
import { register as report } from "./report.js";
import type { ToolModule } from "./shared.js";

/**
 * The tool registry. To add a capability, drop a new module under src/tools/
 * that exports `register: ToolModule`, then add it here. Each module gets the
 * server and the shared ToolContext (auth, GSC client, site resolution).
 */
const MODULES: ToolModule[] = [
  diagnostics,
  sites,
  analytics,
  insights,
  visibility,
  inspection,
  coverage,
  crawl,
  diagnose,
  audit,
  speed,
  keywords,
  ga,
  setup,
  snapshot,
  sitemaps,
  report,
];

export function registerAllTools(server: McpServer, ctx: ToolContext): void {
  for (const register of MODULES) register(server, ctx);
}

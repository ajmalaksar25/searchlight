import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { ToolContext } from "./context.js";
import { INSTRUCTIONS, registerPrompts } from "./prompts.js";
import { registerAllTools } from "./tools/index.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

/** Build a fully wired MCP server. One ToolContext per server (per connection). */
export function buildServer(): McpServer {
  const server = new McpServer({ name: "searchlight", title: "Searchlight", version }, { instructions: INSTRUCTIONS });
  const ctx = new ToolContext();
  registerAllTools(server, ctx);
  registerPrompts(server);
  return server;
}

export async function startServer(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr only — stdout is the JSON-RPC channel.
  console.error("searchlight server running on stdio.");
}

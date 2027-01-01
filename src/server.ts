import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { ToolContext } from "./context.js";
import { INSTRUCTIONS, registerPrompts } from "./prompts.js";
import { registerAllTools } from "./tools/index.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

/** Build a fully wired MCP server. One ToolContext per server (per connection). */
export function buildServer(ctx = new ToolContext()): McpServer {
  const server = new McpServer({ name: "searchlight", title: "Searchlight", version }, { instructions: INSTRUCTIONS });
  registerAllTools(server, ctx);
  registerPrompts(server);
  return server;
}

export async function startServer(): Promise<void> {
  const ctx = new ToolContext();
  const server = buildServer(ctx);
  const transport = new StdioServerTransport();
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    await send(message);
    if (!("result" in message)) return;
    const reply = ctx.watchReplies.get(message.id);
    if (!reply) return;
    ctx.watchReplies.delete(message.id);
    const content = message.result.content as { text?: string }[] | undefined;
    if (content?.[0]?.text === reply.text) reply.delivered();
  };
  await server.connect(transport);
  // stderr only — stdout is the JSON-RPC channel.
  console.error("searchlight server running on stdio.");
}

/** Shared MCP tool-result helpers. Every tool returns this shape. */
export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Success result. Objects are pretty-printed JSON; strings pass through. */
export function ok(data: unknown): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

/** Error result. Always a human-readable message prefixed `Error:`, never a stack trace. */
export function fail(e: unknown): ToolResult {
  let msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("invalid_grant")) {
    msg =
      "Your Google sign-in expired or was revoked. Run `searchlight login`, or ask me to log you in (the auth_login tool). " +
      "If this happens every week, your Google Cloud app is External and in testing, where Google ends every sign-in " +
      "after 7 days: publish it, or make a new project in Personal mode (`searchlight setup` has the steps).";
  } else if (/sufficient permission for site/i.test(msg)) {
    msg += " Call list_sites for the exact names: a domain property (sc-domain:example.com) and https://example.com/ are different. For one site inside a domain property, use host:example.com.";
  }
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

/** Round to `dp` decimal places. */
export function round(n: number, dp = 2): number {
  const f = Math.pow(10, dp);
  return Math.round(n * f) / f;
}

import { z } from "zod";
import { ok, fail } from "../util/result.js";
import {
  hasToken,
  scopes,
  grantedScopes,
  writeEnabled,
  setupEnabled,
  pageSpeedKeySet,
  setupState,
  startLogin,
  PRIVACY_NOTICE,
  usesSharedClient,
  OWN_CLIENT_FOR_ANALYTICS,
  saveClientFile,
  TOKEN_PATH,
} from "../auth.js";
import { defaultSite } from "../config.js";
import type { ToolModule } from "./shared.js";

/** Answer before the 60 s after which many MCP clients drop a tool call. */
const LOGIN_WAIT_MS = 45_000;

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "auth_status",
    {
      title: "Auth status",
      description:
        "Check whether the server is authenticated to Google Search Console, which scope is active, " +
        "and where you are in onboarding (setupState). Call this first if other tools report an auth error.",
      inputSchema: {},
    },
    async () => {
      const authed = hasToken();
      const { state, nextStep } = setupState();
      return ok({
        authenticated: authed,
        scopes: grantedScopes().length ? grantedScopes() : scopes(),
        writeEnabled: writeEnabled(),
        setupMode: setupEnabled(),
        tokenPath: TOKEN_PATH,
        activeSite: ctx.getActiveSite() ?? null,
        defaultSite: defaultSite() ?? null,
        pageSpeedKeySet: pageSpeedKeySet(),
        setupState: state,
        nextStep,
        hint: authed ? undefined : nextStep,
        analytics: usesSharedClient() ? OWN_CLIENT_FOR_ANALYTICS : undefined,
      });
    }
  );

  server.registerTool(
    "auth_login",
    {
      title: "Log in to Google Search Console",
      description:
        "Sign in to Google in the browser, right from here — no terminal needed. Opens the consent " +
        "screen, captures the token on a localhost callback, and stores it. Use when auth_status says needs_login. " +
        "Pass clientFile only when the user made their own Google sign-in client (auth_status has the steps and says when it is needed). " +
        "If sign-in is still waiting, returns the link and a privacy notice: show both to the user, and check auth_status once they are done.",
      inputSchema: {
        clientFile: z.string().optional().describe("Path of the user's own client_secret JSON file from Google Cloud. Remembered after the first time."),
      },
    },
    async ({ clientFile }) => {
      try {
        if (clientFile) saveClientFile(clientFile);
        const login = await startLogin();
        login.server.unref(); // the server must still exit with its client
        const waited = await Promise.race([
          login.done,
          new Promise<null>((resolve) => setTimeout(resolve, login.browserOpened ? LOGIN_WAIT_MS : 0, null).unref()),
        ]);
        return ok(
          waited ?? {
            ok: false,
            status: "waiting_for_browser",
            signInUrl: login.authUrl,
            privacy: PRIVACY_NOTICE,
            nextStep: "Open signInUrl in a browser on this computer and finish signing in, then call auth_status.",
          }
        );
      } catch (e) {
        return fail(e);
      }
    }
  );
};

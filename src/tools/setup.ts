import { propertyFor, submittedSitemaps } from "../gsc.js";
import { oneHost, siteDomainName } from "../util/web.js";
import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { setupEnabled } from "../auth.js";
import { listProperties, gaErrorMessage, measures } from "../ga.js";
import {
  listGaAccounts,
  createGa4Property,
  getVerificationToken,
  verifySite,
} from "../provision.js";
import { siteUrlOptional, SITE_URL_DESC, type ToolModule } from "./shared.js";

function siteToHttps(siteUrl: string): string {
  const domain = siteDomainName(siteUrl);
  return domain ? `https://${domain}/` : siteUrl;
}

/** One site of a domain is read through a domain property, so that is what has to be verified. */
function toVerify(siteUrl: string, method?: string): string {
  const host = oneHost(siteUrl);
  if (!host) return siteUrl;
  if (method && !method.startsWith("DNS")) throw new Error(`"${siteUrl}" needs a domain property, and Google verifies those by a DNS record only. Leave out the method.`);
  return `sc-domain:${host}`;
}

export const register: ToolModule = (server, ctx) => {
  // Always available (read-only): what's set up and what's missing.
  server.registerTool(
    "setup_status",
    {
      title: "Setup status (what's configured, what's missing)",
      description:
        "For a property, report what's already set up and what's missing — Search Console ownership, a matching " +
        "GA4 property, and whether a sitemap is submitted — plus the gaps and next actions. Used by " +
        "/searchlight setup. Read-only.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const gaps: string[] = [];

        // GSC ownership: present in list_sites => owned/verified.
        const gsc = await ctx.gsc();
        const sites = await gsc.sites.list();
        const property = await propertyFor(resolved).catch(() => resolved);
        const gscVerified = (sites.data.siteEntry ?? []).some(
          (s) => s.siteUrl === property && s.permissionLevel !== "siteUnverifiedUser"
        );
        if (!gscVerified) gaps.push("Site not verified in Search Console — add + verify it.");

        // GA4 property match (best-effort; needs analytics connected).
        let ga4: { propertyId: string; displayName: string } | null = null;
        let gaConnected = true;
        try {
          const props = await listProperties();
          const hit = props.find((p) => measures(p, resolved));
          if (hit) ga4 = { propertyId: hit.propertyId, displayName: hit.displayName };
        } catch (e) {
          gaConnected = false;
          void gaErrorMessage(e);
        }
        if (gaConnected && !ga4) gaps.push("No GA4 property found for this site — create one + install the tag.");
        if (!gaConnected) gaps.push("Analytics not connected — enable the Analytics APIs and re-login with analytics scope.");

        // Sitemap submitted?
        let sitemapSubmitted = false;
        try {
          sitemapSubmitted = (await submittedSitemaps(resolved)).length > 0;
        } catch {
          /* ignore */
        }
        if (!sitemapSubmitted) gaps.push("No sitemap submitted to Search Console.");

        return ok({
          siteUrl: resolved,
          gscVerified,
          ga4,
          sitemapSubmitted,
          setupModeEnabled: setupEnabled(),
          gaps,
          note: gaps.length === 0 ? "Looks fully configured." : `${gaps.length} thing(s) to set up.`,
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // Provisioning tools only register in setup mode (GSC_ENABLE_SETUP).
  if (!setupEnabled()) return;
  const gaFail = (e: unknown) => fail(new Error(gaErrorMessage(e)));

  server.registerTool(
    "list_ga_accounts",
    {
      title: "List Google Analytics accounts",
      description: "List the GA4 accounts you can create properties under (needed before create_ga4_property).",
      inputSchema: {},
    },
    async () => {
      try {
        return ok(await listGaAccounts());
      } catch (e) {
        return gaFail(e);
      }
    }
  );

  server.registerTool(
    "create_ga4_property",
    {
      title: "Create a GA4 property + web data stream",
      description:
        "Create a new Google Analytics 4 property and a web data stream, returning the measurement ID (G-XXXX) " +
        "and a ready-to-install gtag snippet. Confirm with the user first (this creates a real GA property).",
      inputSchema: {
        accountId: z.string().describe("GA account ID to create under (from list_ga_accounts)."),
        displayName: z.string().describe("Property name, e.g. the site/brand name."),
        siteUrl: siteUrlOptional,
        timeZone: z.string().optional().describe("IANA time zone, e.g. 'Asia/Kolkata'. Default Etc/UTC."),
      },
    },
    async ({ accountId, displayName, siteUrl, timeZone }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        return ok(await createGa4Property(accountId, displayName, siteToHttps(resolved), timeZone));
      } catch (e) {
        return gaFail(e);
      }
    }
  );

  server.registerTool(
    "get_verification_token",
    {
      title: "Get a site-verification token",
      description:
        "Get the verification token to prove ownership of a site. For domain properties this is a DNS TXT record " +
        "(the user must add it); for URL-prefix it's a meta tag/file (can be added to the repo). Then call verify_site.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        method: z.string().optional().describe("Override the method (DNS_TXT, META, FILE). Defaults by property type."),
      },
    },
    async ({ siteUrl, method }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        return ok(await getVerificationToken(toVerify(resolved, method), method));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "verify_site",
    {
      title: "Verify site ownership",
      description: "Ask Google to verify ownership once the token (DNS record or meta tag) is in place.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        method: z.string().optional().describe("Must match the method used for get_verification_token."),
      },
    },
    async ({ siteUrl, method }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const property = toVerify(resolved, method);
        const result = await verifySite(property, method);
        return ok({ ...result, ...(property !== resolved && { next: `Ownership is proven. In Search Console, add ${oneHost(resolved)} as a property of type Domain, if it is not in list_sites yet. "${resolved}" then reads from it.` }) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  void SITE_URL_DESC;
};

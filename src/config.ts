import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { cleanHost } from "./util/web.js";

/**
 * Read an env var by suffix, preferring the new SEARCHLIGHT_ prefix and falling
 * back to the legacy GSC_ prefix, so setups from before the rename keep working.
 * An option left empty in Claude Desktop arrives as "" or as the literal "${user_config.name}": both mean unset.
 */
export function env(suffix: string): string | undefined {
  return [process.env[`SEARCHLIGHT_${suffix}`], process.env[`GSC_${suffix}`]].find((v) => v && !v.startsWith("${"));
}

/**
 * Filesystem layout and the property registry.
 *
 * Everything the server persists lives under CONFIG_DIR (default ~/.searchlight,
 * override with SEARCHLIGHT_HOME; the legacy ~/.gsc-mcp and GSC_MCP_HOME still
 * resolve, so existing installs are not disturbed):
 *
 *   ~/.searchlight/
 *     token.json          OAuth tokens (mode 0600)
 *     client.json         the user's Google sign-in client (mode 0600)
 *     config.json         property registry + default site (this file)
 *     sites/<hash>/...     per-site cache, coverage, reports
 */
function resolveConfigDir(): string {
  const explicit = process.env.SEARCHLIGHT_HOME || process.env.GSC_MCP_HOME;
  if (explicit) return explicit;
  const next = path.join(os.homedir(), ".searchlight");
  const legacy = path.join(os.homedir(), ".gsc-mcp");
  // Reuse an existing legacy dir (token + cache) so the rename is seamless.
  if (!fs.existsSync(next) && fs.existsSync(legacy)) return legacy;
  return next;
}

export const CONFIG_DIR = resolveConfigDir();
export const TOKEN_PATH = path.join(CONFIG_DIR, "token.json");
/** The user's own Google sign-in client, saved by the first `login <file>`. */
export const CLIENT_PATH = path.join(CONFIG_DIR, "client.json");
/** API keys saved with `searchlight pagespeed-key <key>`. */
export const KEYS_PATH = path.join(CONFIG_DIR, "keys.json");
/** What page_speed measured, for the audits and to compare the next one with. */
export const SPEED_PATH = path.join(CONFIG_DIR, "speed.json");
export const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
export const SITES_DIR = path.join(CONFIG_DIR, "sites");

export interface SiteAlias {
  alias: string;
  siteUrl: string;
}

export interface ConfigFile {
  /** Property used when a tool call omits siteUrl and no session site is set. */
  defaultSite?: string;
  /** Friendly aliases so users can say "blog" instead of pasting a property URL. */
  sites: SiteAlias[];
}

const EMPTY: ConfigFile = { sites: [] };

export function loadConfig(): ConfigFile {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return { defaultSite: raw.defaultSite, sites: Array.isArray(raw.sites) ? raw.sites : [] };
  } catch {
    return { ...EMPTY };
  }
}

/** Write JSON via a temp file + rename, so another running copy never reads half a file. */
export function writeJson(file: string, data: unknown, mode = 0o666): void {
  const json = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, json, { mode });
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows refuses the rename while another copy has the file open.
    fs.writeFileSync(file, json, { mode });
    fs.rmSync(tmp, { force: true });
  }
}

export function saveConfig(cfg: ConfigFile): void {
  writeJson(CONFIG_PATH, cfg);
}

/** The persisted default site: config.json wins, else the GSC_DEFAULT_SITE env var. */
export function defaultSite(cfg = loadConfig()): string | undefined {
  const site = cfg.defaultSite || env("DEFAULT_SITE") || undefined;
  return site && /^host:/i.test(site) ? normalizeSite(site) : site;
}

/**
 * A site as people type it, in the form Search Console uses: "example.com" and "www.example.com" become the domain
 * property, "https://example.com" gets its slash. "host:www.example.com" is that one site, with and without www. Without this the same site would have two cache folders.
 */
export function normalizeSite(input: string): string {
  const site = input.trim();
  if (/^sc-domain:/i.test(site)) return site.toLowerCase();
  if (/^host:/i.test(site)) {
    const host = cleanHost(site.slice("host:".length));
    if (!host) throw new Error(`"${site}" is not a site. Write it as host:example.com.`);
    return "host:" + host;
  }
  if (/^https?:\/\//i.test(site)) return URL.canParse(site) ? new URL(site).href : site;
  if (/^[^\s:/]+\.[^\s:/]+\/?$/.test(site)) return `sc-domain:${site.toLowerCase().replace(/^www\.|\/$/g, "")}`;
  if (/^[^\s:/]+\.[^\s:/]+\//.test(site)) return normalizeSite(`https://${site}`);
  return site;
}

/** Resolve a user-supplied token that may be an alias, a domain or a property URL. */
export function resolveAlias(input: string, cfg = loadConfig()): string {
  const hit = cfg.sites.find((s) => s.alias.toLowerCase() === input.trim().toLowerCase());
  const site = hit ? hit.siteUrl : normalizeSite(input);
  if (!site.includes(":")) {
    const known = cfg.sites.map((s) => s.alias).join(", ");
    throw new Error(`"${input}" is not a site or a saved alias. Use a domain such as example.com.${known ? ` Aliases: ${known}.` : ""}`);
  }
  return site;
}

export function addAlias(alias: string, siteUrl: string): ConfigFile {
  const cfg = loadConfig();
  const others = cfg.sites.filter((s) => s.alias.toLowerCase() !== alias.toLowerCase());
  cfg.sites = [...others, { alias, siteUrl: normalizeSite(siteUrl) }];
  saveConfig(cfg);
  return cfg;
}

export function removeAlias(alias: string): ConfigFile {
  const cfg = loadConfig();
  cfg.sites = cfg.sites.filter((s) => s.alias.toLowerCase() !== alias.toLowerCase());
  saveConfig(cfg);
  return cfg;
}

export function setDefaultSite(site: string): ConfigFile {
  const cfg = loadConfig();
  cfg.defaultSite = resolveAlias(site, cfg);
  saveConfig(cfg);
  return cfg;
}

/**
 * Per-site cache directory. Created on demand. Version 0.1 kept "https://example.com" as typed, without the slash it
 * gets now, so a folder from then stays in use and its crawls and baselines are still found.
 */
export function siteDir(siteUrl: string): string {
  const dir = hashedDir(siteUrl);
  if (/^https?:\/\/[^/]+\/$/i.test(siteUrl) && !fs.existsSync(dir)) {
    const old = hashedDir(siteUrl.slice(0, -1));
    if (fs.existsSync(old)) return old;
  }
  return dir;
}

function hashedDir(siteUrl: string): string {
  // Lightweight, dependency-free stable hash — good enough to namespace folders.
  let h = 0;
  for (let i = 0; i < siteUrl.length; i++) {
    h = (Math.imul(31, h) + siteUrl.charCodeAt(i)) | 0;
  }
  const slug = (h >>> 0).toString(16).padStart(8, "0");
  return path.join(SITES_DIR, slug);
}

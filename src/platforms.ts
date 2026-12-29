/**
 * Which website builder made a page, and where in that builder's menus each fix is made. For people who can't edit
 * code. Menu paths were checked against each platform's help centre in December 2026; a path nobody could confirm is
 * left out, and then the general advice stands alone.
 */
export type Topic = "title" | "description" | "alt" | "redirect" | "index" | "canonical" | "sitemap" | "social" | "schema" | "analytics";

export interface Steps {
  platform: string;
  steps: string;
  help: string; // the platform's own page about it
}

type Guide = Partial<Record<Topic, [steps: string, help: string]>>;

const WP = "https://wordpress.org/documentation/article/";
const WP_ALT: Guide = { alt: ["Edit the page → select the image → Settings sidebar → Alternative text.", `${WP}image-block/`] };
const PLUGIN = "Plain WordPress has no field for this. A free SEO plugin such as Yoast SEO or Rank Math adds it.";
const SQ = "https://support.squarespace.com/hc/en-us/articles/";
const WF = "https://help.webflow.com/hc/en-us/articles/";
const HS = "https://knowledge.hubspot.com/";
const FR = "https://www.framer.com/help/articles/";
const WIX = "https://support.wix.com/en/article/";
const SHOP = "https://help.shopify.com/en/manual/";
const GHOST_POST = "https://ghost.org/help/post-settings/";

const GUIDES: Record<string, Guide> = {
  WordPress: {
    ...WP_ALT,
    title: [`Pages (or Posts) → open the page → change its title. ${PLUGIN}`, `${WP}pages-add-new-screen/`],
    description: [PLUGIN, `${WP}search-engine-optimization/`],
    redirect: ["Plain WordPress can't add redirects. Use a redirect plugin, or ask your host.", `${WP}settings-permalinks-screen/`],
    index: ["Whole site: Settings → Reading → untick \"Discourage search engines from indexing this site\". A single page: look in your SEO plugin's settings for that page.", `${WP}settings-reading-screen/`],
    canonical: ["WordPress adds it by itself. If it is missing, the theme or a plugin removed it.", "https://developer.wordpress.org/reference/functions/rel_canonical/"],
    sitemap: ["WordPress makes one at /wp-sitemap.xml by itself.", "https://make.wordpress.org/core/2020/07/22/new-xml-sitemaps-functionality-in-wordpress-5-5/"],
    social: [PLUGIN, `${WP}search-engine-optimization/`],
  },
  "WordPress with Yoast SEO": {
    ...WP_ALT,
    title: ["Edit the page → Yoast SEO sidebar → Search appearance → SEO title.", "https://yoast.com/help/optimize-your-content-with-yoast-seo-sidebar/"],
    description: ["Edit the page → Yoast SEO sidebar → Search appearance → Meta description.", "https://yoast.com/help/optimize-your-content-with-yoast-seo-sidebar/"],
    redirect: ["Yoast SEO → Redirects → 301 Moved Permanently → old and new address (Yoast Premium). Without Premium, use a free redirect plugin.", "https://yoast.com/features/redirect-manager/"],
    index: ["Edit the page → Yoast SEO → Advanced → \"Allow search engines to show this content in search results?\". For the whole site: Settings → Reading.", "https://yoast.com/help/how-do-i-noindex-urls/"],
    canonical: ["Edit the page → Yoast SEO → Advanced → Canonical URL. Left empty, Yoast fills it in itself.", "https://yoast.com/help/canonical-urls-in-yoast-seo/"],
    sitemap: ["Yoast makes one at /sitemap_index.xml. To switch it on: Yoast SEO → Settings → Site features → XML sitemaps.", "https://yoast.com/help/xml-sitemaps-in-the-wordpress-seo-plugin/"],
    social: ["Edit the page → Yoast SEO → Social media appearance → image and title.", "https://yoast.com/features/content-previews/social-previews/"],
    schema: ["Yoast adds it by itself. The type: edit the page → Yoast SEO → Schema.", "https://yoast.com/help/implementing-schema-with-yoast-seo/"],
  },
  "WordPress with Rank Math": {
    ...WP_ALT,
    title: ["Edit the page → Rank Math → General → Edit Snippet → Title.", "https://rankmath.com/kb/general-tab/"],
    description: ["Edit the page → Rank Math → General → Edit Snippet → Description.", "https://rankmath.com/kb/general-tab/"],
    redirect: ["Rank Math SEO → Redirections → Add New → old and new address → 301 Permanent Move. Turn Redirections on in the Rank Math dashboard first.", "https://rankmath.com/kb/how-to-create-a-redirection/"],
    index: ["Edit the page → Rank Math → Advanced → Robots Meta → Index or No Index. For the whole site: Settings → Reading.", "https://rankmath.com/kb/how-to-noindex-urls/"],
    canonical: ["Edit the page → Rank Math → Advanced → Canonical URL. Left empty, Rank Math fills it in itself.", "https://rankmath.com/kb/advanced-tab/"],
    sitemap: ["Rank Math makes one at /sitemap_index.xml while its Sitemap module is on (Rank Math SEO → Sitemap Settings).", "https://rankmath.com/kb/submit-sitemap-to-google/"],
    social: ["Edit the page → Rank Math → Social → image, title and description.", "https://rankmath.com/kb/meta-box-social-tab/"],
    schema: ["Rank Math adds it by content type. To change it: edit the page → Rank Math → Schema.", "https://rankmath.com/kb/article-schema/"],
    analytics: ["Rank Math SEO → General Settings → Analytics → choose the property and data stream → Install Analytics Code.", "https://rankmath.com/kb/using-ga4/"],
  },
  "WordPress.com": {
    title: ["Jetpack → SEO → Content → the page's Edit SEO pencil → SEO title.", "https://wordpress.com/support/seo/optimize-posts-pages/"],
    description: ["Jetpack → SEO → Content → the page's Edit SEO pencil → Meta description.", "https://wordpress.com/support/seo/optimize-posts-pages/"],
    alt: ["Edit the page → select the image → block settings → Alternative text.", "https://wordpress.com/support/wordpress-editor/blocks/image-block/image-caption-alt-text/"],
    redirect: ["Needs a plugin such as Redirection (plugins work on every paid plan).", "https://wordpress.com/support/courses/seo/manage-redirects-for-better-seo/"],
    index: ["One page: edit it → Jetpack icon → SEO → \"Hide page from search engines\". Whole site: Settings → Reading → Site Visibility.", "https://wordpress.com/support/seo/optimize-posts-pages/"],
    sitemap: ["WordPress.com makes one at /sitemap.xml by itself, once the site is public.", "https://wordpress.com/support/sitemaps/"],
    social: ["The page's featured image and title are used. To check: edit the page → View → Previews.", "https://wordpress.com/support/social-previews/"],
    schema: ["Jetpack → SEO → Settings → Schema.", "https://wordpress.com/support/seo/structured-data/"],
    analytics: ["Jetpack → Traffic → Google Analytics (Premium plan or higher).", "https://wordpress.com/support/google-analytics/"],
  },
  Shopify: {
    title: ["Open the product, collection or page → Search engine listing → Edit → Page title. Home page: Online Store → Preferences.", `${SHOP}promoting-marketing/seo/adding-keywords`],
    description: ["Open the product, collection or page → Search engine listing → Edit → Description. Home page: Online Store → Preferences.", `${SHOP}promoting-marketing/seo/adding-keywords`],
    alt: ["Theme images: Online Store → Themes → Edit theme → section → image → Edit → alt text. Product images: open the product, then the image.", `${SHOP}online-store/themes/customizing-themes/accessibility/adding-alt-text`],
    redirect: ["Content → Menus → URL redirects → Create URL redirect. The old address must no longer open a page.", `${SHOP}online-store/menus-and-links/url-redirect`],
    index: ["Shopify hides a page with the metafield seo.hidden = 1: open the page and clear it to show the page again. A password on the whole store: Online Store → Preferences.", `${SHOP}promoting-marketing/seo/hide-a-page-from-search-engines`],
    canonical: ["The theme adds it by itself. If it is missing, whoever maintains the theme needs to put it back.", "https://shopify.dev/docs/storefronts/themes/seo/metadata"],
    sitemap: ["Shopify makes one at /sitemap.xml by itself.", `${SHOP}promoting-marketing/seo/find-site-map`],
    social: ["Online Store → Preferences → Social sharing image. Products and articles use their own image first.", `${SHOP}online-store/images/showing-social-media-thumbnail-images`],
    schema: ["Comes from the theme. Missing or broken: update the theme, or ask whoever maintains it.", "https://shopify.dev/docs/api/liquid/filters/structured_data"],
    analytics: ["Google & YouTube app → Overview → set up Google Analytics 4 → choose the property → Connect.", "https://support.google.com/analytics/answer/12183125"],
  },
  Wix: {
    title: ["Editor → Pages & Menu → the page's … → SEO basics → Title tag → Publish. (Studio: Pages.)", `${WIX}adding-seo-title-tags-and-meta-descriptions-to-your-pages`],
    description: ["Editor → Pages & Menu → the page's … → SEO basics → Meta description → Publish.", `${WIX}adding-seo-title-tags-and-meta-descriptions-to-your-pages`],
    alt: ["Select the image → Settings → \"What's in the image?\".", `${WIX}optimizing-your-images-and-galleries-for-seo-alt-text`],
    redirect: ["Dashboard → SEO & GEO → Tools and settings → URL Redirect Manager → New Redirect. Needs your own domain.", `${WIX}setting-up-a-301-redirect-for-a-page-on-your-site`],
    index: ["One page: Pages & Menu → … → SEO basics → \"Let search engines index this page\" → Publish. Whole site: Dashboard → SEO & GEO → SEO Settings.", `${WIX}wix-editor-preventing-search-engines-from-indexing-your-page`],
    canonical: ["Wix adds it by itself. To change it: Pages & Menu → … → SEO basics → Advanced SEO → Additional Tags.", `${WIX}changing-the-canonical-tags-for-your-sites-pages`],
    sitemap: ["Wix makes one at /sitemap.xml by itself.", `${WIX}understanding-your-sites-sitemap-file`],
    social: ["Pages & Menu → the page's … → Social share → image and title.", `${WIX}customizing-the-social-share-settings-for-your-sites-pages`],
    schema: ["Pages & Menu → … → SEO basics → Advanced SEO → Structured Data Markup → Add New Markup.", `${WIX}adding-structured-data-markup-to-your-sites-pages-2546962`],
    analytics: ["Dashboard → Marketing Integrations → Google Tag → Connect → your G- number. Needs a Premium site with its own domain.", `${WIX}tracking-events-on-your-wix-site-with-a-google-analytics-property`],
  },
  Squarespace: {
    title: ["Pages → hover over the page → gear → SEO → SEO Title.", `${SQ}206543657`],
    description: ["Pages → hover over the page → gear → SEO → SEO Description.", `${SQ}206016198`],
    alt: ["Edit the image block → Content → Image alt text.", `${SQ}206542357`],
    redirect: ["Developer Tools → URL Mappings → write one per line as: /old -> /new 301", `${SQ}205815308`],
    index: ["Pages → gear → SEO → \"Hide page from search results\". Whole site: Settings → Crawlers.", `${SQ}21829426828045`],
    canonical: ["Squarespace adds it by itself.", `${SQ}206744067`],
    sitemap: ["Squarespace makes one at /sitemap.xml by itself.", `${SQ}206543547`],
    social: ["Pages → gear → Social → upload an image. The title comes from the SEO title.", `${SQ}205812778`],
    schema: ["Squarespace adds the basics. More: Pages → gear → Advanced → Page Header Code Injection (not on the Basic plan).", `${SQ}205815908`],
    analytics: ["Developer Tools → External API Keys → Google Analytics → your G- number.", `${SQ}205815608`],
  },
  Webflow: {
    title: ["Pages panel → the page's gear → SEO settings → Title tag → Publish.", `${WF}33961237278611`],
    description: ["Pages panel → the page's gear → SEO settings → Meta description → Publish.", `${WF}33961237278611`],
    alt: ["Select the image on the canvas → gear → Alt text → Custom description.", `${WF}33961330170643`],
    redirect: ["Site settings → Publishing → 301 redirects → Add redirect path (paid plans).", `${WF}33961294898835`],
    index: ["Page settings → SEO settings → Sitemap indexing → Publish. Off means noindex. The switch only appears when Webflow makes the sitemap itself (Site settings → SEO → Sitemap).", `${WF}33961368603539`],
    canonical: ["Whole site: Site settings → SEO → Global canonical tag URL. One page: Page settings → SEO settings → Page canonical URL.", `${WF}33961263684115`],
    sitemap: ["Site settings → SEO → Sitemap → Auto-generate sitemap → Publish.", `${WF}33961355371667`],
    social: ["Pages → gear → Open Graph settings → title and image.", `${WF}33961370297107`],
    schema: ["Page settings → Schema markup (paid plans).", `${WF}45766917223955`],
    analytics: ["Site settings → Integrations → Google Analytics → Measurement ID.", `${WF}33961293143059`],
  },
  Ghost: {
    title: ["Open the post or page → settings sidebar → Meta data → Meta title.", GHOST_POST],
    description: ["Open the post or page → settings sidebar → Meta data → Meta description.", GHOST_POST],
    alt: ["Select the image → caption line → Alt button.", "https://ghost.org/changelog/image-alt-text-support/"],
    redirect: ["Settings → Advanced → Labs → Beta features → download, edit and upload redirects.yaml.", "https://ghost.org/help/redirects/"],
    index: ["Look for a robots line in the post's settings → Code injection. Whole site: Settings → Membership → Access → private site.", GHOST_POST],
    canonical: ["Ghost adds it by itself. To change it: post settings → Meta data → Canonical URL.", GHOST_POST],
    sitemap: ["Ghost makes one at /sitemap.xml by itself.", "https://ghost.org/help/seo/"],
    social: ["Post settings → X card and Facebook card → image, title and description.", GHOST_POST],
    schema: ["Ghost adds it by itself.", "https://ghost.org/help/seo/"],
    analytics: ["Settings → Code Injection → Site Header → paste the Google tag → Save.", "https://ghost.org/integrations/google/"],
  },
  "HubSpot CMS": {
    title: ["Content → Website Pages → the page → Settings → Page title.", `${HS}website-and-landing-pages/create-and-customize-pages`],
    description: ["Content → Website Pages → the page → Settings → Meta description.", `${HS}website-and-landing-pages/create-and-customize-pages`],
    alt: ["Edit the page → select the image → pencil → Alt text.", `${HS}website-pages/use-images-in-hubspot-content`],
    redirect: ["Settings → Content → Domains & URLs → URL Redirects → Add URL redirect → Permanent (301).", `${HS}domains-and-urls/create-and-manage-url-redirects`],
    index: ["The page → Settings → Advanced → Additional code snippets → Head HTML → remove the robots noindex line → Update.", `${HS}seo/prevent-content-from-appearing-in-search-results`],
    canonical: ["Page editor → Settings → Advanced → Customize canonical URL.", `${HS}seo/set-canonical-urls-for-duplicate-content`],
    sitemap: ["Settings → Content → Domains & URLs → Sitemap. Landing pages must be added by hand.", `${HS}domains-and-urls/view-and-edit-a-hubspot-hosted-domain-sitemap`],
    social: ["The page → Settings → Featured image.", `${HS}website-and-landing-pages/create-and-customize-pages`],
    analytics: ["Settings → Content → Pages → the domain → Integrations → Google Analytics 4 → Measurement ID.", `${HS}website-pages/integrate-google-analytics-with-hubspot-content`],
  },
  Framer: {
    title: ["Page Settings → the page → Title → Save → publish again.", `${FR}how-to-update-page-titles-descriptions-and-social-images/`],
    description: ["Page Settings → the page → Page Description → Save → publish again.", `${FR}how-to-update-page-titles-descriptions-and-social-images/`],
    alt: ["Select the image → Styles → Fill → alt text.", `${FR}how-to-add-alt-tags-to-images/`],
    redirect: ["Site Settings → Hosting → Redirects → old and new address → Publish. Framer uses 308, which is permanent too.", `${FR}how-to-setup-redirects-to-maintain-seo-ranking/`],
    index: ["Page Settings → \"Show page in search engines\" → publish again.", `${FR}how-do-i-prevent-specific-pages-from-getting-indexed-by-search-engines/`],
    canonical: ["Framer adds it from the connected domain. Behind a proxy: Settings → Domains → Canonical URL.", `${FR}setting-up-a-custom-canonical-url-in-framer/`],
    sitemap: ["Framer makes one at /sitemap.xml by itself.", `${FR}how-can-i-access-the-sitemap-xml-file/`],
    social: ["Page Settings → Page images → Social preview.", `${FR}how-to-update-page-titles-descriptions-and-social-images/`],
    schema: ["Project Settings → Custom Code → Add Script → choose the pages → paste it into the head.", `${FR}structured-data-through-json-ld/`],
    analytics: ["Site Settings → Google Analytics Measurement ID.", `${FR}how-to-set-up-google-analytics/`],
  },
};

const TOPICS: [RegExp, Topic][] = [
  [/^title:|^dup:titles/, "title"],
  [/^meta:/, "description"],
  [/^img:alt/, "alt"],
  [/^status:4xx|^redirect:(chain|temporary|loop)|^dup:url-variants/, "redirect"],
  [/^index:noindex|^robots:noindex/, "index"],
  [/^canonical:/, "canonical"],
  [/^sitemap:unreadable/, "sitemap"],
  [/^social:/, "social"],
  [/^schema:/, "schema"],
  [/^analytics:(missing|retired)/, "analytics"],
];

/** Where to make the fix for a finding on this platform, or undefined when no path was confirmed. */
export function stepsFor(findingId: string, platform: string | null | undefined): Steps | undefined {
  const topic = TOPICS.find(([re]) => re.test(findingId))?.[1];
  const hit = topic && platform ? GUIDES[platform]?.[topic] : undefined;
  return hit && { platform: platform!, steps: hit[0], help: hit[1] };
}

/** A builder whose users have no code to change, so a code snippet would only confuse them. */
export const editsInMenus = (platform: string | null | undefined): boolean => !!platform && platform in GUIDES;

const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

/**
 * The builder behind a page, from marks only its own pages carry. A Shopify button, a HubSpot form or an image hosted
 * by Wix on someone else's site must not count, because the steps would then be for the wrong product.
 */
export function detectPlatform(html: string, url = ""): string | null {
  const generator = [...html.matchAll(/<meta\b[^>]*name=["']generator["'][^>]*>/gi)].map((m) => m[0]).join(" ");
  if (/WordPress/i.test(generator) || (/\/wp-content\/(themes|plugins)\//.test(html) && /\/wp-includes\/|api\.w\.org/.test(html))) {
    if (/\/\/[\w-]+\.wordpress\.com(\/|$)/.test(url) || /WordPress\.com/i.test(generator)) return "WordPress.com";
    if (/yoast-schema-graph|optimized with the Yoast SEO/i.test(html)) return "WordPress with Yoast SEO";
    if (/rank-math-schema|by Rank Math/i.test(html)) return "WordPress with Rank Math";
    return "WordPress";
  }
  if (/Shopify\.(shop|theme)\s*=/.test(html) || (/\/cdn\/shop\//.test(html) && /shopify-section/.test(html))) return "Shopify";
  if (/Wix\.com Website Builder/i.test(generator) || /id=["']wix-viewer-model["']/.test(html)) return "Wix";
  if (/Squarespace/i.test(generator) || /Static\.SQUARESPACE_CONTEXT/.test(html)) return "Squarespace";
  if (/<html\b[^>]*data-wf-site=/i.test(html)) return "Webflow";
  if (/content=["']Ghost\b/i.test(generator)) return "Ghost";
  if (/content=["']HubSpot["']/i.test(generator) || (/hs-(site|landing|blog)-page|hs-content-id-/.test(html) && count(html, /hs_cos_wrapper/g) > 1)) return "HubSpot CMS";
  if (/content=["']Framer\b/i.test(generator)) return "Framer";
  if (/content=["']Drupal\b/i.test(generator) || /data-drupal-selector=/.test(html)) return "Drupal";
  if (/content=["']Joomla!/i.test(generator)) return "Joomla";
  if (/text\/x-magento-init|data-mage-init=/.test(html)) return "Magento";
  if (/stencilBootstrap|cdn\d*\.bigcommerce\.com\/s-[\w-]+\/(stencil|theme)/.test(html)) return "BigCommerce";
  if (/content=["']PrestaShop/i.test(generator)) return "PrestaShop";
  return null;
}

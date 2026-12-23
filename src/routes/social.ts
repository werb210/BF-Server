// BF_SERVER_v937_SOCIAL_POSTING - /api/social: connect social accounts, then write one post and publish or schedule it
// to any of them. Each silo has its own accounts and posts.
//   GET    /callback/:provider          PUBLIC - the network sends the browser back here after sign-in
//   GET    /accounts                    connected accounts + which networks are set up on the server
//   POST   /connect/:provider           Admin / Marketing: { url } to the network's sign-in page
//   POST   /connect/bluesky             Admin / Marketing: { handle, appPassword }
//   DELETE /accounts/:id                Admin / Marketing
//   GET    /posts                       recent and scheduled posts with each account's result
//   POST   /posts                       Admin / Marketing: { body, link_url?, image_url?, account_ids, scheduled_at? }
//                                        no scheduled_at -> published now and the results returned
//   DELETE /posts/:id                   cancel a scheduled post
//   GET    /link-preview?url=           Admin / Marketing: the linked page's { title, description, image_url, site }
//   POST   /media                       Admin / Marketing: multipart "file" (image) -> { url } to use as image_url
import { Router } from "express";
import multer from "multer";
import jwt from "jsonwebtoken";
import { pool } from "../db.js";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { socialCryptoReady } from "../social/crypto.js";
import { linkedinUsesAdsApp, NETWORKS, NETWORK_LABEL, PROVIDERS, PROVIDER_OF, authorizeUrl, blueskyAccount, exchange, pkcePair, providerConfigured, providerSettings, type Provider } from "../social/networks.js";
import { saveVendorKeys } from "../integrations/vendorKeys.js"; // BF_SERVER_LINKEDIN_ONE_TOKEN_v1
import { draftPosts } from "../social/drafts.js"; // BF_SERVER_LINKEDIN_MORE_v1
import { forgetLinkedInAccessToken } from "../services/linkedin/adsAuth.js";
import { cancelPost, createPost, listAccounts, listPosts, publishPost, removeAccount, saveAccounts } from "../social/service.js";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const userIdOf = (req: any) => { const v = String(req.user?.userId ?? req.user?.id ?? ""); return UUID.test(v) ? v : null; };
const serverBase = () => String(process.env.PUBLIC_BASE_URL || process.env.SERVER_URL || "https://server.boreal.financial").replace(/\/+$/, "");
const portalBase = () => String(process.env.PORTAL_URL || "https://staff.boreal.financial").replace(/\/+$/, "");
const redirectUri = (p: Provider) => `${serverBase()}/api/social/callback/${p}`;
const back = (outcome: "connected" | "error", why = "") => `${portalBase()}/marketing?tab=social&social=${outcome}${why ? `&why=${encodeURIComponent(why.slice(0, 160))}` : ""}`;
const isProvider = (v: string): v is Exclude<Provider, "bluesky"> => (PROVIDERS as string[]).includes(v) && v !== "bluesky";

router.get("/callback/:provider", safeHandler(async (req: any, res: any) => {
  const p = String(req.params.provider);
  if (!isProvider(p)) return res.redirect(back("error", "Unknown network."));
  if (typeof req.query.error === "string") return res.redirect(back("error", String(req.query.error_description ?? "The sign-in was cancelled.")));
  let st: { uid: string | null; silo: string; p: string; v?: string };
  try { st = jwt.verify(String(req.query.state ?? ""), String(process.env.JWT_SECRET), { algorithms: ["HS256"] }) as any; }
  catch { return res.redirect(back("error", "The sign-in took too long. Try Connect again.")); }
  if (st.p !== p) return res.redirect(back("error", "The sign-in did not match. Try Connect again."));
  try {
    const accounts = await exchange(p, String(req.query.code ?? ""), redirectUri(p), st.v);
    await saveAccounts(pool as any, st.silo, accounts, st.uid);
    // BF_SERVER_LINKEDIN_ONE_TOKEN_v1 - on the shared app, this sign-in also becomes the Ads / Lead Sync sign-in.
    // BF_SERVER_LINKEDIN_MORE_v1 - only when it is the same person who connected Ads; another staff member connecting
    // their own profile (to share posts) must not take over the company's Ads connection.
    if (p === "linkedin" && linkedinUsesAdsApp()) {
      const person = accounts.find((a) => a.external_id.startsWith("urn:li:person:"));
      const owner = (await pool.query(`SELECT member_urn FROM linkedin_ads_connection WHERE id = 1`)).rows[0]?.member_urn ?? null;
      if (person?.refresh_token && owner && owner === person.external_id) {
        await saveVendorKeys(pool as any, { LINKEDIN_ADS_REFRESH_TOKEN: person.refresh_token }, st.uid);
        forgetLinkedInAccessToken();
      }
    }
    return res.redirect(back("connected"));
  } catch (err) {
    console.warn("[social] connect failed", { provider: p, message: err instanceof Error ? err.message : String(err) });
    return res.redirect(back("error", err instanceof Error ? err.message : "The connection failed."));
  }
}));

router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.MARKETING_VIEW]));
const canPost = (req: any, res: any, next: any) => (["Admin", "Marketing"].includes(String(req.user?.role)) ? next() : res.status(403).json({ ok: false, error: "forbidden", message: "Only Admin and Marketing can do this." }));
const needCrypto = (_req: any, res: any, next: any) => (socialCryptoReady() ? next() : res.status(409).json({ ok: false, error: "not_configured", message: "Social posting cannot store connections on this server yet (JWT_SECRET is missing)." }));

router.get("/accounts", safeHandler(async (req: any, res: any) => {
  res.json({
    ok: true,
    ready: socialCryptoReady(),
    networks: NETWORKS.map((n) => ({ key: n, label: NETWORK_LABEL[n], provider: PROVIDER_OF[n], configured: providerConfigured(PROVIDER_OF[n]), settings: providerSettings(PROVIDER_OF[n]) })),
    accounts: await listAccounts(pool as any, resolveSiloFromRequest(req)),
  });
}));

router.post("/connect/bluesky", canPost, needCrypto, safeHandler(async (req: any, res: any) => {
  const handle = String(req.body?.handle ?? "").trim().replace(/^@/, "");
  const pw = String(req.body?.appPassword ?? "").trim();
  if (!handle || !pw) return res.status(400).json({ ok: false, error: "validation_error", message: "Enter the Bluesky handle and an app password." });
  try {
    const acc = await blueskyAccount(handle, pw);
    await saveAccounts(pool as any, resolveSiloFromRequest(req), [acc], userIdOf(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: "connect_failed", message: `Bluesky did not accept that: ${err instanceof Error ? err.message : String(err)}. Use an app password (Bluesky Settings > Privacy and security > App passwords).` });
  }
}));

router.post("/connect/:provider", canPost, needCrypto, safeHandler(async (req: any, res: any) => {
  const p = String(req.params.provider);
  if (!isProvider(p)) return res.status(404).json({ ok: false, error: "not_found" });
  if (!providerConfigured(p)) return res.status(409).json({ ok: false, error: "not_configured", message: `This network is not set up on the server yet (${providerSettings(p).join(", ")}).` });
  const pk = p === "x" ? pkcePair() : null;
  const state = jwt.sign({ uid: userIdOf(req), silo: resolveSiloFromRequest(req), p, ...(pk ? { v: pk.verifier } : {}) }, String(process.env.JWT_SECRET), { expiresIn: "10m" });
  res.json({ ok: true, url: authorizeUrl(p, redirectUri(p), state, pk?.challenge) });
}));

router.delete("/accounts/:id", canPost, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!UUID.test(id) || !(await removeAccount(pool as any, resolveSiloFromRequest(req), id))) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true });
}));

router.get("/posts", safeHandler(async (req: any, res: any) => {
  res.json({ ok: true, posts: await listPosts(pool as any, resolveSiloFromRequest(req)) });
}));

router.post("/posts", canPost, needCrypto, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const body = String(b.body ?? "").trim();
  if (!body) return res.status(400).json({ ok: false, error: "validation_error", message: "Write the post." });
  if (body.length > 5000) return res.status(400).json({ ok: false, error: "validation_error", message: "That post is too long." });
  const url = (v: unknown) => { const s = String(v ?? "").trim(); return /^https:\/\/\S+$/i.test(s) ? s : null; };
  const image = (v: unknown) => { const s = String(v ?? "").trim(); return /^blob:image\/(jpeg|png|gif|webp):\S+$/.test(s) ? s : url(s); };
  const ids = Array.isArray(b.account_ids) ? b.account_ids.map(String).filter((x: string) => UUID.test(x)) : [];
  let when: Date | null = null;
  if (b.scheduled_at) {
    when = new Date(String(b.scheduled_at));
    if (Number.isNaN(when.getTime())) return res.status(400).json({ ok: false, error: "validation_error", message: "That time is not a real date." });
    if (when.getTime() < Date.now() + 60_000) when = null; // a time in the past (or now) means post now
  }
  const silo = resolveSiloFromRequest(req);
  try {
    const post = await createPost(pool as any, silo, { body, link_url: url(b.link_url), image_url: image(b.image_url), account_ids: ids, scheduled_at: when,
      link_title: String(b.link_title ?? "").trim().slice(0, 200) || null, link_description: String(b.link_description ?? "").trim().slice(0, 400) || null }, userIdOf(req));
    if (when) return res.status(201).json({ ok: true, post });
    return res.status(201).json({ ok: true, post: await publishPost(pool as any, post.id) });
  } catch (err: any) {
    if (err?.status === 400) return res.status(400).json({ ok: false, error: "validation_error", message: err.message });
    throw err;
  }
}));

// BF_SERVER_LINKEDIN_MORE_v1 (5) - Maya drafts posts. POST /drafts { kind: funded|rates|pgi|custom, notes?, link? } -> { drafts }
router.post("/drafts", canPost, safeHandler(async (req: any, res: any) => {
  try { res.json({ ok: true, drafts: await draftPosts(pool as any, resolveSiloFromRequest(req), req.body ?? {}) }); }
  catch (err: any) {
    if (err?.status === 400) return res.status(400).json({ ok: false, error: "validation_error", message: err.message });
    throw err;
  }
}));

// BF_SERVER_LINKEDIN_MORE_v1 (4) - share a published LinkedIn page post on staff members' profiles.
//   POST /posts/:id/reshare { account_ids: [LinkedIn profile accounts], body? } -> a new post that re-shares it now
router.post("/posts/:id/reshare", canPost, needCrypto, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(404).json({ ok: false, error: "not_found" });
  const orig = (await pool.query(`SELECT results FROM social_posts WHERE id = $1::uuid AND silo = $2`, [id, silo])).rows[0];
  if (!orig) return res.status(404).json({ ok: false, error: "not_found" });
  const parent = Object.values(orig.results ?? {}).map((r: any) => (r?.ok && r?.network === "linkedin" ? String(r.external_id ?? "") : ""))
    .find((u) => /^urn:li:(share|ugcPost):/.test(u));
  if (!parent) return res.status(400).json({ ok: false, error: "no_linkedin_post", message: "This post did not go out on LinkedIn, so there is nothing to share." });
  const ids = Array.isArray(req.body?.account_ids) ? req.body.account_ids.map(String).filter((x: string) => UUID.test(x)) : [];
  const li = (await pool.query(`SELECT id::text AS id FROM social_accounts WHERE silo = $1 AND network = 'linkedin' AND id::text = ANY($2::text[])`, [silo, ids])).rows.map((r: any) => r.id);
  if (!li.length) return res.status(400).json({ ok: false, error: "validation_error", message: "Choose at least one LinkedIn profile." });
  const body = String(req.body?.body ?? "").trim().slice(0, 3000);
  const post = await createPost(pool as any, silo, { body, link_url: null, image_url: null, account_ids: li, scheduled_at: null, reshare_of: parent }, userIdOf(req));
  res.status(201).json({ ok: true, post: await publishPost(pool as any, post.id) });
}));

// BF_SERVER_SOCIAL_RETRY_v1 (Dec 23) - a post that did not go out ("The picture could not be downloaded") can be sent
// again as it is. Only a post with no account it reached.
router.post("/posts/:id/retry", canPost, needCrypto, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(404).json({ ok: false, error: "not_found" });
  const row = (await pool.query(`SELECT results FROM social_posts WHERE id = $1::uuid AND silo = $2`, [id, silo])).rows[0];
  if (!row) return res.status(404).json({ ok: false, error: "not_found" });
  if (Object.values(row.results ?? {}).some((r: any) => r?.ok)) return res.status(400).json({ ok: false, error: "already_posted", message: "This post already went out on at least one account." });
  res.json({ ok: true, post: await publishPost(pool as any, id) });
}));

// BF_SERVER_v951_SOCIAL_LINK_PREVIEW - the linked article's picture and headline, so a post about an article does not
// need a picture uploaded by hand. Admin / Marketing only; the address is fetched through the private-address guard.
router.get("/link-preview", canPost, safeHandler(async (req: any, res: any) => {
  const { fetchLinkPreview, LinkPreviewError } = await import("../social/linkPreview.js");
  try {
    res.json({ ok: true, preview: await fetchLinkPreview(String(req.query.url ?? "")) });
  } catch (err) {
    if (err instanceof LinkPreviewError) return res.status(err.status).json({ ok: false, error: "no_preview", message: err.message });
    throw err;
  }
}));

router.delete("/posts/:id", canPost, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!UUID.test(id) || !(await cancelPost(pool as any, resolveSiloFromRequest(req), id))) return res.status(404).json({ ok: false, error: "not_found", message: "Only a scheduled post can be cancelled." });
  res.json({ ok: true });
}));

const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
router.post("/media", canPost, imageUpload.single("file"), safeHandler(async (req: any, res: any) => {
  const f = req.file as { buffer: Buffer; originalname: string; mimetype: string } | undefined;
  if (!f?.buffer?.length || !/^image\/(jpeg|png|gif|webp)$/.test(f.mimetype)) return res.status(400).json({ ok: false, error: "validation_error", message: "Choose a JPG, PNG, GIF or WebP picture (8 MB at most)." });
  const { getStorage } = await import("../lib/storage/index.js");
  const store = getStorage();
  const put = await store.put({ buffer: f.buffer, filename: f.originalname, contentType: f.mimetype, pathPrefix: `social/${resolveSiloFromRequest(req)}` });
  // Review fix: the post keeps a reference to the stored picture ("blob:<type>:<name>"), and a fresh link (served as
  // the picture's own type) is made when the post goes out, so a post scheduled weeks ahead still has a working picture.
  const preview = (await store.getSignedUrl?.(put.blobName, 3600, f.mimetype)) ?? put.url;
  res.status(201).json({ ok: true, url: `blob:${f.mimetype}:${put.blobName}`, preview });
}));

export default router;

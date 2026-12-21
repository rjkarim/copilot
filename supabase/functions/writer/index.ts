// AffiliWriter background writer (Supabase Edge Function).
//
// Two kinds of callers:
//  1. The database scheduler (x-worker-secret header):
//       write       { article_id }  write one article and publish it to WordPress
//       update_next { website_id }  rewrite the website's next oldest post
//       auto_resume_ai { user_id }  every 10 minutes while the AI provider's limit is reached: try the AI again
//  2. The logged-in user from the app (Authorization header):
//       sync, categories, preview, test_wordpress, test_amazon, test_ai, resume_ai,
//       set_sleep, set_sleep_all, clear_history

import { createClient } from "npm:@supabase/supabase-js@2";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);
const WORKER_SECRET = Deno.env.get("WORKER_SECRET") ?? "";

/** The message of any thrown value, shortened for storing or showing. */
const errText = (e: unknown, max = 600) => String(e instanceof Error ? e.message : e).slice(0, max);
/** An ISO time `seconds` from now. */
const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
/** One of this user's websites, or null. */
async function ownSite(id: unknown, userId: string, columns = "*"): Promise<Row | null> {
  const { data } = await admin.from("websites").select(columns).eq("id", id).eq("user_id", userId).maybeSingle();
  return data as Row | null;
}
/** A tiny request of the same kind the writer sends; throws the provider's error if it does not answer. */
const pingAI = (cfg: Row) => askOpenAI(cfg, "Reply with one JSON object only.", 'Return exactly this JSON: {"ok": true}');

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));

  // From the scheduler. Both answer right away and keep working in the background.
  if (body.action === "write" || body.action === "update_next") {
    if (!WORKER_SECRET || req.headers.get("x-worker-secret") !== WORKER_SECRET) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }
    EdgeRuntime.waitUntil(
      body.action === "write" ? writeArticle(String(body.article_id)) : updateNext(String(body.website_id)),
    );
    return json({ ok: true }, 202);
  }

  // From the scheduler, every 10 minutes while a user is paused by the AI provider's limit.
  if (body.action === "auto_resume_ai") {
    if (!WORKER_SECRET || req.headers.get("x-worker-secret") !== WORKER_SECRET) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }
    EdgeRuntime.waitUntil(autoResumeAI(String(body.user_id)));
    return json({ ok: true }, 202);
  }

  // One-off repair (worker secret only): removes HTML tags that show as text in posts already published.
  if (body.action === "clean_tags") {
    if (!WORKER_SECRET || req.headers.get("x-worker-secret") !== WORKER_SECRET) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }
    const { data: site } = await admin.from("websites").select("*").eq("id", String(body.website_id)).maybeSingle();
    if (!site) return json({ ok: false, error: "Website not found." });
    try {
      return json({ ok: true, site: site.name, ...await cleanVisibleTags(site, Boolean(body.dry_run)) });
    } catch (e) {
      return json({ ok: false, site: site.name, error: errText(e) });
    }
  }

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: auth } = await admin.auth.getUser(token);
  if (!auth?.user) return json({ ok: false, error: "Please log in again." }, 401);
  const userId = auth.user.id;

  if (body.action === "sync") {
    const site = await ownSite(body.website_id, userId);
    if (!site) return json({ ok: false, error: "Website not found." });
    return json(await syncCounts(site));
  }
  // Connection tests from the website form. Uses what is typed in the form;
  // for an existing website, empty secret fields fall back to the saved values.
  if (body.action === "test_wordpress" || body.action === "test_amazon") {
    const site: Row = { ...((body.website_id && await ownSite(body.website_id, userId)) || {}), user_id: userId };
    // "new" = the form is adding a new Amazon account: test the typed credentials, not saved ones.
    if (body.fields?.amazon_account_id === "new") {
      site.amazon_account_id = null;
      site.amazon_credential_id = null;
      site.amazon_credential_secret = null;
    }
    const allowed = ["url", "wp_username", "wp_app_password", "amazon_account_id", "amazon_credential_id",
      "amazon_credential_secret", "amazon_version", "marketplace", "tracking_id"];
    for (const k of allowed) {
      const v = body.fields?.[k];
      if (k === "amazon_account_id" && v === "new") continue;
      if (typeof v === "string" && v.trim()) site[k] = v.trim();
    }
    try {
      if (body.action === "test_wordpress") {
        const me = await wpMe(site);
        return json({
          ok: me.canPublish,
          message: `Connected to WordPress as ${me.name}.`,
          error: `Logged in as ${me.name}, but this user is not allowed to publish posts. Use an Editor or Administrator account.`,
        });
      }
      if (!site.tracking_id) throw new Error("Enter the Amazon tracking ID first.");
      const items = await searchAmazon(site, "water bottle");
      return json({ ok: true, message: `Connected to Amazon. A test search on ${site.marketplace} returned ${items.length} products for tracking ID ${site.tracking_id}.` });
    } catch (e) {
      return json({ ok: false, error: errText(e, 400) });
    }
  }

  // AI connection test (Settings) and Retry after the provider's limit was reached (dashboard card).
  // The test uses what is typed in Settings; empty fields fall back to the saved values.
  if (body.action === "test_ai" || body.action === "resume_ai") {
    const { data: saved } = await admin.from("settings").select("*").eq("user_id", userId).maybeSingle();
    const cfg: Row = { ...(saved ?? {}) };
    if (body.action === "test_ai") {
      for (const k of ["openai_base_url", "openai_api_key", "openai_model"]) {
        const v = body.fields?.[k];
        if (typeof v === "string" && v.trim()) cfg[k] = v.trim();
      }
    }
    try {
      if (!cfg.openai_api_key) {
        throw new Error(body.action === "test_ai" ? "Enter the API key first." : "Add your AI API key in Settings.");
      }
      await pingAI(cfg);
    } catch (e) {
      const error = errText(e, 400);
      // Still limited: stay paused and show the provider's latest message on the card.
      if (body.action === "resume_ai") {
        await admin.from("settings")
          .update({
            ai_paused_at: saved?.ai_paused_at ?? new Date().toISOString(), ai_pause_message: error,
            ai_retry_at: inSeconds(LIMIT_RETRY_SECONDS),
          })
          .eq("user_id", userId);
      }
      return json({ ok: false, error });
    }
    if (body.action === "resume_ai") {
      // Websites that waited because of the pause are already due: the scheduler picks them up within 30 seconds.
      await endAIPause(userId);
      return json({ ok: true });
    }
    const host = new URL(String(cfg.openai_base_url || "https://api.openai.com/v1")).host;
    return json({ ok: true, message: `Connected to ${host}. Model ${cfg.openai_model} answered correctly.` });
  }

  // Sleep time of one website, or of all of them (Settings). It takes effect from this moment:
  // the wait that is already running is re-timed from when the last article finished.
  if (body.action === "set_sleep" || body.action === "set_sleep_all") {
    const kind = body.lane === "update" ? "update" : "new";
    const seconds = sleepSeconds(body.seconds);
    const sites = body.action === "set_sleep"
      ? [await ownSite(body.website_id, userId, "id")].filter(Boolean) as Row[]
      : (await admin.from("websites").select("id").eq("user_id", userId)).data ?? [];
    if (!sites.length && body.action === "set_sleep") return json({ ok: false, error: "Website not found." });
    const failed = (await Promise.all(sites.map((s) => applySleep(s.id, kind, seconds)))).filter(Boolean);
    if (failed.length) {
      return json({ ok: false, error: sites.length === 1 ? failed[0] : `${failed.length} of ${sites.length} websites could not be changed: ${failed[0]}` });
    }
    return json({ ok: true, websites: sites.length, seconds });
  }

  // Settings > Free up database storage. Works through the finished articles of all
  // websites in small batches; the app calls again while "more" is true.
  //   mode "text": erase only the saved article text (the history list and statistics stay).
  //   mode "all":  remove finished new articles from the history as well.
  // Queued and in-progress keywords are never touched, and nothing changes on the websites.
  if (body.action === "clear_history") {
    const all = body.mode === "all";
    const started = Date.now();
    let removed = 0;
    let more = true;
    while (more && Date.now() - started < 20000) {
      let ids: string[] = [];
      if (all) {
        const { data } = await admin.from("articles").select("id")
          .eq("user_id", userId).eq("kind", "new").in("status", ["completed", "failed"]).limit(500);
        ids = (data ?? []).map((r) => r.id);
        if (ids.length) {
          const { error } = await admin.from("articles").delete().in("id", ids);
          if (error) return json({ ok: false, error: error.message });
        }
      }
      // Updated posts keep their small record (so the updater never redoes them); only the text goes.
      if (ids.length === 0) {
        let q = admin.from("articles").select("id")
          .eq("user_id", userId).eq("status", "completed").not("content_html", "is", null).limit(500);
        if (all) q = q.eq("kind", "update");
        const { data } = await q;
        ids = (data ?? []).map((r) => r.id);
        if (ids.length) {
          const { error } = await admin.from("articles").update({ content_html: null }).in("id", ids);
          if (error) return json({ ok: false, error: error.message });
        }
      }
      removed += ids.length;
      more = ids.length > 0;
    }
    return json({ ok: true, removed, more });
  }

  // Preview of an article: unpublished text comes from the database, a published post is read from WordPress.
  if (body.action === "preview") {
    const { data: art } = await admin.from("articles").select("title,keyword,content_html,wp_post_id,website_id")
      .eq("id", body.article_id).eq("user_id", userId).maybeSingle();
    if (!art) return json({ ok: false, error: "Article not found." });
    if (art.content_html) return json({ ok: true, title: art.title ?? art.keyword, html: art.content_html });
    if (!art.wp_post_id) return json({ ok: false, error: "This article has no text to show yet." });
    const site = await ownSite(art.website_id, userId);
    if (!site) return json({ ok: false, error: "Website not found." });
    try {
      const { api, headers } = wp(site);
      const res = await wpFetch(`${api}/posts/${art.wp_post_id}?context=edit&_fields=title,content`, { headers });
      if (res.status === 404) return json({ ok: false, error: "This post no longer exists on the website." });
      if (!res.ok) return json({ ok: false, error: await wpError(res) });
      const post = await res.json();
      return json({
        ok: true,
        title: post?.title?.raw ?? post?.title?.rendered ?? art.title ?? art.keyword,
        html: post?.content?.raw ?? post?.content?.rendered ?? "",
      });
    } catch (e) {
      return json({ ok: false, error: errText(e, 300) });
    }
  }

  if (body.action === "categories") {
    const site = await ownSite(body.website_id, userId);
    if (!site) return json({ ok: false, error: "Website not found." });
    try {
      return json({ ok: true, categories: await wpCategories(site) });
    } catch (e) {
      return json({ ok: false, error: errText(e, 300) });
    }
  }
  return json({ ok: false, error: "Unknown action." }, 400);
});

// ------------------------------------------------------------------ writing

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const sleepSeconds = (value: unknown) => Math.max(0, Math.min(86400 * 7, Math.round(Number(value)) || 0));

/**
 * Sets one website's sleep time for new articles ("new") or old-post updates
 * ("update"), effective immediately: a wait that is already running is re-timed
 * from when the last article finished. Returns an error message, or null.
 */
async function applySleep(siteId: string, kind: "new" | "update", seconds: number): Promise<string | null> {
  const patch: Row = kind === "new" ? { sleep_seconds: seconds } : { update_sleep_seconds: seconds };
  const { data: busy } = await admin.from("articles").select("id")
    .eq("website_id", siteId).eq("kind", kind).eq("status", "writing").limit(1).maybeSingle();
  // While an article is being written, the new sleep time simply applies when it finishes.
  if (!busy) {
    const { data: last } = await admin.from("articles").select("finished_at")
      .eq("website_id", siteId).eq("kind", kind).not("finished_at", "is", null)
      .order("finished_at", { ascending: false }).limit(1).maybeSingle();
    const finished = last?.finished_at ? new Date(last.finished_at).getTime() : 0;
    patch[kind === "new" ? "next_run_at" : "update_next_run_at"] =
      new Date(Math.max(Date.now(), finished + seconds * 1000)).toISOString();
  }
  const { error } = await admin.from("websites").update(patch).eq("id", siteId);
  return error?.message ?? null;
}

// Errors only you can fix (a missing setting): listed under Failed straight away, never retried.
const NEEDS_YOU = /^(Add your AI API key|This website has no Amazon tracking ID)/i;
// Every other error is retried: first right away (no sleep), this many times...
const QUICK_RETRIES = 5;
// ...then every 5 minutes, for as long as it takes, until you stop it (stop updating, pause or delete).
const SLOW_RETRY_SECONDS = 300;
// The AI account has run out of quota or credit (the provider says so in its error text).
const PROVIDER_LIMIT = /^AI provider error.*(usage limit|limit has been reached|quota|insufficient (credit|balance|funds)|out of credit|billing|exceeded your current)/i;
// While that limit is reached, the scheduler tries the AI again this often (see migration 021).
const LIMIT_RETRY_SECONDS = 600;
// Shown on articles held back while writing is paused (the dashboard reads this prefix).
const PAUSED_NOTE = "AI provider limit reached. Tried again every 10 minutes; writing continues by itself once it works.";

const endAIPause = (userId: string) =>
  admin.from("settings").update({ ai_paused_at: null, ai_pause_message: null, ai_retry_at: null }).eq("user_id", userId);

/** One tiny AI request: if it is answered the pause ends, otherwise the warning stays with the latest message. */
async function autoResumeAI(userId: string) {
  const { data: cfg } = await admin.from("settings").select("*").eq("user_id", userId).maybeSingle();
  if (!cfg?.ai_paused_at) return;
  try {
    if (!cfg.openai_api_key) throw new Error("Add your AI API key in Settings.");
    await pingAI(cfg);
    await endAIPause(userId);
  } catch (e) {
    // Only while still paused: you may have fixed it in Settings in the meantime.
    await admin.from("settings").update({ ai_pause_message: errText(e) })
      .eq("user_id", userId).not("ai_paused_at", "is", null);
  }
}

async function writeArticle(id: string) {
  const { data: a } = await admin.from("articles").select("*").eq("id", id).maybeSingle();
  if (!a || a.status !== "writing") return;
  const { data: site } = await admin.from("websites").select("*").eq("id", a.website_id).single();
  const { data: cfg } = await admin.from("settings").select("*").eq("user_id", a.user_id).maybeSingle();
  // Every update only applies while this run still owns the article. If you
  // cancel it (or it is retried), this run's updates stop having any effect.
  const set = (patch: Row) =>
    admin.from("articles").update(patch).eq("id", id).eq("status", "writing").eq("attempts", a.attempts);
  // Back into the queue without using up an attempt (writing is paused): nothing is marked Failed.
  const hold = (note: string, extra: Row = {}) =>
    set({
      status: "queued", step: null, progress: 0, finished_at: null, attempts: Math.max(0, a.attempts - 1), ...extra,
      error: `${PAUSED_NOTE} ${note}`.slice(0, 600),
    });
  const stillMine = async () => {
    const { data } = await admin.from("articles").select("status,attempts").eq("id", id).maybeSingle();
    return data?.status === "writing" && data.attempts === a.attempts;
  };
  let cancelled = false;
  // Set when the normal sleep time should not apply. The sleep time is only for completed articles:
  // 0 before a quick retry, after a failure or a deleted keyword; 300 between slow retries.
  let waitSeconds: number | null = null;
  // "update" = rewrite an existing WordPress post in place; "new" = create a post.
  const isUpdate = a.kind === "update";
  // The main keyword (for an old post: the words of its URL) drives the title and the text.
  const keyword: string = a.keyword;
  // The Amazon search uses just the product words of it ("which is the best tent" -> "tent").
  const searchKeyword: string = isUpdate ? productKeyword(a.keyword) : a.keyword;
  // How many products to review: the website's current setting, read when writing
  // starts, so a change applies at once to every keyword still waiting.
  const productCount: number =
    Number(isUpdate ? site.update_product_count : site.product_count) || Number(a.product_count) || 5;

  // The written text lives in the database only while it is not published yet (so a retry after a
  // failed upload can reuse it). Once the post is on WordPress it is dropped to save storage.
  let title: string = a.title ?? "";
  let html: string = a.content_html ?? "";
  let excerpt = "";

  try {
    // Paused (the AI provider's limit was reached): do not start; put the article back and wait for Retry.
    if (cfg?.ai_paused_at) {
      await hold(cfg.ai_pause_message ?? "");
      waitSeconds = 0;
      return;
    }
    // A retry after a failed WordPress upload reuses the text already written.
    if (!html) {
      if (!cfg?.openai_api_key) throw new Error("Add your AI API key in Settings.");
      // AI answers already paid for in an earlier attempt are reused; each new one is saved as it arrives.
      cfg._parts = a.ai_parts && typeof a.ai_parts === "object" ? a.ai_parts : {};
      cfg._savePart = (key: string, value: unknown) =>
        admin.rpc("save_ai_part", { p_article: id, p_key: key, p_value: value });

      let products: Product[] = [];
      // Power Saving: the Azon Lite plugin on the website shows the products, so no Amazon account is needed here.
      const powerSaving = a.type === "review" && Boolean(site.power_saving);
      if (a.type === "review" && !powerSaving) {
        await set({ step: "Finding Amazon products", progress: 15 });
        if (!site.tracking_id) throw new Error("This website has no Amazon tracking ID. Edit the website and add one.");
        // The same products as in the earlier attempt, so the saved AI answers still fit.
        const productsKey = `products:${searchKeyword}`;
        const saved = cfg._parts[productsKey];
        products = Array.isArray(saved) && saved.length ? saved : await searchAmazon(site, searchKeyword);
        if (products.length === 0) throw new Error(`Amazon returned no products for "${searchKeyword}".`);
        if (!saved) {
          cfg._parts[productsKey] = products;
          await cfg._savePart(productsKey, products);
        }
      }

      const report: Report = (step, progress) => set({ step, progress });
      cfg._usage = { in: 0, out: 0 };
      const draft = powerSaving
        ? await writePowerSaving(cfg, site, keyword, searchKeyword, productCount, a.include_faq !== false, report)
        : a.type === "review"
        ? await writeReview(cfg, site, keyword, products, productCount, a.include_faq !== false, report)
        : await writeInformative(cfg, site, keyword, a.include_faq !== false, report);
      title = await fitTitle(cfg, capitalize(noYear(draft.title)), keyword);
      // Every article uses the H2 tag only once; each later heading moves one level down.
      html = capitalizeHeadings(singleH2(draft.html));
      // Any disclosure the AI wrote is removed; money articles get one line at the very bottom.
      html = noDisclosure(html);
      if (a.type === "review") html += `\n<p><em>As an Amazon Associate I earn from qualifying purchases.</em></p>`;
      excerpt = draft.excerpt;
      await set({ title, word_count: countWords(html) });
      // Separate update: if the token columns are missing, the article itself is still saved.
      if (cfg._usage.out > 0) await set({ tokens_in: cfg._usage.in, tokens_out: cfg._usage.out });
    }

    // Cancelled while writing: stop here, post nothing to WordPress.
    if (!(await stillMine())) {
      cancelled = true;
      return;
    }
    await set({ step: isUpdate ? "Replacing the old post" : "Publishing to WordPress", progress: 80 });
    const post = isUpdate
      ? await wpUpdatePost(site, Number(a.wp_post_id), title, html, excerpt, String(a.wp_post_url ?? ""))
      : await wpCreatePost(site, title, html, excerpt, a.wp_category_id, a.keyword);
    await set({
      status: "completed", step: "Done", progress: 100, error: null, content_html: null, ai_parts: null,
      wp_post_id: post.id, wp_post_url: post.link, wp_status: post.status,
      finished_at: new Date().toISOString(),
    });
    await syncCounts(site);
  } catch (e) {
    const message = errText(e);
    // Text that was written but not published is kept for the retry; nothing else is stored.
    const unpublished: Row = html ? { content_html: html, title: title || a.title || null } : {};
    if (message.startsWith("Amazon returned no products")) {
      // Nothing to review for this keyword: remove it instead of listing it under Failed.
      const { data: gone } = await admin.from("articles").delete()
        .eq("id", id).eq("status", "writing").eq("attempts", a.attempts).select("id");
      if (isUpdate && gone?.length && a.wp_post_id) {
        // An old post with no Amazon products is left exactly as it is. Its id is remembered
        // so the updater does not pick the same post again.
        const { data: cur } = await admin.from("websites").select("update_skipped").eq("id", site.id).maybeSingle();
        const skipped: number[] = Array.isArray(cur?.update_skipped) ? cur.update_skipped.map(Number) : [];
        if (!skipped.includes(Number(a.wp_post_id))) {
          await admin.from("websites").update({ update_skipped: [...skipped, Number(a.wp_post_id)] }).eq("id", site.id);
        }
      }
      waitSeconds = 0;
    } else if (PROVIDER_LIMIT.test(message)) {
      // The AI account itself is out of quota or credit. Stop ALL content creation for this user
      // (the scheduler skips paused users) and let the dashboard show a warning until the AI works
      // again: it is tried every 10 minutes, or at once with the Retry button. The flag is set before the article is put back so the dashboard sees it at once.
      await admin.from("settings")
        .update({
          ai_paused_at: new Date().toISOString(), ai_pause_message: message, ai_retry_at: inSeconds(LIMIT_RETRY_SECONDS),
        })
        .eq("user_id", a.user_id);
      await hold(message, unpublished);
      waitSeconds = 0;
    } else if (!NEEDS_YOU.test(message)) {
      // Back into the queue, keeping every part already written. The sleep time is NOT used:
      // the first 5 retries start right away, after that one try every 5 minutes until it works
      // or you stop it. a.attempts counts the tries so far (the first try is 1).
      const quick = a.attempts <= QUICK_RETRIES;
      await set({
        status: "queued", step: null, progress: 0, finished_at: null, ...unpublished,
        error: (quick
          ? `Retrying now (retry ${a.attempts} of ${QUICK_RETRIES}). Last error: ${message}`
          : `${QUICK_RETRIES} quick retries did not work. Trying again every 5 minutes until it works or you stop it (try ${a.attempts + 1}). Last error: ${message}`
        ).slice(0, 600),
      });
      waitSeconds = quick ? 0 : SLOW_RETRY_SECONDS;
    } else {
      // A missing setting: listed under Failed. No sleep, so the next keyword starts at once.
      await set({ status: "failed", step: null, error: message, finished_at: new Date().toISOString(), ...unpublished });
      waitSeconds = 0;
    }
  } finally {
    // Sleep time: this website's next keyword may not start before this moment.
    // (Not after a cancel, so a retry can start straight away.)
    // Read the sleep time again: it may have been changed while this article was being written.
    const { data: fresh } = await admin.from("websites")
      .select("sleep_seconds,update_sleep_seconds").eq("id", site.id).maybeSingle();
    const now = fresh ?? site;
    if (isUpdate) {
      // The update lane has its own sleep time. After a cancel it may continue straight away.
      await admin.from("websites")
        .update({ update_next_run_at: inSeconds(cancelled ? 0 : (waitSeconds ?? now.update_sleep_seconds)) }).eq("id", site.id);
    } else if (!cancelled) {
      await admin.from("websites").update({ next_run_at: inSeconds(waitSeconds ?? now.sleep_seconds) }).eq("id", site.id);
    }
  }
}

// ------------------------------------------------------------------ updating old posts

const QUESTION = /^\s*(how|why|what|when|where|which|who|whose|can|could|do|does|did|is|are|was|were|should|will|would)\b/i;
const NUMBERED = /\b(top\s*\d+|\d+\s+(best|top)|\d+\s+[\w' -]{0,40}?picks?)\b/i;
const MONEY = /\b(best|top|picks?|reviews?|reviewed|buying guide|buyer'?s guide)\b/i;

/**
 * Money content or informational, judged from the old title and the URL words.
 * Anything with "best" or a numbered list ("10 Best", "Top 5", "7 Picks") is money
 * content, even as a question ("Which Is the Best ..."). Other questions are informational.
 */
function detectIntent(title: string, keyword = ""): "review" | "informative" {
  const text = `${title} ${keyword}`;
  if (NUMBERED.test(text) || /\bbest\b/i.test(text)) return "review";
  if (QUESTION.test(title)) return "informative";
  return MONEY.test(text) ? "review" : "informative";
}

/** The main keyword of an old post: the words of its URL, without hyphens, years or a leading count. */
function mainKeyword(slug: string, fallbackTitle: string): string {
  let words = slug;
  try {
    words = decodeURIComponent(slug);
  } catch { /* keep as is */ }
  const clean = (s: string) =>
    s.replace(/[-_]+/g, " ")
      .replace(/\b(19|20)\d{2}\b/g, " ")       // years
      .replace(/^(\s*top)?\s*\d+\s+/i, "$1 ")  // "10 best ..." / "top 10 ..."
      .replace(/\s+\d{1,2}\s*$/, " ")          // WordPress duplicate suffix "-2"
      .replace(/\s+/g, " ").trim();
  return clean(words) || clean(fallbackTitle) || fallbackTitle;
}

/** Titles never carry a year: "Top 5 Tents in 2024: ..." -> "Top 5 Tents: ...". */
function noYear(title: string): string {
  return title
    .replace(/\s*\b(in|of|for)\s+\(?(19|20)\d{2}\)?(?=\W|$)/gi, "")
    .replace(/\s*[\[(]?\b(19|20)\d{2}\b[\])]?/g, "")
    .replace(/\s+([:,!?])/g, "$1").replace(/\s{2,}/g, " ").replace(/^[\s:,-]+|[\s:,-]+$/g, "");
}

/** Puts the text of every heading (h1-h6) in Capitalize Case, like the title. Tags inside are kept. */
function capitalizeHeadings(html: string): string {
  return html.replace(/(<h([1-6])\b[^>]*>)([\s\S]*?)(<\/h\2>)/gi, (_m, open, _level, inner, close) =>
    open + inner.replace(/(^|>)([^<]+)/g, (_t: string, edge: string, text: string) => edge + capitalize(text)) + close);
}

const TITLE_MIN = 50;
const TITLE_MAX = 60;

/**
 * SEO titles must be 50-60 characters. A title outside that range is sent back to
 * the AI with its exact length (a tiny request, at most twice). If it is still too
 * long it is shortened at a word boundary; a title still too short is kept.
 */
async function fitTitle(cfg: Row, title: string, keyword: string): Promise<string> {
  for (let i = 0; i < 2 && (title.length < TITLE_MIN || title.length > TITLE_MAX); i++) {
    try {
      const d = await askOpenAI(
        cfg,
        "You edit SEO titles. Reply with one JSON object only.",
        `This title has ${title.length} characters: "${title}"\n` +
          `Rewrite it to between ${TITLE_MIN} and ${TITLE_MAX} characters including spaces ` +
          (title.length > TITLE_MAX
            ? `(about ${title.length - 55} characters shorter). `
            : `(add about ${55 - title.length} characters: a short benefit, use or audience phrase such as "For Small Kitchens" or "That Last All Day"). `) +
          `Keep the keyword "${keyword}", keep the number if there is one, ` +
          `keep the meaning and style, no year, every word capitalised.\nJSON shape: {"title": string}`,
      );
      if (d.title) title = capitalize(noYear(String(d.title)));
    } catch {
      break;
    }
  }
  return title.length > TITLE_MAX ? cutTitle(title, TITLE_MAX) : title;
}

/** Shortens a title at a word boundary without leaving a dangling "and", "for", ":" and so on. */
function cutTitle(title: string, max: number): string {
  let words = title.slice(0, max + 1).split(" ");
  if (title.length > max) words.pop();
  const dangling = /^(and|or|for|with|to|of|the|a|an|in|on|that|your|&|-|–|—|:)$/i;
  while (words.length > 1 && (dangling.test(words[words.length - 1]) || /[:,–—-]$/.test(words[words.length - 1]))) {
    const last = words[words.length - 1];
    if (/[:,–—-]$/.test(last) && !dangling.test(last)) {
      words[words.length - 1] = last.replace(/[:,–—-]+$/, "");
      break;
    }
    words.pop();
  }
  return words.join(" ").trim();
}

/**
 * Capitalize Case: every word of a title starts with a capital letter, also after a
 * hyphen ("top-rated" -> "Top-Rated"). Words with their own capitals (USB, iPhone) are kept.
 */
function capitalize(title: string): string {
  // A title written ALL IN CAPITALS (often copied from a keyword typed that way) is lowered first.
  const letters = title.replace(/[^\p{L}]/gu, "");
  if (letters.length > 8 && letters === letters.toUpperCase()) title = title.toLowerCase();
  return title
    .replace(/[^\s-]+/g, (word) =>
      // HTML entities such as &amp; are left exactly as they are.
      /^&[a-z0-9#]+;/i.test(word) || /[A-Z]/.test(word.slice(1)) ? word : word.replace(/\p{L}/u, (c) => c.toUpperCase()))
    // Common abbreviations are written in capitals even when the keyword was typed in lowercase.
    .replace(ABBREVIATIONS, (word) => (word.toLowerCase() === "faqs" ? "FAQs" : word.toUpperCase()));
}
const ABBREVIATIONS =
  /\b(faq|faqs|uv|rv|led|usb|tv|cpap|diy|gps|hd|uhd|4k|suv|atv|utv|ssd|hdmi|bbq|spf|bpa|cbd|ac|dc|pc|nfc|rgb|oled|qled|lcd|dslr|abs|pvc|hvac|ev|rc|xl|xxl|usa|uk)\b/gi;

/** "which is the best camping lantern" -> "camping lantern" (what to search on Amazon). */
function productKeyword(title: string): string {
  const drop = /^(the|a|an|our|top|best|picks?|reviews?|reviewed|of|in|for|and|which|what|who|is|are|\d+|&)$/i;
  const words = title.split(/[:|()\[\]]| [-–—] /)[0].replace(/\b(19|20)\d{2}\b/g, " ").split(/\s+/).filter(Boolean);
  while (words.length && drop.test(words[0])) words.shift();
  while (words.length && drop.test(words[words.length - 1])) words.pop();
  return words.join(" ") || title;
}

/** Removes any paragraph that is an affiliate disclosure (the AI must not write one; money articles get ours at the bottom). */
function noDisclosure(html: string): string {
  const disclosure = /affiliate (fees|links?|commissions?)|earn (a )?(small )?(commission|fees?)|qualifying purchases|at no (additional|extra) cost to you|amazon associate/i;
  return html.replace(/<p[^>]*>[\s\S]*?<\/p>\s*/gi, (para) => (disclosure.test(para) ? "" : para));
}

/** Keeps the first H2; later H2s become H3, and the headings below them move down one level too. */
function singleH2(html: string): string {
  const first = html.search(/<h2[\s>]/i);
  if (first < 0) return html;
  const end = html.indexOf("</h2>", first);
  if (end < 0) return html;
  const rest = html.slice(end + 5)
    .replace(/<(\/?)h4(?=[\s>])/gi, "<$1h5")
    .replace(/<(\/?)h3(?=[\s>])/gi, "<$1h4")
    .replace(/<(\/?)h2(?=[\s>])/gi, "<$1h3");
  return html.slice(0, end + 5) + rest;
}

// Takes the oldest post that has not been handled yet, decides its intent from
// the title, and rewrites it. One post per call; the scheduler calls again after
// the website's update sleep time.
async function updateNext(siteId: string) {
  const { data: site } = await admin.from("websites").select("*").eq("id", siteId).maybeSingle();
  if (!site || !site.update_enabled) return;
  const patchSite = (patch: Row) => admin.from("websites").update(patch).eq("id", siteId);
  // Paused because the AI provider's limit was reached: start nothing; the next run is due as soon as Retry resumes.
  const { data: pause } = await admin.from("settings").select("ai_paused_at").eq("user_id", site.user_id).maybeSingle();
  if (pause?.ai_paused_at) {
    await patchSite({ update_next_run_at: inSeconds(0) });
    return;
  }

  // Only posts published before the updater started are rewritten; newer posts are left alone.
  if (!site.update_until) {
    site.update_until = new Date().toISOString();
    await patchSite({ update_until: site.update_until });
  }

  let articleId: string | null = null;
  try {
    // A failed update that you clicked Retry on goes first.
    const { data: again } = await admin.from("articles").select("id,attempts")
      .eq("website_id", siteId).eq("kind", "update").eq("status", "queued").order("seq").limit(1).maybeSingle();
    if (again) {
      const { data: claimed } = await admin.from("articles")
        .update({
          status: "writing", started_at: new Date().toISOString(), finished_at: null, progress: 5,
          step: "Starting", attempts: again.attempts + 1, error: null,
        })
        .eq("id", again.id).eq("status", "queued").select("id").maybeSingle();
      articleId = claimed?.id ?? null;
    } else {
      const next = await wpNextOldPost(site);
      if (!next) {
        // Every post published before the updater started has been handled: switch it off.
        await patchSite({ update_enabled: false, update_remaining: 0, update_error: null });
        return;
      }
      const oldTitle = unesc(String(next.post.title?.rendered ?? "")).replace(/<[^>]+>/g, "").trim() || `Post ${next.post.id}`;
      // The main keyword is the post's URL without the hyphens.
      const keyword = mainKeyword(String(next.post.slug ?? ""), oldTitle);
      const { data: row, error } = await admin.from("articles").insert({
        user_id: site.user_id, website_id: siteId, kind: "update",
        keyword, old_title: oldTitle, type: detectIntent(oldTitle, keyword),
        status: "writing", started_at: new Date().toISOString(), attempts: 1, progress: 5, step: "Starting",
        wp_post_id: next.post.id, wp_post_url: next.post.link, wp_status: "publish",
        product_count: site.update_product_count, include_faq: site.update_include_faq,
      }).select("id").single();
      if (error) throw new Error(error.message);
      articleId = row.id;
      const remaining = next.remaining - 1 - await handledAhead(siteId, site.update_until);
      await patchSite({ update_cursor: next.post.date, update_remaining: Math.max(0, remaining), update_error: null });
    }
  } catch (e) {
    // Could not even pick a post (for example the WordPress login failed): show why and try again later.
    await patchSite({
      update_error: errText(e, 400),
      // Not the sleep time (that is only for completed posts): try again in a minute.
      update_next_run_at: inSeconds(60),
    });
    return;
  }
  if (articleId) await writeArticle(articleId);
  else await patchSite({ update_next_run_at: inSeconds(0) });
}

// A post address with a date in it (/2021/05/post-name/): such posts keep their date when updated.
const DATE_IN_URL = /\/(19|20)\d{2}\/\d{1,2}(\/|$)/;

/**
 * Posts this app already handled that are still inside the updater's range (newer than its
 * position, older than its start): posts updated before a "Start over" (their date became the
 * day of that update) and new articles it published before the start. They are subtracted
 * from "Posts left". Posts updated since the start are dated after it and not in the range.
 */
async function handledAhead(siteId: string, until: string): Promise<number> {
  const [{ data: updated }, { count: published }] = await Promise.all([
    admin.from("articles").select("wp_post_url")
      .eq("website_id", siteId).eq("kind", "update").eq("status", "completed").lt("finished_at", until),
    admin.from("articles").select("id", { count: "exact", head: true })
      .eq("website_id", siteId).eq("kind", "new").eq("status", "completed").eq("wp_status", "publish").lt("finished_at", until),
  ]);
  return (updated ?? []).filter((r) => !DATE_IN_URL.test(String(r.wp_post_url ?? ""))).length + (published ?? 0);
}

/**
 * The oldest published post not handled by this app yet, plus how many are left from there.
 * Only posts published before the updater started (update_until) count.
 */
async function wpNextOldPost(site: Row): Promise<{ post: Row; remaining: number } | null> {
  const { api, headers } = wp(site);
  // WordPress compares dates in the website's own time zone: read its offset from the newest post.
  const probe = await wpFetch(`${api}/posts?status=publish&per_page=1&_fields=date,date_gmt`, { headers });
  if (!probe.ok) throw new Error(await wpError(probe));
  const [newest] = await probe.json();
  if (!newest) return null;
  const offset = Date.parse(newest.date + "Z") - Date.parse(newest.date_gmt + "Z");
  const before = new Date(Date.parse(site.update_until) + offset).toISOString().slice(0, 19);
  let cursor: string | null = site.update_cursor ?? null;
  for (let round = 0; round < 10; round++) {
    // "after" is exclusive, so step one second back and skip the posts already handled.
    const after = cursor ? new Date(new Date(cursor + "Z").getTime() - 1000).toISOString().slice(0, 19) : null;
    const res = await wpFetch(
      `${api}/posts?status=publish&orderby=date&order=asc&per_page=20&_fields=id,date,link,slug,title` +
        `&before=${encodeURIComponent(before)}` + (after ? `&after=${encodeURIComponent(after)}` : ""),
      { headers },
    );
    if (!res.ok) throw new Error(await wpError(res));
    const posts: Row[] = await res.json();
    if (posts.length === 0) return null;
    const remaining = Number(res.headers.get("X-WP-Total") ?? posts.length);
    // Posts this app wrote or already updated are skipped.
    const { data: seen } = await admin.from("articles").select("wp_post_id")
      .eq("website_id", site.id).in("wp_post_id", posts.map((p) => p.id));
    const done = new Set((seen ?? []).map((r) => Number(r.wp_post_id)));
    // Posts skipped because Amazon had no products for them are not tried again.
    for (const id of Array.isArray(site.update_skipped) ? site.update_skipped : []) done.add(Number(id));
    const post = posts.find((p) => !done.has(Number(p.id)));
    if (post) return { post, remaining: remaining - posts.indexOf(post) };
    if (posts.length < 20) return null;
    cursor = String(posts[posts.length - 1].date);
    if (cursor === site.update_cursor) cursor = new Date(new Date(cursor + "Z").getTime() + 1000).toISOString().slice(0, 19);
  }
  return null;
}

/**
 * Replaces title, content and excerpt of an existing post and sets its date to now.
 * The URL (slug) and status stay as they are. If the website puts the date in its
 * post addresses (/2021/05/post-name/), the date is left alone, because changing
 * it would change the URL.
 */
function wpUpdatePost(site: Row, postId: number, title: string, content: string, excerpt: string, oldLink: string) {
  const dateInUrl = DATE_IN_URL.test(oldLink);
  return wpSave(site, postId, {
    title, content, excerpt,
    ...(dateInUrl ? {} : { date_gmt: new Date().toISOString().slice(0, 19) }),
  });
}

// ------------------------------------------------------------------ Amazon Creators API

type Product = {
  asin: string; title: string; features: string[]; brand: string; url: string; image: string;
  /** Amazon customer star rating and review count, when Amazon provides them. */
  rating: number | null; reviews: number | null;
};

// Credential version -> where to get the access token.
// 3.x = Login with Amazon (current). 2.x = older Cognito-based credentials.
const LWA: Record<string, string> = {
  "3.1": "https://api.amazon.com/auth/o2/token",
  "3.2": "https://api.amazon.co.uk/auth/o2/token",
  "3.3": "https://api.amazon.co.jp/auth/o2/token",
};
const COGNITO: Record<string, string> = {
  "2.1": "https://creatorsapi.auth.us-east-1.amazoncognito.com/oauth2/token",
  "2.2": "https://creatorsapi.auth.eu-south-2.amazoncognito.com/oauth2/token",
  "2.3": "https://creatorsapi.auth.us-west-2.amazoncognito.com/oauth2/token",
};

// A website uses one of the user's saved Amazon accounts (reusable across
// websites). Older websites may still carry their own credentials.
async function amazonCreds(site: Row): Promise<Row> {
  if (site.amazon_account_id) {
    const { data } = await admin.from("amazon_accounts").select("*")
      .eq("id", site.amazon_account_id).eq("user_id", site.user_id).maybeSingle();
    if (data) {
      return {
        amazon_credential_id: data.credential_id,
        amazon_credential_secret: data.credential_secret,
        amazon_version: data.version,
      };
    }
  }
  return site;
}

async function amazonAuthHeader(cfg: Row): Promise<string> {
  const v = String(cfg.amazon_version || "3.1");
  let res: Response;
  if (COGNITO[v]) {
    res = await fetch(COGNITO[v], {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: "Basic " + btoa(`${cfg.amazon_credential_id}:${cfg.amazon_credential_secret}`),
      },
      body: "grant_type=client_credentials&scope=creatorsapi/default",
    });
  } else {
    res = await fetch(LWA[v] ?? LWA["3.1"], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: cfg.amazon_credential_id,
        client_secret: cfg.amazon_credential_secret,
        scope: "creatorsapi::default",
      }),
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Amazon login failed (${res.status}). Check the Credential ID, Secret and Version of the Amazon account.`);
  }
  return COGNITO[v] ? `Bearer ${data.access_token}, Version ${v}` : `Bearer ${data.access_token}`;
}

// Each website has its own Creators API credentials and tracking ID.
// One request fetches 10 products; the article later keeps the best few.
async function searchAmazon(site: Row, keyword: string): Promise<Product[]> {
  const creds = await amazonCreds(site);
  if (!creds.amazon_credential_id || !creds.amazon_credential_secret) {
    throw new Error("This website has no Amazon Creators API account. Edit the website and choose or add one.");
  }
  const authorization = await amazonAuthHeader(creds);
  const base = ["images.primary.large", "itemInfo.title", "itemInfo.features", "itemInfo.byLineInfo"];
  const call = (resources: string[]) =>
    fetch("https://creatorsapi.amazon/catalog/v1/searchItems", {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json", "x-marketplace": site.marketplace },
      body: JSON.stringify({
        keywords: keyword.replace(/^\s*(the\s+)?(best|top)(\s+\d+)?\s+/i, ""),
        marketplace: site.marketplace,
        partnerTag: site.tracking_id,
        itemCount: 10,
        resources,
      }),
    });
  // Customer ratings are not available to every Associates account; if Amazon
  // rejects the request because of them, search again without ratings.
  let res = await call([...base, "customerReviews.starRating", "customerReviews.count"]);
  if (res.status === 400 || res.status === 403) {
    const plain = await call(base);
    if (plain.ok) res = plain;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.message ?? data?.errors?.[0]?.message ?? JSON.stringify(data).slice(0, 200);
    throw new Error(`Amazon product search failed (${res.status}): ${msg}`);
  }
  const items: Row[] = data?.searchResult?.items ?? [];
  return items.filter((i) => i?.asin && i?.itemInfo?.title?.displayValue).map((i) => ({
    asin: i.asin,
    title: i.itemInfo.title.displayValue,
    features: (i.itemInfo?.features?.displayValues ?? []).slice(0, 8),
    brand: i.itemInfo?.byLineInfo?.brand?.displayValue ?? "",
    url: i.detailPageURL ?? `https://${site.marketplace}/dp/${i.asin}?tag=${encodeURIComponent(site.tracking_id)}`,
    image: i.images?.primary?.large?.url ?? "",
    rating: Number(i.customerReviews?.starRating?.value) || null,
    reviews: Number(i.customerReviews?.count) || null,
  }));
}

// ------------------------------------------------------------------ OpenAI

/** A short fingerprint of one AI request: the same request gives the same key in every attempt. */
async function partKey(system: string, user: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${system}\n\u0000\n${user}`));
  return "ai:" + Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Provider answers that mean "busy, try again soon".
const BUSY_STATUS = new Set([429, 500, 502, 503, 504, 529]);
// Seconds to wait before each new try while the provider is busy (about 1 minute in all).
const BUSY_WAITS = [5, 10, 20, 30];

/**
 * One AI request. `complete` checks that the answer has what the article needs (for example a plan
 * with a title and products). Only a complete answer is saved for reuse: an incomplete one is
 * asked for again right away, and on the next retry, instead of being reused forever.
 */
async function askOpenAI(cfg: Row, system: string, user: string, complete?: (answer: Row) => boolean): Promise<Row> {
  // Answered in an earlier attempt of this article: reuse it instead of paying for it again.
  const key = cfg._parts ? await partKey(system, user) : "";
  const saved = key ? cfg._parts[key] : null;
  if (saved && typeof saved === "object" && (!complete || complete(saved))) return saved;
  let answer = await askOpenAIFresh(cfg, system, user);
  if (complete && !complete(answer)) {
    answer = await askOpenAIFresh(cfg, system, user); // one more try straight away
    if (!complete(answer)) throw new Error("The AI returned an incomplete article plan. Retry the keyword.");
  }
  if (key) {
    cfg._parts[key] = answer;
    // Saving must never fail the article: at worst the part is asked for again on a retry.
    try {
      await cfg._savePart?.(key, answer);
    } catch { /* ignore */ }
  }
  return answer;
}

async function askOpenAIFresh(cfg: Row, system: string, user: string): Promise<Row> {
  // Works with OpenAI and any OpenAI-compatible provider (custom base URL).
  const base = String(cfg.openai_base_url || "https://api.openai.com/v1").trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(base)) throw new Error("The AI API base URL in Settings must start with https://");
  // Time limit for one AI request. Requests are small now, so one that takes this
  // long is stuck; it is retried once, then the keyword fails with a clear message.
  const limit = Number(Deno.env.get("AI_TIMEOUT_SECONDS") ?? 170);
  const call = (jsonMode: boolean) =>
    fetch(`${base}/chat/completions`, {
      signal: AbortSignal.timeout(limit * 1000),
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.openai_api_key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.openai_model || "gpt-4o-mini",
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
  let res: Response;
  try {
    let jsonMode = true;
    res = await call(jsonMode);
    // Some providers do not support JSON mode; ask again without it.
    if (res.status === 400 || res.status === 422) {
      jsonMode = false;
      res = await call(jsonMode);
    }
    // Busy (too many requests at once, peak load, server error): wait a little longer each time,
    // or as long as the provider asks, then try again, up to 4 times. A refused request costs nothing.
    for (let i = 0; i < BUSY_WAITS.length && BUSY_STATUS.has(res.status); i++) {
      await res.body?.cancel();
      const asked = Number(res.headers.get("retry-after")) || BUSY_WAITS[i];
      await new Promise((r) => setTimeout(r, (Math.min(asked, 30) + Math.random() * 3) * 1000));
      res = await call(jsonMode);
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "TimeoutError") {
      throw new Error(`The AI model took longer than ${limit} seconds to answer. Click Retry, or choose a faster model in Settings.`);
    }
    throw new Error(`Could not reach the AI provider at ${new URL(base).host}. Check the API base URL in Settings.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.error?.message ?? (typeof data?.error === "string" ? data.error : "request failed");
    // Names the address that was called, so a wrong base URL in Settings is easy to spot.
    throw new Error(`AI provider error (${res.status}) from ${new URL(base).host}, model ${cfg.openai_model}: ${detail}`);
  }
  // Add up the tokens the provider reports, for the Statistics page.
  if (cfg._usage && data?.usage) {
    cfg._usage.in += Number(data.usage.prompt_tokens) || 0;
    cfg._usage.out += Number(data.usage.completion_tokens) || 0;
  }
  const text = String(data?.choices?.[0]?.message?.content ?? "");
  try {
    // Tolerates code fences or extra words around the JSON object.
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    throw new Error("The AI returned an answer that could not be read. Retry the keyword.");
  }
}

// How every article should read. Kept short on purpose: it is sent with every
// AI request, so each extra line here costs tokens on every article.
const STYLE = [
  "You are a veteran product reviewer and editor. Write like a knowledgeable friend: specific, practical, honest.",
  "Rules: lead with what the reader needs; explain what a feature means in real use; vary sentence length; 2-4 sentences per paragraph; active voice; address the reader as 'you'; give honest trade-offs. No filler or cliches ('look no further', 'game-changer', 'when it comes to', 'dive in', 'elevate', 'in conclusion'), no hype, no exclamation marks, no emojis.",
  "SEO: use the exact keyword naturally in the first 100 words and once in a subheading; elsewhere use natural variations. Never stuff keywords.",
  "HTML fragments may use only: p, h3, ul, ol, li. No h1 or h2, links, images or markdown. Never bold or italicise anything: no strong, b, em or i tags, and never highlight the keyword.",
  "Titles never contain a year.",
  "Never write an affiliate disclosure or disclaimer (for example 'we may earn affiliate fees' or 'as an Amazon Associate').",
  "Reply with one JSON object only, in the requested shape.",
].join("\n");

const REVIEW_RULES =
  "\nUse only the product facts given. Never invent prices, ratings, test results or specifications, " +
  "and never claim to have bought or tested a product. Drawbacks must be real.";

type Draft = { title: string; html: string; excerpt: string };
type Report = (step: string, progress: number) => PromiseLike<unknown>;

// An article is written as one short "plan" request followed by a few small
// requests that run at the same time. This is far quicker than one huge request,
// and a slow or failed part is retried on its own.
// At most this many AI requests of one article run at the same time. The scheduler counts on it:
// it lets ai_max_parallel / 3 articles write at once (see migration 018).
const SECTIONS_AT_ONCE = 3;

async function inParallel<T>(jobs: (() => Promise<T>)[], report: Report): Promise<T[]> {
  let done = 0;
  let next = 0;
  const out: T[] = new Array(jobs.length);
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      try {
        out[i] = await jobs[i]();
      } catch {
        await new Promise((r) => setTimeout(r, 10_000));
        out[i] = await jobs[i](); // one retry; parts that already succeeded are kept for the article's retry
      }
      done++;
      await report(`Writing sections (${done}/${jobs.length})`, 45 + Math.round((33 * done) / jobs.length));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SECTIONS_AT_ONCE, jobs.length) }, worker));
  return out;
}

const para = (text: unknown) => (text ? `<p>${esc(String(text))}</p>\n` : "");
/** AI-written HTML with any bold or italic markup removed, so keywords are never highlighted. */
const plain = (html: unknown) => String(html ?? "").replace(/<\/?(strong|b|em|i)(\s[^>]*)?>/gi, "");

/**
 * The intro is written in its own request, one paragraph per point, so it
 * reliably reaches about 300-400 words (as one field of a bigger request the AI
 * kept it near 150). Runs at the same time as the other sections.
 */
async function writeIntro(cfg: Row, context: string, points: string[], rules = "", words = [55, 75]): Promise<Row> {
  const [lo, hi] = words;
  const sentences = hi <= 55 ? "2-3" : "3-4";
  return await askOpenAI(cfg, STYLE + rules,
    context + `Write the introduction of this article: exactly ${points.length} paragraphs, in this order:\n` +
      points.map((p, i) => `${i + 1}. ${p}`).join("\n") +
      `\nEach paragraph is plain text of ${lo}-${hi} words (${sentences} sentences). Together they make about ${points.length * Math.round((lo + hi) / 2)} words. ` +
      `Use the exact keyword once in the first paragraph. No headings.\n` +
      `JSON shape: {"paragraphs": string[] (exactly ${points.length})}`);
}
function introHtml(intro: Row): string {
  const parts = Array.isArray(intro?.paragraphs) ? intro.paragraphs : [];
  return parts.map((p: unknown) => para(plain(p))).join("");
}

function faqHtml(heading: unknown, faq: unknown) {
  if (!Array.isArray(faq) || faq.length === 0) return "";
  return `<h2>${esc(String(heading || "Frequently Asked Questions"))}</h2>\n` +
    faq.map((f: Row) => `<h3>${esc(String(f.q ?? ""))}</h3>\n<p>${esc(String(f.a ?? ""))}</p>`).join("\n") + "\n";
}
const FAQ_SHAPE = `"faq": [{"q": string, "a": string (30-50 words, direct answer first)}] (5 real questions people ask), `;

// Informative articles mix formats so they are easy to scan: short paragraphs,
// bullet lists, numbered steps and comparison tables. Reviews keep their own layout.
const INFO_RULES =
  "\nInformative article rules: keep paragraphs short, 2-3 sentences and at most 50 words each. " +
  "Besides p, h3, ul, ol and li you may use table, thead, tbody, tr, th and td for a table (no attributes or styles).";
const SECTION_FORMATS: Record<string, string> = {
  table: "one short lead-in paragraph, then a table (3-6 rows, 2-4 columns, header row in thead) of real, useful facts, then one short paragraph on what it means",
  bullets: "one short lead-in paragraph, then a bullet list (ul) of 4-6 points, each one or two sentences, then one short paragraph",
  steps: "one short lead-in paragraph, then numbered steps (ol) of 4-7 clear actions in order, then one short tip paragraph",
  mixed: "2 short paragraphs, then an h3 followed by a short bullet list (ul) of 3-5 points",
  paragraphs: "3-4 short paragraphs of 2-3 sentences each, with one h3 subheading if it helps",
};
/** The format of each section, making sure an article has a table, a bullet list and numbered steps. */
function sectionFormats(outline: Row[]): string[] {
  const picked = outline.map((s) => {
    const f = String(s.format ?? "").toLowerCase();
    return f in SECTION_FORMATS ? f : "paragraphs";
  });
  for (const f of ["table", "bullets", "steps"]) {
    if (picked.includes(f)) continue;
    // Convert a plain section (never the first one, which sets the scene).
    let i = picked.findIndex((x, n) => n > 0 && x === "paragraphs");
    if (i < 0) i = picked.findIndex((x, n) => n > 0 && x === "mixed");
    if (i >= 0) picked[i] = f;
  }
  return picked;
}
/** Wraps tables the way the WordPress block editor does, so themes style them. */
const wpTables = (html: string) =>
  html.replace(/<table(\s[^>]*)?>/gi, '<figure class="wp-block-table"><table>').replace(/<\/table>/gi, "</table></figure>");

async function writeInformative(cfg: Row, site: Row, keyword: string, withFaq: boolean, report: Report): Promise<Draft> {
  await report("Planning article", 35);
  const plan = await askOpenAI(
    cfg,
    STYLE,
    `Plan an informative article in ${site.language} for the keyword "${keyword}". ` +
      `Cover what a searcher of this keyword wants to know, in the order they need it.\n` +
      `JSON shape: {"title": string (creative and specific, 50-60 characters including spaces, keyword near the start, every word capitalised, abbreviations in capitals such as UV, RV, LED), ` +
      `"meta_description": string (140-155 characters, includes the keyword), ` +
      `"outline": [{"heading": string, "brief": string (max 20 words: what the section covers), ` +
      `"format": "table" | "bullets" | "steps" | "mixed" | "paragraphs" (a table for comparisons, sizes, costs or specs; ` +
      `steps for a how-to; bullets for tips, signs, causes, pros and cons)}] ` +
      `(5-6 sections, no FAQ or conclusion; use at least one table, one bullets and one steps section), ` +
      (withFaq ? `"faq_heading": string, ` : "") + `"conclusion_heading": string}`,
    (p) => Boolean(p.title) && Array.isArray(p.outline) && p.outline.length > 0,
  );
  const outline: Row[] = plan.outline.slice(0, 6);
  const formats = sectionFormats(outline);
  const context = `Article "${plan.title}", keyword "${keyword}", language ${site.language}. ` +
    `Sections: ${outline.map((s) => s.heading).join(" | ")}\n`;

  const [intro, closing, ...sections] = await inParallel<Row>([
    () => writeIntro(cfg, context, [
      "Answer the main question of the keyword straight away, in plain words.",
      "Explain why this matters to the reader and what goes wrong when it is ignored.",
      "Say who this article is for and in which situations the answer changes.",
      "Describe the most common mistake or misunderstanding about this topic and the better approach.",
      "Give one practical tip or concrete fact the reader can use right away.",
      "Tell the reader what the following sections cover, in a natural sentence, not a list.",
    ], INFO_RULES, [35, 50]),
    () => askOpenAI(cfg, STYLE + INFO_RULES,
      context + `Write the closing parts.\nJSON shape: {` + (withFaq ? FAQ_SHAPE : "") +
        `"conclusion_html": string (60-90 words in 2 short paragraphs: the key takeaway and a next step)}`),
    ...outline.map((s, i) => () => askOpenAI(cfg, STYLE + INFO_RULES,
      context + `Write only the section "${s.heading}" (${s.brief}). Do not repeat the heading or cover other sections.\n` +
        `Format: ${SECTION_FORMATS[formats[i]]}.\n` +
        `JSON shape: {"html": string (130-220 words of HTML)}`)),
  ], report);

  let html = introHtml(intro);
  outline.forEach((s, i) => { html += `<h2>${esc(String(s.heading ?? ""))}</h2>\n${wpTables(plain(sections[i]?.html))}\n`; });
  if (withFaq) html += faqHtml(plan.faq_heading, closing.faq);
  html += `<h2>${esc(String(plan.conclusion_heading || "Final Thoughts"))}</h2>\n${plain(closing.conclusion_html)}`;
  return { title: String(plan.title), html, excerpt: String(plan.meta_description ?? "") };
}

// Numbered title patterns. One is picked at random for each article, so a
// website's titles do not all start with "Top N". <kw> is the keyword.
const TITLE_PATTERNS = [
  `"N Best <kw> for ..."`,
  `"Top N <kw> for ..."`,
  `"N <kw> Picks for ..."`,
  `"Top N <kw> Picks ..."`,
  `"The N Best <kw> ..."`,
  `"Best <kw>: N Top Picks for ..."`,
  `"N Top-Rated <kw> for ..."`,
  `"N <kw> Worth Buying for ..."`,
  `"<kw>: N Best Options for ..."`,
  `"N Best <kw> That ..."`,
  `"Our N Favorite <kw> for ..."`,
  `"N Must-Have <kw> for ..."`,
];
// Chosen from the keyword (not at random), so a retry sends the very same request and reuses its saved answer.
function titlePattern(count: number, keyword: string): string {
  let h = 0;
  for (const ch of keyword) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const pick = TITLE_PATTERNS[h % TITLE_PATTERNS.length];
  return pick.replace(/\bN\b/g, String(count));
}

// Review layout: intro (3-5 paragraphs), "at a glance" table, numbered reviews
// (image, button, one detail paragraph, likes, improvements, one closing
// paragraph), buying guide, optional FAQ, conclusion.
async function writeReview(
  cfg: Row, site: Row, keyword: string, products: Product[], wanted: number, withFaq: boolean, report: Report,
): Promise<Draft> {
  const count = Math.max(1, Math.min(wanted, products.length, 10));
  const english = /^english$/i.test(String(site.language).trim());
  // Product facts are trimmed: long feature lists cost tokens without improving the text.
  const facts = (p: Product, features: number, chars: number) => ({
    asin: p.asin, name: p.title.slice(0, 140), brand: p.brand,
    features: p.features.slice(0, features).map((f) => f.slice(0, chars)),
    ...(p.rating ? { rating: p.rating, reviews: p.reviews } : {}),
  });

  // 1) Plan: choose the best products and write the short framing parts.
  await report("Choosing the best products", 35);
  const plan = await askOpenAI(
    cfg,
    STYLE + REVIEW_RULES,
    `Plan a product roundup in ${site.language} for the keyword "${keyword}".\n` +
      `Pick the ${count} best of these Amazon products: they must match the keyword, differ from each other ` +
      `(no colour or size variants) and cover different needs or budgets. Best first. Keep each asin exactly.\n` +
      `Products: ${JSON.stringify(products.map((p) => facts(p, 4, 110)))}\n` +
      `JSON shape: {"title": string (creative, click-worthy and SEO-friendly, 50-60 characters including spaces, every word capitalised; ` +
      `it MUST contain the number ${count} and the keyword, and it MUST follow this pattern: ${titlePattern(count, keyword)}` +
      `Fill the "..." with a specific benefit, use or audience that fits these products; do not repeat a word such as "Best" twice. ` +
      `The title must read as correct, natural English: after a number greater than 1 make the keyword's product noun plural ` +
      `("5 Best Tankless Water Heaters for RV", not "5 Best Tankless Water Heater for RV") and drop words like "reviews" from the keyword; ` +
      `write abbreviations in capitals (UV, RV, LED, USB, TV); ` +
      `no generic "Reviews & Buyer's Guide" ending), ` +
      `"meta_description": string (140-155 characters, includes the keyword and the number ${count}), ` +
      `"glance_heading": string (like "Our Top ${count} <keyword> Picks at a Glance"), ` +
      `"reviews_heading": string (like "Top ${count} <keyword>: Detailed Reviews"), ` +
      `"buying_guide_heading": string, ` + (withFaq ? `"faq_heading": string, ` : "") + `"conclusion_heading": string, ` +
      (english ? "" : `"labels": {"product": string, "rating": string, "view_on_amazon": string, "check_price": string, "what_we_like": string, "what_could_be_improved": string} (these UI words in ${site.language}), `) +
      `"picks": [{"asin": string, "name": string (clean short product name with brand, max 65 characters), ` +
      `"best_for": string (max 6 words), "angle": string (max 18 words: what sets it apart from the other picks)}] (exactly ${count})}`,
    (p) => Boolean(p.title) && Array.isArray(p.picks),
  );

  const byAsin = new Map(products.map((p) => [p.asin, p]));
  const picks: { p: Product; r: Row }[] = [];
  for (const r of plan.picks) {
    const p = byAsin.get(String(r.asin));
    if (p && !picks.some((x) => x.p.asin === p.asin) && picks.length < count) picks.push({ p, r });
  }
  if (picks.length === 0) {
    // The AI named product ids that are not in the Amazon results. Instead of failing, use the
    // top results in Amazon's own order, with their listed names.
    for (const p of products) {
      if (picks.length >= count) break;
      picks.push({ p, r: { asin: p.asin, name: p.title.slice(0, 65), best_for: "", angle: "" } });
    }
  }
  if (picks.length === 0) throw new Error("Amazon returned no products for \"" + keyword + "\".");
  const name = (x: { p: Product; r: Row }) => esc(String(x.r.name ?? x.p.title).slice(0, 90));
  const context = `Article "${plan.title}", keyword "${keyword}", language ${site.language}. Picks: ` +
    picks.map((x, i) => `${i + 1}) ${x.r.name ?? x.p.title} - ${x.r.best_for ?? ""}`).join("; ") + "\n";

  // 2) Everything else at the same time: one small request per product, plus one for the closing parts.
  // The whole article aims at 1,600-1,800 words (models tend to write a little over the ranges asked for).
  // Only the product reviews are sized for that: the intro, buying guide, FAQ and conclusion keep their
  // own sizes, and what is left is shared by the reviews.
  const aroundReviews = 170 + 350 + (withFaq ? 250 : 0) + 75 + 40; // intro, buying guide, FAQ, conclusion, headings
  const perPickLabels = 32; // product name, table row, buttons and list labels of one review
  const perPick = Math.max(110, Math.min(260, Math.round((1730 - aroundReviews - perPickLabels * picks.length) / picks.length)));
  const detailWords = Math.round(perPick * 0.42);
  const likeCount = perPick >= 190 ? 4 : 3;
  const closingWords = Math.max(22, perPick - detailWords - likeCount * 11 - 22);
  const range = (n: number, spread: number) => `${Math.max(10, n - spread)}-${n + spread}`;

  const [intro, closing, ...reviews] = await inParallel<Row>([
    () => writeIntro(cfg, context, [
      "Describe the buyer's problem and who this guide is for, using the keyword naturally.",
      "Name the two or three factors that matter most when choosing this kind of product, and the most common buying mistake.",
      "Explain how these picks were chosen: from Amazon listings, their features and specifications, and customer ratings where available. Do not claim hands-on testing.",
      `Preview the top pick (${picks[0].r.name ?? picks[0].p.title}) and why it leads the list, then say in a natural sentence what the guide covers next.`,
    ], REVIEW_RULES, [35, 50]),
    () => askOpenAI(cfg, STYLE + REVIEW_RULES,
      context + `Write the closing parts. The buying guide explains how to choose in general; it does not review the picks.\n` +
        `JSON shape: {"buying_guide_html": string (300-400 words; 3-4 h3 subsections on the factors that decide a good purchase), ` +
        (withFaq ? FAQ_SHAPE : "") +
        `"conclusion_html": string (60-90 words: best overall pick, best alternative, and why)}`),
    ...picks.map((x) => () => askOpenAI(cfg, STYLE + REVIEW_RULES,
      context + `Write the review of this one pick only (${x.r.angle ?? ""}). Be precise: every sentence gives a concrete fact ` +
        `or what it means in use; no repetition, no filler, do not restate the product name.\n` +
        `Facts: ${JSON.stringify(facts(x.p, 5, 160))}\n` +
        `JSON shape: {"detail": string (ONE paragraph of plain text, ${range(detailWords, 8)} words: what it is and the features that matter in use), ` +
        `"likes": string[] (exactly ${likeCount} specific benefits, max 12 words each), ` +
        `"improvements": string[] (exactly 2 honest drawbacks, max 12 words each), ` +
        `"closing": string (ONE paragraph of plain text, ${range(closingWords, 6)} words: who should buy it and who should skip it)}`)),
  ], report);

  // 3) Build the page.
  const L = {
    product: "Product", rating: "Rating", view_on_amazon: "View on Amazon", check_price: "Check Price",
    what_we_like: "What We Like", what_could_be_improved: "What Could Be Improved",
    ...Object.fromEntries(Object.entries(plan.labels ?? {}).filter(([, v]) => typeof v === "string" && v)),
  } as Record<string, string>;
  const link = (p: Product, inner: string, style = "") =>
    `<a href="${esc(p.url)}" target="_blank" rel="nofollow sponsored noopener"${style ? ` style="${style}"` : ""}>${inner}</a>`;
  const button = "display:inline-block;background-color:#1f2937;color:#ffffff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:600";
  const li = (items: unknown) =>
    (Array.isArray(items) ? items : []).map((x) => `<li>${esc(String(x))}</li>`).join("");
  // Only real Amazon customer ratings are shown; nothing is made up.
  const stars = (p: Product) =>
    p.rating ? `${p.rating.toFixed(1)}/5${p.reviews ? ` (${p.reviews.toLocaleString("en-US")})` : ""}` : "";
  const anyRating = picks.some(({ p }) => p.rating);

  // The affiliate disclaimer is added at the bottom of the article (see writeArticle).
  let html = introHtml(intro);

  html += `<h2>${esc(String(plan.glance_heading || `Our Top ${picks.length} Picks at a Glance`))}</h2>\n` +
    `<table><tr><th></th><th>${esc(L.product)}</th>${anyRating ? `<th>${esc(L.rating)}</th>` : ""}<th></th></tr>` +
    picks.map((x) =>
      `<tr><td>${x.p.image ? `<img src="${esc(x.p.image)}" alt="${name(x)}" style="width:64px;height:auto" />` : ""}</td>` +
      `<td>${link(x.p, `<strong>${name(x)}</strong>`)}${x.r.best_for ? `<br /><em>${esc(String(x.r.best_for))}</em>` : ""}</td>` +
      (anyRating ? `<td>${stars(x.p)}</td>` : "") +
      `<td>${link(x.p, esc(L.check_price), button + ";white-space:nowrap")}</td></tr>`
    ).join("") + `</table>\n`;

  html += `<h2>${esc(String(plan.reviews_heading || `Top ${picks.length} Detailed Reviews`))}</h2>\n`;
  picks.forEach((x, i) => {
    const r = reviews[i] ?? {};
    html += `<h3>${i + 1}. ${name(x)}</h3>\n`;
    if (x.p.image) {
      html += `<p style="text-align:center">${link(x.p, `<img src="${esc(x.p.image)}" alt="${name(x)}" style="max-width:340px;width:100%;height:auto" />`)}</p>\n`;
    }
    html += `<p style="text-align:center">${link(x.p, esc(L.view_on_amazon), button)}</p>\n`;
    if (x.p.rating) html += `<p style="text-align:center"><strong>${esc(L.rating)}: ${stars(x.p)}</strong></p>\n`;
    html += para(r.detail);
    html += `<p><strong>${esc(L.what_we_like)}:</strong></p>\n<ul>${li(r.likes)}</ul>\n`;
    html += `<p><strong>${esc(L.what_could_be_improved)}:</strong></p>\n<ul>${li(r.improvements)}</ul>\n`;
    html += para(r.closing);
  });

  html += `<h2>${esc(String(plan.buying_guide_heading || "Buying Guide"))}</h2>\n${plain(closing.buying_guide_html)}\n`;
  if (withFaq) html += faqHtml(plan.faq_heading, closing.faq);
  html += `<h2>${esc(String(plan.conclusion_heading || "Final Verdict"))}</h2>\n${plain(closing.conclusion_html)}`;
  return { title: String(plan.title), html, excerpt: String(plan.meta_description ?? "") };
}

/** The [amazon ...] shortcode of the Azon Lite plugin; the plugin fills in the products on the website. */
function amazonShortcode(layout: "table" | "list", keyword: string, items: number): string {
  // Quotes, brackets and tags would break the shortcode.
  const words = keyword.replace(/["\u201c\u201d\[\]<>]/g, " ").replace(/\s+/g, " ").trim();
  return `[amazon layout="${layout}" min_rating="4" keywords="${words}" items="${items}"]`;
}

/**
 * Power Saving money article: the AI writes only the title, intro, buying guide and (if chosen) the FAQ,
 * in two requests. The product table and the detailed reviews are two plugin shortcodes.
 */
async function writePowerSaving(
  cfg: Row, site: Row, keyword: string, searchKeyword: string, wanted: number, withFaq: boolean, report: Report,
): Promise<Draft> {
  const count = Math.max(1, Math.min(wanted, 10));
  const rules = STYLE + REVIEW_RULES +
    " The product list is added automatically and you do not see it: never name a brand, model or specific product.";
  const context = `Product roundup of ${count} picks, keyword "${keyword}", language ${site.language}.\n`;

  await report("Writing the intro and buying guide", 45);
  const [top, closing] = await inParallel<Row>([
    () => askOpenAI(cfg, rules,
      context + `Write the title, the meta description and the introduction.\n` +
        `The introduction is exactly 4 paragraphs of plain text, 35-50 words each (2-3 sentences), in this order:\n` +
        `1. Describe the buyer's problem and who this guide is for, using the exact keyword once.\n` +
        `2. Name the two or three factors that matter most when choosing this kind of product, and the most common buying mistake.\n` +
        `3. Explain how these picks were chosen: from Amazon listings with a customer rating of about 4 stars or higher. Do not claim hands-on testing.\n` +
        `4. Say in natural sentences what comes next: a quick comparison table, the detailed reviews and a buying guide.\n` +
        `JSON shape: {"title": string (creative, click-worthy and SEO-friendly, 50-60 characters including spaces, every word capitalised; ` +
        `it MUST contain the number ${count} and the keyword, and it MUST follow this pattern: ${titlePattern(count, keyword)}. ` +
        `Fill the "..." with a specific benefit, use or audience; do not repeat a word such as "Best" twice. ` +
        `Correct, natural English: after a number greater than 1 make the product noun plural and drop words like "reviews" from the keyword; ` +
        `write abbreviations in capitals (UV, RV, LED, USB, TV)), ` +
        `"meta_description": string (140-155 characters, includes the keyword and the number ${count}), ` +
        `"paragraphs": string[] (exactly 4)}`,
      (p) => Boolean(p.title) && Array.isArray(p.paragraphs) && p.paragraphs.length > 0),
    () => askOpenAI(cfg, rules,
      context + `Write the closing parts. The buying guide explains how to choose in general.\n` +
        `JSON shape: {"buying_guide_heading": string, ` +
        `"buying_guide_html": string (300-400 words; 3-4 h3 subsections on the factors that decide a good purchase)` +
        (withFaq ? `, "faq_heading": string, ${FAQ_SHAPE.replace(/, $/, "")}` : "") + `}`,
      (p) => Boolean(p.buying_guide_html)),
  ], report);

  // The headings already say "Top" and "Picks", so "best" and similar words are left out of the keyword.
  const topic = esc(capitalize(productKeyword(keyword)));
  const html = introHtml(top) +
    `<h2>Our Top ${count} ${topic} Picks At A Glance</h2>\n\n${amazonShortcode("table", searchKeyword, count)}\n\n` +
    // Becomes an H3: only the first H2 of an article stays an H2 (singleH2).
    `<h2>Top ${count} ${topic}: Detailed Reviews</h2>\n\n${amazonShortcode("list", searchKeyword, count)}\n\n` +
    `<h2>${esc(String(closing.buying_guide_heading || "Buying Guide"))}</h2>\n${plain(closing.buying_guide_html)}\n` +
    (withFaq ? faqHtml(closing.faq_heading, closing.faq) : "");
  return { title: String(top.title), html, excerpt: String(top.meta_description ?? "") };
}

// ------------------------------------------------------------------ WordPress

function wp(site: Row) {
  if (!/^https?:\/\//i.test(site.url)) throw new Error("The website URL must start with https://");
  if (!site.wp_username || !site.wp_app_password) {
    throw new Error("Add the WordPress username and application password for this website.");
  }
  return {
    api: site.url.replace(/\/+$/, "") + "/wp-json/wp/v2",
    headers: {
      Authorization: "Basic " + btoa(`${site.wp_username}:${site.wp_app_password}`),
      "Content-Type": "application/json",
    },
  };
}

/**
 * fetch() for WordPress that keeps POST a POST across redirects. A site saved
 * as http:// that redirects to https:// (or to www.) would otherwise have its
 * save request silently turned into a read: WordPress answers with the old post
 * and the article looks "updated" while nothing changed on the site.
 */
async function wpFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let target = url;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(target, { ...init, redirect: "manual" });
    const next = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !next) return res;
    target = new URL(next, target).toString();
  }
  throw new Error("WordPress redirected too many times. Check the website URL (https:// and www).");
}

/**
 * Post HTML with visible tags removed: "&lt;h3&gt;keyword&lt;/h3&gt; The ..." (stored escaped, so it
 * shows as text) loses the heading, and any other escaped tag (&lt;strong&gt;) is removed.
 * Real HTML tags and text like "&lt; 20 lb" are not touched.
 */
function removeVisibleTags(html: string): string {
  const escTag = /&lt;\/?[a-z][a-z0-9]*\b(?:(?!&gt;)[^<])*&gt;/gi;
  const escHeading = /&lt;h([1-6])\b(?:(?!&gt;)[^<])*&gt;[^<]*?&lt;\/h\1\s*&gt;/gi;
  const strip = (x: string) => x.replace(escTag, " ").replace(/[ \t]{2,}/g, " ").trim();
  // Each piece of text between real tags (one paragraph or list item) is cleaned on its own:
  // a heading is dropped only when other text is left there, otherwise its words are kept.
  return html.replace(/>([^<]+)</g, (whole, text: string) => {
    if (!/&lt;\/?[a-z]/i.test(text)) return whole;
    return ">" + (strip(text.replace(escHeading, " ")) || strip(text)) + "<";
  });
}

/** Finds this website's posts and drafts with visible tags and saves them cleaned (content only, date unchanged). */
async function cleanVisibleTags(site: Row, dryRun: boolean) {
  const { api, headers } = wp(site);
  const ids = new Set<number>();
  for (const term of ["&lt;/", "&lt;h"]) {
    for (let page = 1; page <= 50; page++) {
      const res = await wpFetch(
        `${api}/posts?status=publish,draft,future,pending&per_page=100&page=${page}&_fields=id&search=${encodeURIComponent(term)}`,
        { headers },
      );
      if (res.status === 400) break; // past the last page
      if (!res.ok) throw new Error(await wpError(res));
      const rows: Row[] = await res.json();
      rows.forEach((r) => ids.add(Number(r.id)));
      if (rows.length < 100) break;
    }
  }
  let fixed = 0;
  const failed: string[] = [];
  const samples: string[] = [];
  const started = Date.now();
  let left = 0;
  for (const id of ids) {
    if (Date.now() - started > 110_000) { left++; continue; } // run again for the rest
    try {
      const res = await wpFetch(`${api}/posts/${id}?context=edit&_fields=id,content`, { headers });
      if (!res.ok) throw new Error(await wpError(res));
      const raw = String((await res.json())?.content?.raw ?? "");
      const clean = removeVisibleTags(raw);
      if (clean === raw) continue;
      if (dryRun && samples.length < 4) {
        const at = raw.search(/&lt;\/?[a-z]/i);
        samples.push(`${id}: …${raw.slice(Math.max(0, at - 80), at + 160)}…`);
      }
      if (!dryRun) {
        const save = await wpFetch(`${api}/posts/${id}`, { method: "POST", headers, body: JSON.stringify({ content: clean }) });
        if (!save.ok) throw new Error(await wpError(save));
      }
      fixed++;
    } catch (e) {
      failed.push(`${id}: ${errText(e, 120)}`);
    }
  }
  return { matched: ids.size, fixed, left, failed: failed.slice(0, 5), failed_count: failed.length, samples };
}

async function wpError(res: Response): Promise<string> {
  const data = await res.json().catch(() => null);
  return `WordPress replied ${res.status}: ${data?.message ?? "request failed"}`;
}

function wpCreatePost(
  site: Row, title: string, content: string, excerpt: string, categoryId?: number | null, keyword?: string,
) {
  return wpSave(site, null, {
    title, content, excerpt, status: site.post_status,
    // Short keyword-based URL (WordPress cleans it up), better for SEO than the full title.
    ...(keyword ? { slug: keyword } : {}),
    ...(categoryId ? { categories: [Number(categoryId)] } : {}),
  });
}

/** Creates a post (postId null) or updates one. Throws unless WordPress confirms the save. */
async function wpSave(site: Row, postId: number | null, fields: Row) {
  const { api, headers } = wp(site);
  const res = await wpFetch(postId ? `${api}/posts/${postId}` : `${api}/posts`, {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
  if (!res.ok) throw new Error(await wpError(res));
  const post = await res.json();
  // A real save returns the post; a list or nothing means it never reached WordPress as a save.
  if (!post?.id || Array.isArray(post)) {
    throw new Error(`WordPress did not confirm the ${postId ? "update" : "new post"}. Check the website URL (https:// and www).`);
  }
  return post as { id: number; link: string; status: string };
}

// All categories of the website, read live from WordPress (up to 1000).
async function wpCategories(site: Row) {
  const { api, headers } = wp(site);
  const all: { id: number; name: string; parent: number }[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await wpFetch(`${api}/categories?per_page=100&page=${page}&orderby=name&_fields=id,name,parent`, { headers });
    if (!res.ok) throw new Error(await wpError(res));
    const batch = await res.json();
    all.push(...batch);
    if (batch.length < 100) break;
  }
  const names = new Map(all.map((c) => [c.id, c.name]));
  return all
    .map((c) => ({ id: c.id, name: unesc(c.parent && names.has(c.parent) ? `${names.get(c.parent)} › ${c.name}` : c.name) }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

// Checks the WordPress login and whether that user may publish posts.
async function wpMe(site: Row) {
  const { api, headers } = wp(site);
  let res: Response;
  try {
    res = await wpFetch(`${api}/users/me?context=edit&_fields=name,capabilities`, { headers });
  } catch {
    throw new Error("Could not reach the website. Check the WordPress URL.");
  }
  if (!res.ok) throw new Error(await wpError(res));
  const me = await res.json().catch(() => null);
  if (!me?.name) throw new Error("The website answered, but not like WordPress. Check the URL and that the REST API is enabled.");
  return { name: String(me.name), canPublish: Boolean(me.capabilities?.publish_posts) };
}

async function wpCount(site: Row, status: string): Promise<number> {
  const { api, headers } = wp(site);
  const res = await wpFetch(`${api}/posts?status=${status}&per_page=1&_fields=id`, { headers });
  if (!res.ok) throw new Error(await wpError(res));
  return Number(res.headers.get("X-WP-Total") ?? 0);
}

async function syncCounts(site: Row) {
  const now = new Date().toISOString();
  try {
    const [published, drafts] = await Promise.all([wpCount(site, "publish"), wpCount(site, "draft")]);
    await admin.from("websites")
      .update({ wp_published: published, wp_drafts: drafts, wp_synced_at: now, wp_error: null })
      .eq("id", site.id);
    return { ok: true, published, drafts };
  } catch (e) {
    const error = errText(e, 300);
    await admin.from("websites").update({ wp_synced_at: now, wp_error: error }).eq("id", site.id);
    return { ok: false, error };
  }
}

// ------------------------------------------------------------------ helpers

function esc(s: string) {
  const t = plainText(s);
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
/**
 * Plain text from a field that should hold no markup. The AI sometimes puts HTML in it anyway
 * (e.g. "<h3>swimmies for 2 year old</h3> The AEOCOO ..."), which would show as visible tags.
 * A heading inside such a field is dropped (it repeats the keyword); any other tag is removed.
 * Encoded tags (&lt;h3&gt;) are treated the same. A "<" not followed by a letter ("< 20 lb") is kept.
 */
function plainText(s: string): string {
  const t = unesc(String(s ?? ""));
  if (!/<\/?[a-z]/i.test(t)) return t;
  const strip = (x: string) => x.replace(/<\/?[a-z][^>]*>/gi, " ").replace(/\s{2,}/g, " ").trim();
  // The heading is dropped only when other text is left; a field that is all heading keeps its words.
  const noHeadings = strip(t.replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi, " "));
  return noHeadings || strip(t);
}
// WordPress sends names like "Home &amp; Garden".
function unesc(s: string) {
  return s.replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
function countWords(html: string) {
  return html.replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;
}

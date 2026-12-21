import { useState } from "react";
import { Link } from "react-router-dom";
import { resumeAi, sleepLabel, supabase, syncSite, useLive, type Site } from "../lib";
import { Button, Card, ConfirmDialog, LiveStatus, Notice, type ConfirmRequest } from "../ui";
import WebsiteForm from "./WebsiteForm";

type View = "cards" | "list";

export default function Dashboard() {
  const [sites, setSites] = useState<Site[] | null>(null);
  const [error, setError] = useState("");
  const [view, setView] = useState<View>(() => {
    try {
      return (localStorage.getItem("view") as View) || "cards";
    } catch {
      return "cards";
    }
  });
  const [form, setForm] = useState<{ site?: Site } | null>(null);
  const [syncing, setSyncing] = useState("");
  const [ask, setAsk] = useState<ConfirmRequest | null>(null);
  // Set while writing is paused because the AI provider refused requests (its quota or credit ran out).
  const [aiLimit, setAiLimit] = useState<{ count: number; message: string; retryAt: string | null } | null>(null);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState("");

  async function load() {
    const { data: st } = await supabase.from("settings").select("ai_paused_at,ai_pause_message,ai_retry_at").maybeSingle();
    if (st?.ai_paused_at) {
      const { count } = await supabase.from("articles").select("id", { count: "exact", head: true })
        .eq("status", "queued").like("error", "AI provider limit reached%");
      setAiLimit({ count: count ?? 0, message: String(st.ai_pause_message ?? ""), retryAt: st.ai_retry_at ?? null });
    } else {
      setAiLimit(null);
    }
    const { data, error } = await supabase.from("website_overview").select("*").order("created_at");
    if (error) setError(`${error.message} — has the database setup SQL been run? See README.md.`);
    else {
      setError("");
      setSites(data as Site[]);
    }
  }
  useLive(load, "dashboard");

  function changeView(v: View) {
    setView(v);
    try {
      localStorage.setItem("view", v);
    } catch {
      /* private mode */
    }
  }
  async function togglePause(s: Site) {
    await supabase.from("websites").update({ paused: !s.paused }).eq("id", s.id);
    load();
  }
  async function sync(s: Site) {
    setSyncing(s.id);
    await syncSite(s.id);
    setSyncing("");
    load();
  }
  function remove(s: Site) {
    setAsk({
      title: `Delete ${s.name}?`,
      message: "This removes the website and all of its keywords and articles from this app. It cannot be undone.\n\nPosts already on the WordPress site are not touched.",
      label: "Delete website",
      run: async () => {
        const { error } = await supabase.from("websites").delete().eq("id", s.id);
        await load();
        return error?.message ?? null;
      },
    });
  }

  // Puts every failed article of every website back in the queue, for new articles or old-post updates.
  const [retrying, setRetrying] = useState<"new" | "update" | null>(null);
  const [retryMsg, setRetryMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  async function retryAll(kind: "new" | "update") {
    setRetrying(kind);
    setRetryMsg(null);
    const { error, count } = await supabase.from("articles")
      .update({ status: "queued", error: null, progress: 0, step: null, finished_at: null, attempts: 0 }, { count: "exact" })
      .eq("kind", kind).eq("status", "failed");
    setRetrying(null);
    const stopped = (sites ?? []).filter((s) => !s.update_enabled && s.updates_failed > 0).length;
    setRetryMsg(
      error
        ? { kind: "error", text: error.message }
        : {
            kind: "ok",
            text: kind === "new"
              ? `${count ?? 0} failed articles are back in the queue on all websites.`
              : `${count ?? 0} failed post updates are back in the queue.` +
                (stopped ? ` ${stopped} of those websites have the updater stopped; their updates run once you start it.` : ""),
          },
    );
    load();
  }

  const sum = (k: "queued" | "writing" | "completed" | "failed" | "wp_published" | "wp_drafts" | "updates_failed") =>
    (sites ?? []).reduce((n, s) => n + (s[k] ?? 0), 0);
  const stats = [
    { label: "Websites", value: sites?.length ?? 0 },
    { label: "Published", value: sum("wp_published") },
    { label: "Drafts", value: sum("wp_drafts") },
    { label: "In queue", value: sum("queued") },
    { label: "Writing now", value: sum("writing") },
    { label: "Failed", value: sum("failed") },
  ];

  const actions = (s: Site) => (
    <div className="flex flex-wrap gap-1.5">
      <Link to={`/sites/${s.id}`}>
        <Button>Keywords &amp; articles</Button>
      </Link>
      <Button variant="ghost" onClick={() => togglePause(s)}>{s.paused ? "Resume" : "Pause"}</Button>
      <Button variant="ghost" onClick={() => sync(s)} disabled={syncing === s.id}>
        {syncing === s.id ? "Syncing…" : "Sync"}
      </Button>
      <Button variant="ghost" onClick={() => setForm({ site: s })}>Edit</Button>
      <Button variant="danger" onClick={() => remove(s)}>Delete</Button>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Dashboard</h1>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-300 bg-white p-0.5 text-sm">
            {(["cards", "list"] as View[]).map((v) => (
              <button
                key={v}
                onClick={() => changeView(v)}
                className={`rounded-md px-3 py-1 font-medium capitalize ${view === v ? "bg-indigo-600 text-white" : "text-slate-600"}`}
              >
                {v}
              </button>
            ))}
          </div>
          <Button onClick={() => setForm({})}>+ Add website</Button>
        </div>
      </div>

      {error && <Notice kind="error">{error}</Notice>}
      {aiLimit && (
        <Notice kind="error">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p><b>Writing is paused: the AI provider's limit was reached.</b></p>
              {aiLimit.message && <p className="break-words">{aiLimit.message}</p>}
              <p>
                {aiLimit.count > 0
                  ? `${aiLimit.count} article${aiLimit.count === 1 ? " is" : "s are"} waiting. `
                  : ""}
                Nothing is lost or marked Failed. The AI is tried again every 10 minutes
                {aiLimit.retryAt && new Date(aiLimit.retryAt).getTime() > Date.now()
                  ? ` (next try at ${new Date(aiLimit.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
                  : ""}
                , and writing continues by itself once it works. This warning stays until then. To fix it sooner, top up your
                plan or change the model or provider in Settings, then click Retry.
              </p>
              {resumeError && <p className="font-medium">Still not working: {resumeError}</p>}
            </div>
            <Button
              disabled={resuming}
              onClick={async () => {
                setResuming(true);
                setResumeError("");
                const res = await resumeAi();
                setResuming(false);
                if (res.ok) setAiLimit(null);
                else setResumeError(res.text);
                load();
              }}
            >
              {resuming ? "Checking…" : "Retry"}
            </Button>
          </div>
        </Notice>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map((s) => (
          <Card key={s.label} className="px-4 py-3">
            <div className="text-xs text-slate-500">{s.label}</div>
            <div className="mt-0.5 text-2xl font-semibold tabular-nums">{s.value}</div>
          </Card>
        ))}
      </div>

      {/* Always visible once there is a website; a button is greyed out while it has nothing to retry. */}
      {sites && sites.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-slate-600">All websites:</span>
            <Button variant="ghost" onClick={() => retryAll("new")} disabled={retrying !== null || sum("failed") === 0}>
              {retrying === "new" ? "Retrying…" : `Retry all failed new articles (${sum("failed")})`}
            </Button>
            <Button variant="ghost" onClick={() => retryAll("update")} disabled={retrying !== null || sum("updates_failed") === 0}>
              {retrying === "update" ? "Retrying…" : `Retry all failed post updates (${sum("updates_failed")})`}
            </Button>
          </div>
          {retryMsg && <Notice kind={retryMsg.kind}>{retryMsg.text}</Notice>}
        </div>
      )}

      {sites && sites.length === 0 && (
        <Card className="p-10 text-center">
          <h2 className="font-semibold">Add your first website</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
            Connect a WordPress site with its own Amazon tracking ID, then paste a list of keywords. Articles are
            written one by one in the background, even after you log out.
          </p>
          <Button className="mt-4" onClick={() => setForm({})}>+ Add website</Button>
        </Card>
      )}

      {sites && sites.length > 0 && view === "cards" && (
        <div className="grid gap-4 md:grid-cols-2">
          {sites.map((s) => (
            <Card key={s.id} className="flex flex-col gap-4 p-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link to={`/sites/${s.id}`} className="block truncate font-semibold hover:text-indigo-600">
                    {s.name}
                  </Link>
                  <a href={s.url} target="_blank" rel="noreferrer" className="block truncate text-sm text-slate-500 hover:underline">
                    {s.url.replace(/^https?:\/\//, "")}
                  </a>
                </div>
                <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                  {s.power_saving ? "Power Saving" : s.tracking_id || "no tracking ID"}
                </span>
              </div>
              <div className="grid grid-cols-4 gap-2 text-center">
                <Num label="Published" value={s.wp_published} tone="text-emerald-600" />
                <Num label="Drafts" value={s.wp_drafts} tone="text-slate-700" />
                <Num label="In queue" value={s.queued} tone="text-sky-600" />
                <Num label="Failed" value={s.failed} tone={s.failed ? "text-red-600" : "text-slate-400"} />
              </div>
              <LiveStatus site={s} />
              {s.wp_error && <Notice kind="error">WordPress: {s.wp_error}</Notice>}
              {!s.has_amazon_keys && !s.power_saving && (
                <div className="text-xs text-amber-600">
                  No Amazon Creators API credentials yet — click Edit to add them (needed for review articles).
                </div>
              )}
              {(s.update_enabled || s.updates_done > 0 || s.updates_failed > 0 || s.update_remaining != null) && (
                <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                  <div className="flex items-center gap-2 text-xs text-slate-600">
                    <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${s.update_enabled ? "animate-pulse bg-emerald-500" : "bg-slate-300"}`} />
                    <span className="font-medium">Old-post updates</span>
                    <span>· {s.update_enabled ? "running" : "stopped"}</span>
                    {s.update_keyword && <span className="truncate">· now: {s.update_keyword}</span>}
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <Num label="Updated" value={s.updates_done} tone="text-emerald-600" />
                    <Num label="Failed" value={s.updates_failed} tone={s.updates_failed ? "text-red-600" : "text-slate-400"} />
                    <Num label="Posts left" value={s.update_remaining} tone="text-slate-700" />
                  </div>
                </div>
              )}
              <div className="text-xs text-slate-500">
                {s.completed} written by AffiliWriter · posts as {s.post_status === "publish" ? "published" : "draft"} · sleep{" "}
                {sleepLabel(s.sleep_seconds)} · {s.marketplace.replace("www.", "")}
              </div>
              {actions(s)}
            </Card>
          ))}
        </div>
      )}

      {sites && sites.length > 0 && view === "list" && (
        <Card className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-sm">
            <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Website</th>
                <th className="px-3 py-2.5">Tracking ID</th>
                <th className="px-3 py-2.5 text-right">Published</th>
                <th className="px-3 py-2.5 text-right">Drafts</th>
                <th className="px-3 py-2.5 text-right">Queue</th>
                <th className="px-3 py-2.5 text-right">Failed</th>
                <th className="w-64 px-3 py-2.5">Live status</th>
                <th className="px-3 py-2.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {sites.map((s) => (
                <tr key={s.id}>
                  <td className="px-4 py-3">
                    <Link to={`/sites/${s.id}`} className="font-medium hover:text-indigo-600">{s.name}</Link>
                    <div className="text-xs text-slate-500">{s.url.replace(/^https?:\/\//, "")}</div>
                    {s.wp_error && <div className="mt-0.5 text-xs text-red-600">WordPress: {s.wp_error}</div>}
                  </td>
                  <td className="px-3 py-3 text-slate-600">{s.power_saving ? "Power Saving" : s.tracking_id || "—"}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{s.wp_published ?? "—"}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{s.wp_drafts ?? "—"}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{s.queued}</td>
                  <td className={`px-3 py-3 text-right tabular-nums ${s.failed ? "text-red-600" : ""}`}>{s.failed}</td>
                  <td className="px-3 py-3"><LiveStatus site={s} /></td>
                  <td className="px-3 py-3">
                    <div className="flex justify-end gap-1.5">
                      <Link to={`/sites/${s.id}`}><Button>Open</Button></Link>
                      <Button variant="ghost" onClick={() => togglePause(s)}>{s.paused ? "Resume" : "Pause"}</Button>
                      <Button variant="ghost" onClick={() => sync(s)} disabled={syncing === s.id}>
                        {syncing === s.id ? "Syncing…" : "Sync"}
                      </Button>
                      <Button variant="ghost" onClick={() => setForm({ site: s })}>Edit</Button>
                      <Button variant="danger" onClick={() => remove(s)}>Delete</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {ask && <ConfirmDialog request={ask} onClose={() => setAsk(null)} />}

      {form && (
        <WebsiteForm
          site={form.site}
          onClose={() => {
            setForm(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function Num({ label, value, tone }: { label: string; value: number | null; tone: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-2 py-2">
      <div className={`text-lg font-semibold tabular-nums ${tone}`}>{value ?? "—"}</div>
      <div className="text-[11px] text-slate-500">{label}</div>
    </div>
  );
}

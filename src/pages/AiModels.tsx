import { useEffect, useState, type FormEvent } from "react";
import { supabase, testBackupModel } from "../lib";
import { Button, Card, ConfirmDialog, Field, Input, Notice, type ConfirmRequest } from "../ui";

/** One-click starting points. Any other OpenAI-compatible provider can still be typed in. */
const PRESETS = [
  { name: "OpenAI", base: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { name: "Meta Muse", base: "https://api.meta.ai/v1", model: "muse-wonder-1.0" },
];
const META_MODELS = ["muse-wonder-1.0", "muse-spark-1.3", "muse-ember-1.0"];

export function PresetButtons({ onPick }: { onPick: (base: string, model: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-slate-500">
      Fill in:
      {PRESETS.map((p) => (
        <Button key={p.name} type="button" variant="ghost" onClick={() => onPick(p.base, p.model)}>{p.name}</Button>
      ))}
    </div>
  );
}

/** The model field; for Meta's address it also suggests the Muse model names. */
export function ModelInput({ base, value, onChange }: { base: string; value: string; onChange: (v: string) => void }) {
  const meta = base.includes("api.meta.ai");
  return (
    <>
      <Input value={value} onChange={(e) => onChange(e.target.value)} required list={meta ? "meta-models" : undefined} />
      <datalist id="meta-models">
        {META_MODELS.map((m) => <option key={m} value={m} />)}
      </datalist>
    </>
  );
}

/** "Limit reached" while the writer is still leaving that model alone (one hour). */
export const isResting = (limitedAt: string | null | undefined) => !!limitedAt && Date.now() - Date.parse(limitedAt) < 3600_000;

type Backup = { id: string; base_url: string; model: string; key_hint: string | null; limited_at: string | null };

/** Extra models that take over, in order, when the one before reaches its usage limit. */
export default function BackupModels({ userId }: { userId: string }) {
  const [models, setModels] = useState<Backup[]>([]);
  const [base, setBase] = useState("https://api.meta.ai/v1");
  const [model, setModel] = useState("muse-wonder-1.0");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [ask, setAsk] = useState<ConfirmRequest | null>(null);

  async function load() {
    const { data, error } = await supabase.from("ai_models")
      .select("id,base_url,model,key_hint,limited_at").order("created_at");
    if (error) return setMsg({ kind: "error", text: error.message });
    setModels(data);
  }
  useEffect(() => {
    load();
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy("add");
    setMsg(null);
    const { error } = await supabase.from("ai_models")
      .insert({ base_url: base.trim().replace(/\/+$/, ""), api_key: key.trim(), model: model.trim() });
    if (!error) {
      // A new model can write straight away: lift the "limit reached" pause.
      await supabase.from("settings").update({ ai_paused_at: null, ai_pause_message: null }).eq("user_id", userId);
    }
    setBusy(null);
    if (error) return setMsg({ kind: "error", text: error.message });
    setKey("");
    setMsg({ kind: "ok", text: "Model added. Use Test to check that it answers." });
    load();
  }

  async function test(m: Backup) {
    setBusy(m.id);
    setMsg(null);
    const res = await testBackupModel(m.id);
    setBusy(null);
    setMsg({ kind: res.ok ? "ok" : "error", text: res.text });
  }

  function remove(m: Backup) {
    setAsk({
      title: `Remove ${m.model}?`,
      message: "The writer will no longer use this model, and its saved key is deleted.",
      label: "Remove model",
      run: async () => {
        const { error } = await supabase.from("ai_models").delete().eq("id", m.id);
        await load();
        return error?.message ?? null;
      },
    });
  }

  return (
    <Card className="space-y-4 p-5">
      <div>
        <h2 className="font-semibold">Backup AI models</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          The model above writes first. When it reaches its usage limit, the next model in this list takes over; a
          limited model is tried again after an hour. Writing pauses only when all of them are out.
        </p>
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {models.length > 0 && (
        <ol className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {models.map((m, i) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{i + 1}. {m.model}</div>
                <div className="text-xs text-slate-500">
                  {m.base_url.replace(/^https:\/\//, "")}{m.key_hint ? ` · key ends in ${m.key_hint}` : ""}
                  {isResting(m.limited_at) && <span className="font-medium text-amber-600"> · limit reached</span>}
                </div>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" onClick={() => test(m)} disabled={busy !== null}>
                  {busy === m.id ? "Testing…" : "Test"}
                </Button>
                <Button variant="danger" onClick={() => remove(m)}>Remove</Button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <form onSubmit={add} className="space-y-4 border-t border-slate-200 pt-4">
        <div className="text-sm font-medium">Add a backup model</div>
        <PresetButtons onPick={(b, m) => { setBase(b); setModel(m); }} />
        <Field label="API base URL">
          <Input type="url" value={base} onChange={(e) => setBase(e.target.value)} required pattern="https://.*" />
        </Field>
        <Field label="API key">
          <Input type="password" value={key} onChange={(e) => setKey(e.target.value)} required autoComplete="off" />
        </Field>
        <Field label="Model">
          <ModelInput base={base} value={model} onChange={setModel} />
        </Field>
        <Button type="submit" variant="ghost" disabled={busy !== null}>{busy === "add" ? "Saving…" : "Add model"}</Button>
      </form>
      {ask && <ConfirmDialog request={ask} onClose={() => setAsk(null)} />}
    </Card>
  );
}

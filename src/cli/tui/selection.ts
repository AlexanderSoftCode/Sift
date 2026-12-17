import type { ModelInfo, ProviderSet, Selection } from "../providers";
import type { Session } from "../session";
import { formatTokens, type KeyEvent } from "./editor";
import { type Choice, type Cursor, type Picker, reducePicker, renderPicker } from "./picker";
import type { Tone } from "./transcript";

type Source = Pick<ProviderSet, "list" | "listModels" | "metadata">;
type Row = Choice & { value: Selection };
const identity = ({ provider, model }: Selection) => JSON.stringify([provider, model]);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class SelectionMenu {
  private cache = new Map<string, readonly ModelInfo[]>();
  private loading = new Set<string>();
  private errors = new Map<string, string>();
  private names: string[] = [];
  private controller?: AbortController;
  private cursor: Cursor = { query: "" };
  private error = "";
  private applying = false;

  constructor(
    private session: Session,
    private source: Source | undefined,
    private clean: (s: string) => string,
    private notice: (tone: Tone, text: string) => void,
    private flush: () => void,
  ) {}
  get open() {
    return !!this.controller;
  }
  close() {
    this.controller?.abort();
    this.controller = undefined;
  }
  show() {
    this.close();
    this.controller = new AbortController();
    const { signal } = this.controller;
    const current = this.session.selection;
    this.cursor = { query: "", focus: identity(current) };
    this.error = "";
    this.errors.clear();
    this.loading.clear();
    this.names = [];
    const providers = this.source?.list() ?? [{ name: current.provider, ready: true as const }];
    for (const p of providers) {
      if (!p.ready) {
        this.errors.set(p.name, p.reason);
        continue;
      }
      this.names.push(p.name);
      if (!this.source) continue;
      this.loading.add(p.name);
      void this.source
        .listModels(p.name, signal)
        .then(
          (models) => {
            if (!signal.aborted) this.cache.set(p.name, models);
          },
          (err) => {
            if (!signal.aborted) this.errors.set(p.name, message(err));
          },
        )
        .finally(() => {
          if (signal.aborted) return;
          this.loading.delete(p.name);
          this.flush();
        });
    }
  }
  private info({ provider, model }: Selection): ModelInfo {
    return (
      this.cache.get(provider)?.find((m) => m.id === model) ??
      this.source?.metadata(provider, model) ?? { id: model }
    );
  }
  private view(): Picker & { rows: Row[] } {
    const current = this.session.selection;
    const query = this.cursor.query.trim();
    const rows: Row[] = [];
    const notes: string[] = [];
    if (this.loading.size) notes.push("Loading models…");
    for (const [name, error] of this.errors)
      notes.push(this.clean(`${name}: ${error}${this.cache.has(name) ? " (cached list)" : ""}`));
    if (this.error) notes.unshift(this.clean(this.error));
    for (const provider of this.names) {
      const models = [...(this.cache.get(provider) ?? [])];
      if (provider === current.provider && !models.some((m) => m.id === current.model))
        models.unshift(this.info(current));
      const group = provider === "chatgpt" ? "ChatGPT · Plan" : `${provider} · API key`;
      for (const m of models) {
        const value = { provider, model: m.id };
        const active = identity(value) === identity(current);
        if (
          !active &&
          /^(text-embedding-|tts-|dall-e-|whisper-|gpt-image-|omni-moderation-)/.test(m.id)
        )
          continue;
        if (![m.id, m.name, provider].some((s) => s?.toLowerCase().includes(query.toLowerCase())))
          continue;
        const name = m.name && m.name !== m.id ? ` (${m.name})` : "";
        const size = m.contextWindow ? `  ${formatTokens(m.contextWindow)}` : "";
        rows.push({
          id: identity(value),
          group,
          current: active,
          label: this.clean(m.id + name + size),
          value,
        });
      }
    }
    if (query && !rows.some((r) => r.value.model === query)) {
      const value = { provider: current.provider, model: query };
      rows.push({
        id: identity(value),
        label: this.clean(`Use "${query}" with ${current.provider}`),
        value,
      });
    }
    return { title: "Select a model", rows, notes, filter: true, save: false };
  }
  render(cols: number) {
    return renderPicker(
      { ...this.cursor, query: this.clean(this.cursor.query) },
      this.view(),
      cols,
    );
  }
  key(key: KeyEvent) {
    if (this.applying) return;
    const result = reducePicker(this.cursor, this.view(), key);
    if (result === "cancel") this.close();
    else if ("choice" in result) void this.select((result.choice as Row).value);
    else {
      this.cursor = result;
      this.error = "";
      const rows = this.view().rows;
      if (!this.cursor.focus) this.cursor = { ...result, focus: rows[0]?.id };
    }
    this.flush();
  }
  async select(value: Selection) {
    const prior = this.session.selection;
    this.applying = true;
    try {
      const same = identity(prior) === identity(value);
      const effort =
        same || this.info(value).efforts?.includes(prior.effort ?? "") ? prior.effort : undefined;
      const notice = await this.session.select({ ...value, ...(effort ? { effort } : {}) });
      this.close();
      if (notice) this.notice("info", this.clean(notice));
      if (prior.provider === "chatgpt" && value.provider !== "chatgpt")
        this.notice(
          "warn",
          "Switched from your ChatGPT plan to an API key. API charges may apply.",
        );
      this.notice("ok", this.clean(`Switched model to ${value.model}`));
      if (!effort && prior.effort)
        this.notice("info", this.clean(`Cleared effort ${prior.effort}. Using the model default.`));
    } catch (err) {
      if (this.open) this.error = message(err);
      else this.notice("error", this.clean(message(err)));
    } finally {
      this.applying = false;
      this.flush();
    }
  }
}

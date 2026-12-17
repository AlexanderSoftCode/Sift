import type { Defaults } from "../defaults";
import type { ModelInfo, ProviderSet, Selection } from "../providers";
import type { Session } from "../session";
import { formatTokens, type KeyEvent } from "./editor";
import { type Choice, type Cursor, type Picker, reducePicker, renderPicker } from "./picker";
import type { Tone } from "./transcript";

type Source = Pick<ProviderSet, "list" | "listModels" | "metadata">;
type Row = Choice & { value: Selection };
const identity = ({ provider, model }: Selection) => JSON.stringify([provider, model]);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function contextSize({ contextWindow, maxContextWindow }: ModelInfo) {
  if (!contextWindow) return "";
  if (!maxContextWindow || maxContextWindow <= contextWindow)
    return `  ${formatTokens(contextWindow)}`;
  const compact = (n: number) => formatTokens(n).replace(/\.0([kM])$/, "$1");
  return `  ${compact(contextWindow)} / ${compact(maxContextWindow)} max`;
}

export class SelectionMenu {
  private cache = new Map<string, readonly ModelInfo[]>();
  private loading = new Set<string>();
  private errors = new Map<string, string>();
  private names: string[] = [];
  private controller?: AbortController;
  private cursor: Cursor = { query: "" };
  private error = "";
  private mode: "model" | "effort" = "model";
  private applying = false;

  constructor(
    private session: Session,
    private source: Source | undefined,
    private clean: (s: string) => string,
    private notice: (tone: Tone, text: string) => void,
    private flush: () => void,
    private defaults?: Defaults,
  ) {}
  get open() {
    return !!this.controller;
  }
  close() {
    this.controller?.abort();
    this.controller = undefined;
  }
  show(mode: "model" | "effort" = "model") {
    this.mode = mode;
    this.close();
    this.controller = new AbortController();
    const { signal } = this.controller;
    const current = this.session.selection;
    this.cursor = {
      query: "",
      focus: mode === "model" ? identity(current) : (current.effort ?? "default"),
    };
    this.error = "";
    this.errors.clear();
    this.loading.clear();
    this.names = [];
    const providers = this.source?.list() ?? [{ name: current.provider, ready: true as const }];
    for (const p of providers) {
      if (mode === "effort" && p.name !== current.provider) continue;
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
  private view(): Picker<Row> {
    const current = this.session.selection;
    const query = this.cursor.query.trim();
    const notes: string[] = [];
    if (this.loading.size) notes.push("Loading models…");
    for (const [name, error] of this.errors)
      notes.push(this.clean(`${name}: ${error}${this.cache.has(name) ? " (cached list)" : ""}`));
    if (this.error) notes.unshift(this.clean(this.error));
    return this.mode === "effort"
      ? this.effortView(current, query, notes)
      : this.modelView(current, query, notes);
  }
  private effortView(current: Selection, query: string, notes: string[]): Picker<Row> {
    const rows: Row[] = [];
    const info = this.info(current);
    const saved = this.defaults?.effort(current);
    const options = ["default", ...(info.efforts ?? [])];
    if (!info.efforts) {
      if (!this.loading.size) notes.push("Supported effort levels are unknown.");
      for (const level of [current.effort, saved, query]) {
        if (level && !options.includes(level)) options.push(level);
      }
    }
    for (const level of options) {
      const label =
        level === "default"
          ? info.defaultEffort
            ? `Model default (${info.defaultEffort})`
            : "Model default"
          : info.descriptions?.[level];
      const detail = typeof label === "string" ? `  ${label}` : "";
      rows.push({
        id: level,
        current: level === (current.effort ?? "default"),
        label: this.clean(`${level}${level === saved ? " · default" : ""}${detail}`),
        value: { ...current, effort: level === "default" ? undefined : level },
      });
    }
    return {
      title: this.clean(`Select reasoning effort · ${current.model}`),
      filter: !info.efforts,
      rows,
      notes,
      save: !!this.defaults,
    };
  }
  private modelView(current: Selection, query: string, notes: string[]): Picker<Row> {
    const rows: Row[] = [];
    const filter = query.toLowerCase();
    for (const provider of this.names) {
      const models = [...(this.cache.get(provider) ?? [])];
      if (provider === current.provider && !models.some((m) => m.id === current.model))
        models.unshift(this.info(current));
      const group = provider === "chatgpt" ? "ChatGPT · Plan" : `${provider} · API key`;
      const seen = new Set<string>();
      for (const m of models) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        const value = { provider, model: m.id };
        const active = identity(value) === identity(current);
        if (![m.id, m.name, provider].some((s) => s?.toLowerCase().includes(filter))) continue;
        rows.push({
          id: identity(value),
          group,
          current: active,
          label: this.clean(
            m.id +
              (this.defaults && identity(this.defaults.model) === identity(value)
                ? " · default"
                : "") +
              contextSize(m),
          ),
          value,
        });
      }
    }
    if (
      query &&
      this.names.includes(current.provider) &&
      !rows.some((r) => r.value.model === query)
    ) {
      const value = { provider: current.provider, model: query };
      rows.push({
        id: identity(value),
        label: this.clean(`Use "${query}" with ${current.provider}`),
        value,
      });
    }
    return { title: "Select a model", rows, notes, filter: true, save: !!this.defaults };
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
    if (result === this.cursor) return;
    if (result === "cancel") this.close();
    else if ("choice" in result) {
      const value = result.choice.value;
      if (this.mode === "effort") void this.setEffort(value.effort ?? "default", result.save);
      else void this.select(value, result.save);
    } else {
      this.cursor = result;
      this.error = "";
      if (!this.cursor.focus) {
        const rows = this.view().rows;
        const typed =
          this.mode === "effort" ? rows.find((row) => row.id === result.query.trim()) : undefined;
        this.cursor = { ...result, focus: typed?.id ?? rows[0]?.id };
      }
    }
    this.flush();
  }
  setEffort(level: string, save = false) {
    if (this.applying) return;
    const current = this.session.selection;
    const levels = this.info(current).efforts;
    if (level !== "default" && levels && !levels.includes(level)) {
      const error = this.clean(`Unsupported effort ${level}. Choose default, ${levels.join(", ")}`);
      if (this.open) this.error = error;
      else this.notice("error", error);
      return;
    }
    return this.apply(
      { ...current, effort: level === "default" ? undefined : level },
      "effort",
      save,
    );
  }
  select(value: Selection, save = false) {
    if (this.applying) return;
    const prior = this.session.selection;
    if (identity(prior) === identity(value))
      return this.apply({ ...value, effort: prior.effort }, "model", save);
    const levels = this.info(value).efforts;
    const saved = this.defaults?.effort(value);
    const invalid = saved && levels && !levels.includes(saved);
    const compatible = levels?.includes(prior.effort ?? "") ? prior.effort : undefined;
    const effort = (!invalid && saved) || compatible;
    return this.apply({ ...value, effort }, "model", save, invalid ? saved : undefined);
  }
  private async apply(value: Selection, kind: "model" | "effort", save: boolean, invalid?: string) {
    const prior = this.session.selection;
    const { effort } = value;
    this.applying = true;
    try {
      const defaults = this.defaults;
      const notice = await this.session.select(
        value,
        save && defaults ? () => defaults.save(kind, value) : undefined,
      );
      this.close();
      if (invalid) this.notice("warn", this.clean(`Ignoring unsupported saved effort ${invalid}`));
      if (save)
        this.notice(
          "ok",
          kind === "effort" && !effort ? "Removed effort default" : `Saved ${kind} default`,
        );
      if (kind === "effort") {
        this.notice("ok", this.clean(`Reasoning effort: ${effort ?? "default"}`));
        return;
      }
      if (notice) this.notice("info", this.clean(notice));
      if (prior.provider === "chatgpt" && value.provider !== "chatgpt")
        this.notice(
          "warn",
          "Switched from your ChatGPT plan to an API key. API charges may apply.",
        );
      if (identity(prior) !== identity(value)) {
        this.notice("ok", this.clean(`Switched model to ${value.model}`));
        if (!effort && prior.effort)
          this.notice(
            "info",
            this.clean(`Cleared effort ${prior.effort}. Using the model default.`),
          );
      } else if (!save) {
        this.notice("info", this.clean(`Already using ${value.model}`));
      }
    } catch (err) {
      if (this.open) this.error = message(err);
      else this.notice("error", this.clean(message(err)));
    } finally {
      this.applying = false;
      this.flush();
    }
  }
}

export function compileGlob(pattern: string): (file: string) => boolean {
  if (pattern.endsWith("/")) {
    return () => false;
  }
  const lower = pattern.toLowerCase();
  const glob = new Bun.Glob(lower.includes("/") ? lower.replace(/^\/+/, "") : `**/${lower}`);
  return (file) => glob.match(file.toLowerCase());
}

// rg file types are applied after ignore rules, unlike --glob overrides, so they can narrow the
// search without exposing ignored files. They match file names only and are case-sensitive, so
// the last segment is case-folded into character classes. compileGlob still decides.
export function typePrefilter(pattern: string): string[] {
  const name = pattern.split("/").at(-1) ?? "";
  if (!name || name === "**" || /[:[\\]/.test(name) || /[^ -~]/.test(name)) return [];
  if (/\{[^}]*\//.test(pattern) || name.split("{").length !== name.split("}").length) return [];
  const folded = name.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
  return [`--type-add=sift:${folded}`, "--type=sift"];
}

export function escapeGlob(text: string): string {
  return text.replace(/[*?[\]{}\\]/g, "\\$&");
}

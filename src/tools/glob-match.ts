export function compileGlob(pattern: string): (file: string) => boolean {
  if (pattern.endsWith("/")) {
    return () => false;
  }
  const lower = pattern.toLowerCase();
  const glob = new Bun.Glob(lower.includes("/") ? lower.replace(/^\/+/, "") : `**/${lower}`);
  return (file) => glob.match(file.toLowerCase());
}

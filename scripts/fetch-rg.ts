import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const RG_VERSION = "15.2.0";

const TARGETS = {
  "linux-x64": {
    triple: "x86_64-unknown-linux-musl",
    sha256: "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
  },
  "linux-arm64": {
    triple: "aarch64-unknown-linux-musl",
    sha256: "800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915",
  },
  "darwin-x64": {
    triple: "x86_64-apple-darwin",
    sha256: "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1",
  },
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    sha256: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
  },
} as const satisfies Record<string, { triple: string; sha256: string }>;

type Target = keyof typeof TARGETS;

const VENDOR_DIR = join(import.meta.dir, "..", "vendor");

try {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { target: { type: "string" } },
    strict: true,
  });
  const target = parseTarget(
    values.target ?? `${process.platform}-${process.arch}`,
  );
  const { path, fetched } = await fetchRg(target);
  console.log(
    `${fetched ? "fetched" : "up to date"}: ripgrep ${RG_VERSION} (${target}) at ${path}`,
  );
} catch (err) {
  console.error(
    `fetch-rg: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}

function parseTarget(value: string): Target {
  if (!Object.hasOwn(TARGETS, value)) {
    const known = Object.keys(TARGETS).join(", ");
    throw new Error(`unsupported target "${value}"; expected one of: ${known}`);
  }
  return value as Target;
}

async function fetchRg(
  target: Target,
): Promise<{ path: string; fetched: boolean }> {
  const { triple, sha256 } = TARGETS[target];
  const outDir = join(VENDOR_DIR, target);
  const binPath = join(outDir, "rg");
  const stampPath = join(outDir, "rg.sha256");

  if (await isCurrent(binPath, stampPath, sha256)) {
    return { path: binPath, fetched: false };
  }

  const name = `ripgrep-${RG_VERSION}-${triple}`;
  const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${name}.tar.gz`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      `download failed: ${res.status} ${res.statusText} (${url})`,
    );
  }
  const archive = await res.bytes();

  const actual = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (actual !== sha256) {
    throw new Error(
      `checksum mismatch for ${name}.tar.gz: expected ${sha256}, got ${actual}`,
    );
  }

  const work = await mkdtemp(join(tmpdir(), "sift-rg-"));
  try {
    const archivePath = join(work, `${name}.tar.gz`);
    await Bun.write(archivePath, archive);
    await Bun.$`tar -xzf ${archivePath} -C ${work}`.quiet();

    await mkdir(outDir, { recursive: true });
    const staged = `${binPath}.partial`;
    await Bun.write(staged, Bun.file(join(work, name, "rg")));
    await chmod(staged, 0o755);
    await rename(staged, binPath);
    await Bun.write(stampPath, `${sha256}\n`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  return { path: binPath, fetched: true };
}

async function isCurrent(
  binPath: string,
  stampPath: string,
  sha256: string,
): Promise<boolean> {
  const stamp = Bun.file(stampPath);
  if (!(await stamp.exists()) || !(await Bun.file(binPath).exists())) {
    return false;
  }
  return (await stamp.text()).trim() === sha256;
}

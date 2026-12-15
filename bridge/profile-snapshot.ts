import { Database } from "bun:sqlite";
import { copyFileSync, lstatSync, mkdtempSync, rmSync, statfsSync } from "node:fs";

// Rune holds an exclusive lock. Include the WAL to see committed changes.
// Diagnostic inventory only: never use a filesystem copy to authorize execution.
function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || stat.size > 64n * 1024n * 1024n)
    throw new Error("Unexpected Rune database file");
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`;
}

export function inspectProfile(path: string, query: (db: Database) => void) {
  if (statfsSync("/dev/shm").type !== 0x01021994) throw new Error("Expected tmpfs");
  const dir = mkdtempSync("/dev/shm/rune-inspect-");
  try {
    const stamps = () => ["", "-wal", "-journal"].map(suffix => stamp(path + suffix));
    const before = stamps();
    if (!before[0] || before[2]) throw new Error("Profile absent or rollback in progress");
    const copy = `${dir}/profile`;
    copyFileSync(path, copy);
    if (before[1]) copyFileSync(path + "-wal", copy + "-wal");
    if (stamps().some((s, i) => s !== before[i])) throw new Error("Profile changed during snapshot");
    const db = new Database(copy, { readonly: true });
    try {
      if (db.query("PRAGMA quick_check(1)").values()[0]?.[0] !== "ok")
        throw new Error("Invalid profile snapshot");
      query(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
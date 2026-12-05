/**
 * A lock file that one process holds while it works. It is advisory and it expires: a holder that
 * died, or has held it longer than `maxAgeMs`, is ignored, so a crashed job never blocks the next.
 */
import fs from "node:fs";
import path from "node:path";
import { readJson } from "./registry";

interface Holder {
  pid?: number;
  at?: string;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function holderPid(file: string): number | null {
  const pid = readJson<Holder>(file, null)?.pid;
  return typeof pid === "number" && pid > 0 ? pid : null;
}

export function lockHeld(file: string, maxAgeMs: number): boolean {
  const pid = holderPid(file);
  if (pid === null) return false;
  const age = Date.now() - Date.parse(readJson<Holder>(file, null)?.at || "");
  return running(pid) && Number.isFinite(age) && age >= 0 && age < maxAgeMs;
}

function create(file: string): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Exclusive create: of two starters in the same instant, exactly one wins.
    const fd = fs.openSync(file, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

/** Take the lock for this process. False when a live holder has it. */
export function takeLock(file: string, maxAgeMs: number): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (create(file)) return holderPid(file) === process.pid;
    if (lockHeld(file, maxAgeMs)) return false;
    // Left behind by a job that died or ran too long: move it out of the way and try once more.
    const aside = `${file}.stale.${process.pid}.${Date.now()}`;
    try {
      fs.renameSync(file, aside);
      fs.rmSync(aside, { force: true });
    } catch {
      /* another starter moved it first */
    }
  }
  return false;
}

export function dropLock(file: string): void {
  if (holderPid(file) !== process.pid) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* already gone */
  }
}

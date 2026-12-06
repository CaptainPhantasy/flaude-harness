/**
 * Terminal prompts for `flaude-admin add`.
 *
 * Only used when both stdin and stdout are a terminal. A pipe, a script or `--json` keeps the old
 * non-interactive behaviour, so nothing that worked before now waits for a human.
 */
import readline from "node:readline";

export function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
}

/** Ask a question, with an optional default returned when the line is empty. */
export async function ask(question: string, fallback?: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => {
    rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `, (answer) => {
      rl.close();
      const clean = answer.trim();
      resolve(clean || fallback || "");
    });
  });
}

/** Ask for a secret without echoing it. Falls back to a visible prompt on terminals that cannot mute. */
export async function askHidden(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const anyRl = rl as unknown as { _writeToOutput?: (s: string) => void };
  const original = anyRl._writeToOutput;
  anyRl._writeToOutput = (s: string) => {
    if (s.includes(question)) original?.call(rl, s);
    else original?.call(rl, "*");
  };
  return new Promise<string>((resolve) => {
    rl.question(`${question}: `, (answer) => {
      anyRl._writeToOutput = original;
      rl.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

/**
 * Pick from a numbered list. `all` (the default) takes every entry; `1,3` or `1-4` take those.
 * Returns the chosen indices, or null when the answer cannot be understood.
 */
export function parseSelection(answer: string, count: number): number[] | null {
  const clean = answer.trim().toLowerCase();
  if (!clean || clean === "all" || clean === "*") return Array.from({ length: count }, (_, i) => i);
  const picked = new Set<number>();
  for (const part of clean.split(/[,\s]+/).filter(Boolean)) {
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const [a, b] = [Number(range[1]), Number(range[2])];
      if (a < 1 || b > count || a > b) return null;
      for (let i = a; i <= b; i++) picked.add(i - 1);
      continue;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1 || n > count) return null;
    picked.add(n - 1);
  }
  return picked.size ? [...picked].sort((x, y) => x - y) : null;
}

/**
 * The pre-answer pass (R134). Before a question reaches the user, the project's own records are
 * searched for what would answer it. This finds passages and never decides that a passage is the
 * answer: the model reads them and decides, and if it asks the same question again the user sees it.
 */
import fs from "node:fs";
import path from "node:path";

export interface Passage {
  file: string;
  line: number;
  text: string;
  /** The share of the question's terms this passage carries, weighted towards the rarer terms. */
  score: number;
}

const STOP = new Set(
  "the and for with that this are should you your use using what which how where want need prefer choose from have does can will into when than then them they been being also its our per each any all one two new old was were has had not but was yes make do does did done like would could about there here some more most other others only just over under out get got let lets please should shall may might must am is it of to in on by as at an a be or if so no".split(
    " ",
  ),
);
const MAX_FILES = 160;
const MAX_BYTES = 1_500_000;

/**
 * The words a search is made of: three characters or more, lower case, a plain plural folded into
 * its singular (`models` and `listens` find `model` and `listen`), once each, in order.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    // The common words are dropped as they were written, so `does` is not folded into a term.
    if (STOP.has(raw)) continue;
    const word = raw.length >= 4 && raw.endsWith("s") && !/(ss|us|is)$/.test(raw) ? raw.slice(0, -1) : raw;
    if (word.length >= 3 && !out.includes(word)) out.push(word);
  }
  return out;
}

/** The project's own records: its top-level markdown documents and two levels of `docs/`. Markdown only. */
export function recordFiles(projectDir: string): string[] {
  const out: string[] = [];
  // The records that hold decisions and open work come first; the rest is read in name order.
  const FIRST = ["REQUIREMENTS.md", "SSOT.md", "HANDOFF.md", "PLAN.md", "SCRATCHPAD.md", "EVIDENCE.md"];
  const entries = (dir: string): Array<{ name: string; full: string; directory: boolean }> => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map((d) => ({ name: d.name, full: path.join(dir, d.name), directory: d.isDirectory() }));
    } catch {
      return [];
    }
  };
  const record = (entry: { name: string; full: string; directory: boolean }): boolean => {
    if (entry.directory || !/\.md$/i.test(entry.name)) return false;
    try {
      const stat = fs.statSync(entry.full);
      return stat.isFile() && stat.size <= MAX_BYTES;
    } catch {
      return false;
    }
  };
  // At every level: the decision records first, then each markdown file in name order.
  const walk = (dir: string, depth: number): void => {
    const list = entries(dir);
    for (const name of FIRST) {
      const entry = list.find((item) => item.name === name);
      if (entry && record(entry)) out.push(entry.full);
    }
    for (const entry of list) if (!FIRST.includes(entry.name) && record(entry)) out.push(entry.full);
    if (depth === 0) {
      const docs = list.find((item) => item.name === "docs" && item.directory);
      if (docs) walk(docs.full, 1);
    } else if (depth < 3) {
      for (const entry of list) if (entry.directory) walk(entry.full, depth + 1);
    }
  };
  walk(projectDir, 0);
  return out.slice(0, MAX_FILES);
}

/**
 * The passages most likely to answer the question, best first. A passage is one line of a record.
 * A line qualifies when it carries at least half of the question's terms that the records hold at
 * all, and two of them; with a one such term, a line carrying it (unless the records hold it
 * everywhere); or a phrase of the question's own words in a row. Terms the records never use
 * cannot be carried by any line, so they do not count against one.
 */
export function searchRecords(question: string, files: Array<{ file: string; text: string }>, limit = 3): Passage[] {
  const wanted = terms(question);
  if (!wanted.length) return [];
  const lines: Array<{ file: string; line: number; text: string; has: Set<string>; phrase: boolean }> = [];
  const containing = new Map<string, number>();
  const phrase = phraseOf(question);
  for (const { file, text } of files) {
    text.split(/\r?\n/).forEach((raw, index) => {
      const lower = raw.toLowerCase();
      const words = new Set(terms(lower));
      const has = new Set(wanted.filter((term) => words.has(term)));
      const quoted = phrase && lower.includes(phrase);
      if (!has.size && !quoted) return;
      for (const term of has) containing.set(term, (containing.get(term) || 0) + 1);
      lines.push({ file, line: index + 1, text: raw.trim(), has, phrase: !!quoted });
    });
  }
  const scored: Passage[] = [];
  const held = wanted.filter((term) => (containing.get(term) || 0) > 0);
  for (const entry of lines) {
    // A term that appears in few lines tells more than one that appears everywhere.
    const weight = (term: string): number => 1 / (1 + Math.log(1 + (containing.get(term) || 0)));
    const score = [...entry.has].reduce((sum, term) => sum + weight(term), 0);
    const full = held.reduce((sum, term) => sum + weight(term), 0);
    const coverage = full > 0 ? score / full : 0;
    const single = held.length === 1 && entry.has.size === 1 && (containing.get(held[0]!) || 0) <= 200;
    if (!(entry.phrase || single || (entry.has.size >= 2 && coverage >= 0.5))) continue;
    scored.push({ file: entry.file, line: entry.line, text: entry.text.slice(0, 500), score: Number((entry.phrase ? Math.max(coverage, 0.75) : coverage).toFixed(3)) });
  }
  return scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line).slice(0, limit);
}

/** The first run of four or more words of the question, lower case, or null. */
function phraseOf(question: string): string | null {
  const words = question.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  return words.length >= 4 ? words.slice(0, Math.min(words.length, 6)).join(" ") : null;
}

/** What the records hold for a question, read from the project folder. Never throws. */
export function lookupRecords(question: string, projectDir: string | undefined): { passages: Passage[]; searched: number } {
  if (!projectDir) return { passages: [], searched: 0 };
  const files: Array<{ file: string; text: string }> = [];
  for (const file of recordFiles(projectDir)) {
    try {
      files.push({ file: path.relative(projectDir, file).split(path.sep).join("/"), text: fs.readFileSync(file, "utf8") });
    } catch {
      /* unreadable: not searched */
    }
  }
  return { passages: searchRecords(question, files), searched: files.length };
}

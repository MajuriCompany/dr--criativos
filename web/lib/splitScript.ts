// Splits a long script into TTS-sized parts for the Fluxo Completo batch.
// Plain functions, no React, so the rules can be tested on their own.
//
// Rules:
// - A line that is only "---" always ends a part there (and is dropped).
// - Otherwise parts aim for SPLIT_MIN..SPLIT_MAX characters and are cut only
//   at a line break, so a sentence is never split.
// - A single line longer than SPLIT_MAX is the one exception: it is cut at a
//   sentence end (. ! ? …) inside it, never mid-sentence.
// - Between forced breaks the parts are balanced, so a 5200-char stretch
//   becomes 3 parts of ~1730 rather than 2500 + 2500 + a 200-char leftover.

export const SPLIT_MIN = 2000;
export const SPLIT_MAX = 2500;

const FORCED_BREAK_RE = /^\s*-{3,}\s*$/;
// Sentence end: punctuation, optional closing quote/bracket, then whitespace.
const SENTENCE_END_RE = /[.!?…]+["'”’»)\]]*(?=\s)/g;

export interface ScriptPart {
  text: string;
  length: number;
  // Only when a single sentence is longer than SPLIT_MAX on its own.
  tooLong: boolean;
}

interface Unit {
  // What goes before this unit when it isn't the first of its part: "\n" for
  // a new line ("\n\n" after a blank line), " " for the next sentence of a
  // line that had to be broken.
  sep: string;
  text: string;
}

function splitSentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of line.matchAll(SENTENCE_END_RE)) {
    const end = (m.index ?? 0) + m[0].length;
    const piece = line.slice(start, end).trim();
    if (piece) out.push(piece);
    start = end;
  }
  const rest = line.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

function toUnits(lines: string[]): Unit[] {
  const units: Unit[] = [];
  let blankLines = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      blankLines += 1;
      continue;
    }
    const lineSep = blankLines > 0 ? "\n\n" : "\n";
    blankLines = 0;
    const pieces = line.length > SPLIT_MAX ? splitSentences(line) : [line];
    pieces.forEach((text, i) => units.push({ sep: i === 0 ? lineSep : " ", text }));
  }
  return units;
}

// Cost of one part: 0 inside SPLIT_MIN..SPLIT_MAX, squared shortfall below
// it (so two 1700s beat a 2500 + a 900), and a small per-part cost so fewer
// parts win a tie. Over SPLIT_MAX is not allowed unless it is a single unit.
function partCost(length: number): number {
  const short = Math.max(0, SPLIT_MIN - length);
  return short * short + 1;
}

// Picks the cut points (only between units) with the lowest total cost —
// a greedy fill closes parts too early when lines are long paragraphs.
function packUnits(units: Unit[]): string[] {
  const n = units.length;
  if (n === 0) return [];
  const best = new Array<number>(n + 1).fill(Infinity);
  const cutFrom = new Array<number>(n + 1).fill(0);
  best[0] = 0;
  for (let start = 0; start < n; start++) {
    if (best[start] === Infinity) continue;
    let length = 0;
    for (let end = start + 1; end <= n; end++) {
      length += (end - 1 === start ? 0 : units[end - 1].sep.length) + units[end - 1].text.length;
      if (length > SPLIT_MAX && end - start > 1) break;
      const cost = best[start] + partCost(length);
      if (cost < best[end]) {
        best[end] = cost;
        cutFrom[end] = start;
      }
    }
  }

  const parts: string[] = [];
  for (let end = n; end > 0; end = cutFrom[end]) {
    const slice = units.slice(cutFrom[end], end);
    parts.unshift(slice.map((u, i) => (i === 0 ? u.text : u.sep + u.text)).join(""));
  }
  return parts;
}

export function splitScript(text: string): ScriptPart[] {
  const segments: string[][] = [[]];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (FORCED_BREAK_RE.test(line)) segments.push([]);
    else segments[segments.length - 1].push(line);
  }

  return segments
    .flatMap((lines) => packUnits(toUnits(lines)))
    .map((part) => ({ text: part, length: part.length, tooLong: part.length > SPLIT_MAX }));
}

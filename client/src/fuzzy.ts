// Matching for the command palette. 0 means no match; higher is better.
// Whole substrings beat scattered letters; a match at the start of the text or of a word beats one in the middle.

const isWordStart = (t: string, i: number) => i === 0 || /[\s\-_/(.,:“"']/.test(t[i - 1]);

export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return 1;
  const t = text.toLowerCase();

  // Spaces are ignored in the text too, so "pay r" is a prefix of "Pay rent". `at` is the position in the text.
  let at = t.indexOf(q);
  if (at < 0) {
    const pos: number[] = [];
    let squashed = "";
    for (let i = 0; i < t.length; i++) if (!/\s/.test(t[i])) { squashed += t[i]; pos.push(i); }
    const s = squashed.indexOf(q);
    if (s >= 0) at = pos[s];
  }
  if (at >= 0) return 100 + (at === 0 ? 50 : isWordStart(t, at) ? 25 : 0) - at * 0.1;

  // Letters in order, possibly spread out ("krn" → Kitchen RENovation).
  let score = 0, from = 0, prev = -2;
  for (const ch of q) {
    const i = t.indexOf(ch, from);
    if (i < 0) return 0;
    score += 1 + (i === prev + 1 ? 2 : 0) + (isWordStart(t, i) ? 3 : 0);
    prev = i;
    from = i + 1;
  }
  return Math.min(score, 99) - t.length * 0.01;
}

/** Items that match, best first; ties keep their original order. */
export function rank<T>(query: string, items: T[], text: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, i, s: fuzzyScore(query, text(item)) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map(x => x.item);
}

// A faster drop-in for makefun-diff 1.0.0 (MIT): run(input) returns exactly makefun-diff's patch of
// { old, new } as one JSON string, for every input. Same rule, same answers, less work.
//
// The rule (makefun-diff 1.0.0's header): lines are cut after every "\n" (a last line with no "\n" is
// a line too; two lines are equal only as the same code units, newline or its absence included); the
// common prefix of lines is kept, then the common suffix of the lines left; between them Myers's greedy
// search, which keeps on each diagonal the path reaching furthest into the old text and, when a deletion
// and an insertion reach the same point, takes the deletion's, never moves past either text's end, prunes
// no edge diagonal, and follows every run of lines equal in both as far as it goes; the first path to
// reach both ends is the script. The patch then prints hunks with 3 kept lines of context, runs at most
// 6 kept lines apart sharing a hunk, deletions before insertions, and "%" after a line with no newline.
//
// How this is faster than the house baseline (which builds a linked list of path objects, one object per
// diagonal step and per snake, and compares line strings on every snake step):
//   - lines are interned once to small integer ids (one Map, shared by both texts), so every later
//     comparison is an integer compare on Int32Arrays;
//   - the search keeps only one Int32Array of furthest-x per edit distance d (the classic Myers V
//     table, row d at rows[d][k + d]), no object per path and no per-step allocation;
//   - the script is rebuilt by walking those rows back down, recomputing each step's move with the
//     same tie-break the forward pass used, so the script is byte-identical to the baseline's;
//   - the patch is written by pushing op and line pieces into one array and joining once, with no
//     per-line string built for the common case.
// Nothing is cached across cases: every run(input) interns, searches and renders from scratch.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The patch's first word, and the kept lines a hunk shows before and after each change run. */
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** The id of a line in the shared table, adding it when first seen. */
function intern(map, line) {
  let id = map.get(line);
  if (id === undefined) {
    id = map.size;
    map.set(line, id);
  }
  return id;
}

/**
 * A text's lines (each with its "\n", the last one without when the text does not end in one) and
 * their integer ids in the shared table. The empty text has no lines; "\n" has one, an empty line.
 */
function tokenize(text, map) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const hasLast = parts[last] !== '';
  const n = hasLast ? parts.length : last;
  const lines = new Array(n);
  const ids = new Int32Array(n);
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    lines[i] = line;
    ids[i] = intern(map, line);
  }
  if (hasLast) {
    lines[last] = parts[last];
    ids[last] = intern(map, parts[last]);
  }
  return { lines, ids };
}

/**
 * The runs of the edit script of the middle region (a[off .. off+n), b[off .. off+m)) as
 * [kind, count] pairs in order, kind 0 kept, 1 deleted, 2 inserted: the header's Myers search,
 * run on the V table and rebuilt by backtracking it.
 */
function myersRuns(a, b, off, n, m) {
  if (n === 0 && m === 0) return [];
  const kStar = n - m;
  const A = a.subarray(off, off + n);
  const B = b.subarray(off, off + m);
  // rows[d] is the furthest old-line index reached on each diagonal k of d edits, at rows[d][k + d];
  // -2 marks a diagonal no path reached (an old-line index is never below -1).
  const rows = [];
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && A[x + 1] === B[y + 1]) {
    x++;
    y++;
  }
  const row0 = new Int32Array(1);
  row0[0] = x;
  rows.push(row0);
  // One bounds check is enough for a snake: past the new text's end B[yy + 1] reads undefined,
  // which no integer line id equals, so the run stops there too.
  const n1 = n - 1;
  let D = -1;
  if (x + 1 >= n && y + 1 >= m) {
    D = 0;
  } else {
    outer: for (let d = 1; d <= n + m; d++) {
      const row = new Int32Array(2 * d + 1);
      const prev = rows[d - 1];
      for (let k = -d; k <= d; k += 2) {
        // The deletion's path comes from diagonal k - 1 of d - 1, the insertion's from k + 1.
        const rm = k > -d ? prev[k + d - 2] : -2;
        const ad = k < d ? prev[k + d] : -2;
        // A move past the end of either text is no candidate.
        const canRemove = rm !== -2 && rm < n1;
        const canAdd = ad !== -2 && ad - k < m;
        if (!canRemove && !canAdd) {
          row[k + d] = -2;
          continue;
        }
        // The candidate further into the old text, and the deletion when both reach one point.
        let xx;
        if (canRemove && (!canAdd || rm + 1 >= ad)) xx = rm + 1;
        else xx = ad;
        let yy = xx - k;
        while (xx < n1 && A[xx + 1] === B[yy + 1]) {
          xx++;
          yy++;
        }
        row[k + d] = xx;
        if (xx + 1 >= n && yy + 1 >= m) {
          D = d;
          rows.push(row);
          break outer;
        }
      }
      rows.push(row);
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (D, kStar): each step recomputes the move the forward pass took, so the script
  // is the forward pass's own, and the snake that move was followed by.
  const rev = [];
  let d = D;
  let k = kStar;
  x = rows[D][kStar + D];
  while (d > 0) {
    const prev = rows[d - 1];
    const rm = k > -d ? prev[k + d - 2] : -2;
    const ad = k < d ? prev[k + d] : -2;
    const canRemove = rm !== -2 && rm + 1 < n;
    const canAdd = ad !== -2 && ad - k < m;
    let x0;
    let kind;
    let prevK;
    if (canRemove && (!canAdd || rm + 1 >= ad)) {
      x0 = rm + 1;
      kind = DELETE;
      prevK = k - 1;
    } else {
      x0 = ad;
      kind = INSERT;
      prevK = k + 1;
    }
    if (x - x0 > 0) rev.push([KEEP, x - x0]);
    rev.push([kind, 1]);
    x = prev[prevK + (d - 1)];
    k = prevK;
    d--;
  }
  if (x + 1 > 0) rev.push([KEEP, x + 1]);
  // Reverse, merging runs of one kind that the step-by-step walk split apart.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const step = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === step[0]) last[1] += step[1];
    else runs.push([step[0], step[1]]);
  }
  return runs;
}

/** One patch line: its op, the line, and "%" on a line of its own when the line had no newline. */
function pushLine(out, op, line) {
  if (line.endsWith('\n')) {
    out.push(op, line);
    return;
  }
  out.push(op, line, '\n%\n');
}

/** make.fun's own patch of input.old into input.new (the header's rule). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const a = tokenize(input.old, map);
  const b = tokenize(input.new, map);
  const A = a.ids;
  const B = b.ids;
  const n = A.length;
  const m = B.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...myersRuns(A, B, prefix, n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aLines = a.lines;
  const bLines = b.lines;
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aLines[at]);
  }
  return out.join('');
}

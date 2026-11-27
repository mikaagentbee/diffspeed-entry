// A faster drop-in for makefun-diff 1.0.0.
//
// The rule, restated from the competition spec: a text is cut after every "\n"
// (a "\r" stays part of its line) and a last line with no "\n" is a line too;
// two lines are equal only as the same code units, newline or its absence
// included. The common prefix of lines is kept, then the common suffix of
// what is left; between them Myers's greedy search runs from the first lines,
// keeping on each diagonal the path furthest into the old text, taking the
// deletion when a deletion and an insertion reach the same point, never moving
// past either text's end, pruning no edge diagonal, and following every run of
// lines equal in both as far as it goes; the first path to reach both ends is
// the script. The patch is a header line, then hunks with "@ os ol ns nl"
// headers, "=" / "-" / "+" lines, deletions before insertions, up to 3 kept
// lines around each change run, hunks merged when at most 6 kept lines apart,
// and a line with no trailing newline written with one plus a "%" line.
//
// This module reimplements that rule from scratch, optimised for speed:
//   - every distinct line is interned once to a small integer id, so the
//     search compares integers, never strings;
//   - the search keeps its diagonals in Int32Array rows, one row per edit
//     depth, kept as the trace the backtrack walks, with no objects
//     allocated per cell; the middle loop is indexed by the row slot so the
//     engine can prove every access in range, and the two edge diagonals of
//     each depth are handled on their own, outside the loop;
//   - a diagonal with no path is stored as a huge value, so the range checks
//     that decide a candidate already reject it, while a candidate that
//     loses out is marked -1, below every real position, so the deletion's
//     tie-break still reads correctly;
//   - prefix/suffix trimming, the identical/empty fast paths and the patch
//     assembly all run on the interned ids and the stored line strings.
//
// Exports run(input): the patch string for { old, new }, byte-identical to
// makefun-diff 1.0.0's diffPatch for every input.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A diagonal no path reached, as stored in a row (bigger than any line count). */
const NO_PATH = 1 << 30;
/** A candidate that is no candidate (below every real position). */
const NO_CANDIDATE = -1;

/**
 * A text's lines, each with its "\n" (the last one without, when the text
 * does not end in one). The empty text has no lines.
 */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + (parts[last] === '' ? 0 : 1));
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  return lines;
}

/**
 * Map every line of both texts to a small integer id, shared across the two
 * so equal lines share an id. Returns the two id arrays.
 */
function internLines(aLines, bLines) {
  const ids = new Map();
  const aIds = new Int32Array(aLines.length);
  const bIds = new Int32Array(bLines.length);
  for (let i = 0; i < aLines.length; i++) {
    const line = aLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    aIds[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const line = bLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    bIds[i] = id;
  }
  return { aIds, bIds };
}

/**
 * The edit runs of the middle slices A[0 .. n) into B[0 .. m), as
 * [{ kind, count }] in order, kind one of KEEP / DELETE / INSERT. A and B
 * are the interned id arrays of the two middles. The search is Myers's
 * greedy search with the competition's tie-break: on each diagonal the
 * furthest point into the old text wins, and a deletion wins a tie. A move
 * past either text's end is no candidate.
 */
function middleRuns(A, B, n, m) {
  // Whole-side fast paths: nothing to search, the script is all one kind.
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  // trace[d] is the row of furthest old positions after d edits, indexed by
  // the row slot j = k + d for diagonal k; NO_PATH where no path reached it.
  const trace = [];

  // Depth 0: the opening run of lines equal in both, from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1);
  v0[0] = x;
  trace.push(v0);
  if (x === n && y === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let depth = -1;
  let endK = 0;
  for (let d = 1; d <= n + m; d++) {
    const row = new Int32Array(2 * d + 1);
    const prev = trace[d - 1];
    // Diagonal k = -d: only the insertion from the (d-1)-point on k + 1,
    // which sits at prev[0]. The new line it would consume is at index
    // v + d - 1.
    {
      const v = prev[0];
      let px = NO_PATH;
      if (v + d - 1 < m) {
        px = v;
        let py = px + d;
        while (px < n && py < m && A[px] === B[py]) {
          px++;
          py++;
        }
        if (px === n && py === m) {
          row[0] = px;
          trace.push(row);
          depth = d;
          endK = -d;
          break;
        }
      }
      row[0] = px;
    }
    // Middle diagonals, by row slot j = k + d: the deletion's source is
    // prev[j - 2], the insertion's prev[j].
    for (let j = 2; j <= 2 * d - 2; j += 2) {
      const k = j - d;
      const vd = prev[j - 2];
      const byDel = vd < n ? vd + 1 : NO_CANDIDATE;
      const vi = prev[j];
      const byIns = vi - k - 1 < m ? vi : NO_CANDIDATE;
      if (byDel === NO_CANDIDATE && byIns === NO_CANDIDATE) {
        row[j] = NO_PATH;
        continue;
      }
      // Furthest into the old text wins; a tie goes to the deletion.
      let px = byDel >= byIns ? byDel : byIns;
      let py = px - k;
      // Follow every run of lines equal in both as far as it goes.
      while (px < n && py < m && A[px] === B[py]) {
        px++;
        py++;
      }
      row[j] = px;
      if (px === n && py === m) {
        trace.push(row);
        depth = d;
        endK = k;
        break;
      }
    }
    if (depth >= 0) break;
    // Diagonal k = d: only the deletion from the (d-1)-point on k - 1,
    // which sits at prev[2d - 2].
    {
      const v = prev[2 * d - 2];
      let px = NO_PATH;
      if (v < n) {
        px = v + 1;
        let py = px - d;
        while (px < n && py < m && A[px] === B[py]) {
          px++;
          py++;
        }
        if (px === n && py === m) {
          row[2 * d] = px;
          trace.push(row);
          depth = d;
          endK = d;
          break;
        }
      }
      row[2 * d] = px;
    }
    trace.push(row);
  }
  if (depth < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the trace back from the end, recovering the script in reverse:
  // at each depth the move that led here (recomputed with the same rule),
  // then the run of kept lines the snake covered after it.
  const reversed = [];
  let k = endK;
  for (let d = depth; d >= 1; d--) {
    const row = trace[d];
    const prev = trace[d - 1];
    const endX = row[k + d];
    const j = k + d;
    const vd = j >= 2 ? prev[j - 2] : NO_PATH;
    const byDel = vd < n ? vd + 1 : NO_CANDIDATE;
    const vi = j <= 2 * d - 2 ? prev[j] : NO_PATH;
    const byIns = vi - k - 1 < m ? vi : NO_CANDIDATE;
    let startX;
    let kind;
    if (byDel >= byIns) {
      kind = DELETE;
      startX = byDel;
      k -= 1;
    } else {
      kind = INSERT;
      startX = byIns;
      k += 1;
    }
    const kept = endX - startX;
    if (kept > 0) reversed.push({ kind: KEEP, count: kept });
    reversed.push({ kind, count: 1 });
  }
  if (v0[0] > 0) reversed.push({ kind: KEEP, count: v0[0] });
  reversed.reverse();

  // Neighbouring runs of one kind (a deletion split across depths, and the
  // like) join into a single run.
  const runs = [];
  for (const r of reversed) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/**
 * A patch line: its op, the line, a newline, and "%" on a line of its own
 * when the line ended its text with no newline.
 */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/**
 * make.fun's own patch of input.old into input.new, as one string.
 */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = splitLines(input.old);
  const bLines = splitLines(input.new);
  const n = aLines.length;
  const m = bLines.length;
  const { aIds, bIds } = internLines(aLines, bLines);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let aEnd = n;
  let bEnd = m;
  while (aEnd > prefix && bEnd > prefix && aIds[aEnd - 1] === bIds[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const suffix = n - aEnd;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(
    ...middleRuns(
      aIds.subarray(prefix, aEnd),
      bIds.subarray(prefix, bEnd),
      aEnd - prefix,
      bEnd - prefix,
    ),
  );
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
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
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}

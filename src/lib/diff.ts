export type DiffLineType = "ctx" | "add" | "del";

export interface DiffLine {
  type: DiffLineType;
  lineNo?: number;
  text: string;
}

export interface DiffHunk {
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

interface LineToken {
  text: string;
  eol: boolean;
}

type EditType = "equal" | "add" | "del";

interface Edit {
  type: EditType;
  token: LineToken;
}

interface DiffOp {
  type: EditType;
  oldNo?: number;
  newNo?: number;
  token: LineToken;
}

function splitLines(content: string): LineToken[] {
  if (content.length === 0) return [];
  const parts = content.split("\n");
  const tokens: LineToken[] = [];
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    if (isLast) {
      if (parts[i].length > 0) tokens.push({ text: parts[i], eol: false });
    } else {
      tokens.push({ text: parts[i], eol: true });
    }
  }
  return tokens;
}

function sameToken(a: LineToken, b: LineToken): boolean {
  return a.text === b.text && a.eol === b.eol;
}

/** Myers O((N+M)D) line diff, producing edits in file order. */
function myersDiff(a: LineToken[], b: LineToken[]): Edit[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((token) => ({ type: "add" as const, token }));
  if (m === 0) return a.map((token) => ({ type: "del" as const, token }));

  const max = n + m;
  const v = new Map<number, number>();
  v.set(1, 0);
  const trace: Array<Map<number, number>> = [];

  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const vPrev = v.get(k - 1);
      const vNext = v.get(k + 1);
      let x: number;
      if (k === -d || (k !== d && (vPrev ?? -Infinity) < (vNext ?? -Infinity))) {
        x = vNext ?? 0;
      } else {
        x = (vPrev ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && sameToken(a[x], b[y])) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        return backtrack(trace, a, b);
      }
    }
  }
  throw new Error("diff_failed");
}

function backtrack(
  trace: Array<Map<number, number>>,
  a: LineToken[],
  b: LineToken[],
): Edit[] {
  let x = a.length;
  let y = b.length;
  const edits: Edit[] = [];

  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const k = x - y;
    let prevK: number;
    if (
      k === -d ||
      (k !== d && (v.get(k - 1) ?? -Infinity) < (v.get(k + 1) ?? -Infinity))
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = v.get(prevK) ?? 0;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      edits.push({ type: "equal", token: a[x - 1] });
      x--;
      y--;
    }
    if (d === 0) break;
    if (x === prevX) {
      edits.push({ type: "add", token: b[y - 1] });
      y--;
    } else {
      edits.push({ type: "del", token: a[x - 1] });
      x--;
    }
  }
  return edits.reverse();
}

function toOps(edits: Edit[]): DiffOp[] {
  const ops: DiffOp[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const edit of edits) {
    if (edit.type === "equal") {
      oldNo++;
      newNo++;
      ops.push({ type: "equal", oldNo, newNo, token: edit.token });
    } else if (edit.type === "del") {
      oldNo++;
      ops.push({ type: "del", oldNo, token: edit.token });
    } else {
      newNo++;
      ops.push({ type: "add", newNo, token: edit.token });
    }
  }
  return ops;
}

/**
 * Generates a compact file diff with unified-style hunks containing ONLY
 * changed lines plus `contextLines` (default 2) unchanged lines around them.
 */
export function generateDiff(
  path: string,
  oldContent: string,
  newContent: string,
  contextLines = 2,
): FileDiff {
  if (oldContent === newContent) {
    return { path, added: 0, removed: 0, hunks: [] };
  }

  const context = Math.max(0, Math.floor(contextLines));
  const ops = toOps(myersDiff(splitLines(oldContent), splitLines(newContent)));

  let added = 0;
  let removed = 0;
  const changeIndexes: number[] = [];
  ops.forEach((op, index) => {
    if (op.type === "add") {
      added++;
      changeIndexes.push(index);
    } else if (op.type === "del") {
      removed++;
      changeIndexes.push(index);
    }
  });

  if (changeIndexes.length === 0) {
    return { path, added: 0, removed: 0, hunks: [] };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changeIndexes) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: DiffHunk[] = ranges.map(({ start, end }) => {
    const lines: DiffLine[] = [];
    for (let i = start; i <= end; i++) {
      const op = ops[i];
      if (op.type === "equal") {
        lines.push({ type: "ctx", lineNo: op.newNo, text: op.token.text });
      } else if (op.type === "add") {
        lines.push({ type: "add", lineNo: op.newNo, text: op.token.text });
      } else {
        lines.push({ type: "del", lineNo: op.oldNo, text: op.token.text });
      }
    }
    return { lines };
  });

  return { path, added, removed, hunks };
}

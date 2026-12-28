/** Left, bottom, right, top. */
export type Box = [number, number, number, number];
export type Colour = [number, number, number];
export const apart = (a: Box, b: Box) => a[0] >= b[2] || b[0] >= a[2] || a[1] >= b[3] || b[1] >= a[3] || b[0] >= b[2] || b[1] >= b[3];
const inside = (a: Box, b: Box) => a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];

/** Why a page is held. The first group is about what a reader sees, the second about what this program cannot follow. */
export const HOLD = {
  text_painted_over: 'uncertain_visibility', text_matches_background: 'uncertain_visibility', text_over_image_or_pattern: 'uncertain_visibility', text_colour_unknown: 'uncertain_visibility',
  text_partly_clipped: 'uncertain_visibility', text_struck_out: 'uncertain_visibility', text_over_text: 'uncertain_visibility', annotation_over_text: 'uncertain_visibility',
  drawn_font: 'unsupported_structure', blend_or_mask: 'unsupported_structure', text_used_as_clip: 'unsupported_structure', font_maps_disagree: 'unsupported_structure', layer_depends_on_viewer: 'unsupported_structure',
  reading_order_unclear: 'unsupported_structure', columns_interleaved: 'unsupported_structure', image_only: 'image_only',
} as const;
export type HoldReason = keyof typeof HOLD;

type Glyph = { core: Box; char: string };
type Paint = { box: Box; colour: Colour | null; alpha: number; exact: boolean; seq: number };
type Run = { seq: number; from: number; to: number; up: number; h: number; dir: number; words: number; /** Continues the line of the run before it, after a wide gap. */ gap: boolean };
const CELL = 24, MANY = 600, WORD = /[\p{L}\p{N}]/u, WHITE: Colour = [1, 1, 1];
/** Two colours closer than this look the same to a hurried reader. */
const NEAR = 0.15;
const differs = (a: Colour, b: Colour, alpha: number) => Math.max(...a.map((x, i) => Math.abs(x - b[i]!))) * alpha >= NEAR;

class Grid<T> {
  readonly #cells = new Map<number, T[]>(); readonly #wide: T[] = []; readonly #all: T[] = []; readonly #spend: (n: number) => void;
  constructor(spend: (n: number) => void) { this.#spend = spend; }
  #range(b: Box): [number, number, number, number] | null {
    const r = b.map((x) => Math.floor(x / CELL)) as Box;
    return r.every(Number.isFinite) && (r[2] - r[0] + 1) * (r[3] - r[1] + 1) <= MANY && r.every((x) => Math.abs(x) < 5e5) ? r : null;
  }
  add(b: Box, x: T): void {
    this.#all.push(x);
    const r = this.#range(b);
    if (!r) { this.#wide.push(x); return; }
    for (let i = r[0]; i <= r[2]; i++) for (let j = r[1]; j <= r[3]; j++) { this.#spend(1); const k = i * 1e6 + j, c = this.#cells.get(k); if (c) c.push(x); else this.#cells.set(k, [x]); }
  }
  near(b: Box): Iterable<T> {
    const r = this.#range(b);
    if (!r) { this.#spend(this.#all.length); return this.#all; }
    const out = new Set(this.#wide);
    for (let i = r[0]; i <= r[2]; i++) for (let j = r[1]; j <= r[3]; j++) for (const x of this.#cells.get(i * 1e6 + j) ?? []) out.add(x);
    // A crowded place costs more, or a small file of large boxes would take many seconds before it is refused.
    this.#spend(out.size > 200 ? 5 * out.size : out.size + 1);
    return out;
  }
}

/**
 * What lies over and under the text of one page. It does not draw anything. It asks whether the simple cases that it understands are enough to say that a
 * reader sees each letter, and names a reason to hold the page if they are not.
 */
export class Canvas {
  readonly reasons = new Set<HoldReason>();
  images = 0; letters = 0;
  #seq = 0;
  readonly #glyphs: Grid<Glyph>; readonly #paints: Grid<Paint>; readonly #lines: Box[] = []; readonly #runs: Run[] = [];
  readonly #spend: (n: number) => void;
  constructor(spend: (n: number) => void) { this.#spend = spend; this.#glyphs = new Grid(spend); this.#paints = new Grid(spend); }

  hold(r: HoldReason): void { this.reasons.add(r); }

  /** False for a letter that is printed twice in one place to look bold. */
  glyph(core: Box, char: string, colour: Colour | null, alpha: number): boolean {
    if (!char.trim()) return true;
    const w = core[2] - core[0], h = core[3] - core[1], x = core[0] + w / 2, y = core[1] + h / 2;
    if (WORD.test(char)) for (const g of this.#glyphs.near(core)) {
      if (Math.abs((g.core[0] + g.core[2]) / 2 - x) > 0.35 * w || Math.abs((g.core[1] + g.core[3]) / 2 - y) > 0.5 * h || !WORD.test(g.char)) continue;
      if (g.char === char) return false;
      this.hold('text_over_text');
    }
    this.letters++;
    this.#glyphs.add(core, { core, char });
    if (!colour) { this.hold('text_colour_unknown'); return true; }
    // What counts is the topmost paint that is solid behind the whole letter, and all that lies above it. Below everything is white paper.
    const under = [...this.#paints.near(core)].filter((p) => !apart(core, p.box));
    let solid = -1;
    for (const p of under) if (p.colour && p.exact && p.alpha === 1 && inside(core, p.box) && p.seq > solid) solid = p.seq;
    for (const p of under) {
      if (p.seq < solid) continue;
      if (!p.colour) this.hold('text_over_image_or_pattern'); else if (!differs(colour, p.colour, alpha)) this.hold('text_matches_background');
    }
    if (solid < 0 && !under.some((p) => !p.colour) && !differs(colour, WHITE, alpha)) this.hold('text_matches_background');
    return true;
  }

  /** An area that gets a colour. `exact` means a plain upright rectangle, and `null` a colour that is not known, as in an image. */
  paint(box: Box, colour: Colour | null, alpha: number, exact: boolean): void {
    if (alpha < 0.05 || box[0] >= box[2] || box[1] >= box[3]) return;
    if (!this.reasons.has('text_painted_over')) for (const g of this.#glyphs.near(box)) if (!apart(g.core, box)) { this.hold('text_painted_over'); break; }
    this.#paints.add(box, { box, colour, alpha, exact, seq: this.#seq++ });
  }
  /** A line that is too thin to hide a letter. Through the middle of a word it still changes what the word says. */
  line(box: Box): void { if (box[2] - box[0] > box[3] - box[1]) this.#lines.push(box); }
  /** Something laid over the page after all its content. */
  over(box: Box): boolean { for (const g of this.#glyphs.near(box)) if (!apart(g.core, box)) return true; return false; }

  /** A stretch of text without a jump. Positions are measured along and across the line of writing. */
  run(r: Omit<Run, 'seq'>): void { this.#runs.push({ ...r, seq: this.#runs.length }); }

  finish(): void {
    for (const l of this.#lines) {
      let hit = 0;
      const y = (l[1] + l[3]) / 2;
      for (const g of this.#glyphs.near(l)) if (WORD.test(g.char) && !apart(g.core, [l[0], y - 0.01, l[2], y + 0.01]) && y > g.core[1] + 0.2 * (g.core[3] - g.core[1])) hit++;
      if (hit > 1) { this.hold('text_struck_out'); break; }
    }
    this.#order();
  }
  /** A line drawn between two rows. Then it is a table, and a reader goes across. */
  #ruled(above: Run, below: Run): boolean {
    this.#spend(this.#lines.length);
    return above.dir === 0 && this.#lines.some((l) => l[1] > below.up && l[3] < above.up && l[0] < below.to && l[2] > above.from);
  }
  #order(): void {
    // Neighbouring lines of one paragraph that were written in another order than they are read.
    const byHeight = [...this.#runs].sort((a, b) => a.dir - b.dir || b.up - a.up);
    for (const [i, a] of byHeight.entries()) for (let j = i + 1; j < byHeight.length; j++) {
      const b = byHeight[j]!, d = a.up - b.up, h = Math.max(a.h, b.h);
      this.#spend(1);
      if (a.dir !== b.dir || d > 1.8 * 72) break;
      if (d < 0.45 * h || d > 1.8 * h || b.seq > a.seq || !a.words || !b.words) continue;
      if (Math.min(a.to, b.to) - Math.max(a.from, b.from) > 0.5 * Math.min(a.to - a.from, b.to - b.from)) { this.hold('reading_order_unclear'); return; }
    }
    // Two columns of prose that were written line by line across the gap. Joined, they make sentences that nobody wrote.
    let last: [Run, Run] | null = null;
    for (let i = 1; i < this.#runs.length; i++) {
      const l = this.#runs[i - 1]!, r = this.#runs[i]!;
      if (!r.gap) continue;
      const row: [Run, Run] | null = l.words >= 3 && r.words >= 3 ? [l, r] : null;
      if (row && last && Math.abs(last[1].from - r.from) < r.h && Math.abs(last[0].from - l.from) < l.h && Math.abs(last[0].up - l.up) < 1.65 * l.h && !this.#ruled(last[0], r)) { this.hold('columns_interleaved'); return; }
      last = row;
    }
  }
}

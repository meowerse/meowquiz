import type { Quiz } from "../contracts/quiz";

export interface EditorFrame {
  quiz: Quiz;
  theme: number;
}

const LIMIT = 80;
const TYPING_INTERVAL = 750;

/**
 * Editor updates are immutable, so retaining a frame shares every unchanged
 * theme/question. Never carry one across a document change or a successful save:
 * the previous media folder can be pruned at that boundary.
 */
export class EditorHistory {
  private past: EditorFrame[] = [];
  private future: EditorFrame[] = [];
  private field: string | undefined;
  private typedAt = 0;
  private baseline: EditorFrame | null = null;

  start(frame: EditorFrame | null): void {
    this.baseline = frame;
    this.past = [];
    this.future = [];
    this.field = undefined;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  atStart(quiz: Quiz): boolean {
    return quiz === this.baseline?.quiz;
  }

  record(before: EditorFrame, field?: string, now = performance.now()): void {
    if (!field || this.field !== field || now - this.typedAt > TYPING_INTERVAL) {
      this.past.push(before);
      if (this.past.length > LIMIT) this.past.shift();
    }
    this.field = field;
    this.typedAt = now;
    this.future = [];
  }

  move(direction: "undo" | "redo" | "reset", current: EditorFrame): EditorFrame | null {
    if (direction === "reset") {
      if (!this.baseline || this.atStart(current.quiz)) return null;
      this.record(current);
      return this.baseline;
    }
    const undo = direction === "undo";
    const next = (undo ? this.past : this.future).pop();
    if (!next) return null;
    (undo ? this.future : this.past).push(current);
    this.field = undefined;
    return next;
  }
}

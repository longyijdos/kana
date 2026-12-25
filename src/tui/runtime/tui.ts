import { getTerminalColorMode, truncateToWidth, visibleWidth } from "../render";
import {
  ANIMATION_FRAME_INTERVAL_MS,
  extractAnimatedRows,
  runAnimationFrame,
  UNCOLORED_ANIMATION_FRAME_INTERVAL_MS,
} from "./animation";
import { type Component, Container } from "./component";
import { CURSOR_MARKER } from "./cursor";
import type { Terminal } from "./terminal";

type InputListenerResult = { consume?: boolean; data?: string } | undefined;
type InputListener = (data: string) => InputListenerResult;
type ChangedRange = { first: number; last: number };
const GOODBYE_MESSAGE = "Goodbye from Kana.";

export class Tui extends Container {
  private focusedComponent?: Component;
  private readonly inputListeners = new Set<InputListener>();
  // Main-screen rendering can only move within the visible terminal viewport.
  // These rows are logical positions in the rendered line buffer.
  private previousLines: string[] = [];
  private previousRenderedLines: string[] = [];
  private previousWidth = 0;
  private previousHeight = 0;
  private previousViewportTop = 0;
  private hardwareCursorRow = 0;
  private hasRendered = false;
  private renderRequested = false;
  private renderTimer?: ReturnType<typeof setTimeout>;
  private animationTimer?: ReturnType<typeof setTimeout>;
  private animationOriginMs?: number;
  private previousAnimatedRows = new Map<number, string>();
  private stopped = true;

  constructor(
    readonly terminal: Terminal,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    this.hasRendered = false;
    this.renderRequested = false;
    this.clearAnimationTimer();
    this.animationOriginMs = undefined;
    this.previousAnimatedRows = new Map();
    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.requestRender(),
    );
    // Keep the first paint responsive while leaving full-redraw selection to
    // renderNow(), just like every later declarative render request.
    this.renderRequested = true;
    queueMicrotask(() => {
      this.renderRequested = false;
      this.renderNow();
    });
  }

  stop(message = GOODBYE_MESSAGE): void {
    this.stopped = true;

    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = undefined;
    }
    this.clearAnimationTimer();
    this.animationOriginMs = undefined;
    this.previousAnimatedRows = new Map();
    this.renderRequested = false;

    this.terminal.stop();
    this.terminal.write(`\x1b[2J\x1b[H\x1b[3J${message}\r\n`);
  }

  setFocus(component: Component | undefined): void {
    this.focusedComponent = component;
  }

  getFocus(): Component | undefined {
    return this.focusedComponent;
  }

  addInputListener(listener: InputListener): () => void {
    this.inputListeners.add(listener);

    return () => {
      this.inputListeners.delete(listener);
    };
  }

  requestRender(): void {
    if (this.stopped) {
      return;
    }

    if (this.renderRequested) {
      return;
    }

    this.renderRequested = true;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.renderRequested = false;
      this.renderNow();
    }, 16);
  }

  private handleInput(data: string): void {
    let current = data;

    for (const listener of this.inputListeners) {
      const result = listener(current);

      if (result?.consume) {
        this.requestRender();
        return;
      }

      if (result?.data !== undefined) {
        current = result.data;
      }
    }

    this.focusedComponent?.handleInput?.(current);
    this.requestRender();
  }

  private renderNow(): void {
    if (this.stopped) {
      return;
    }

    const width = Math.max(this.terminal.columns, 1);
    const height = Math.max(this.terminal.rows, 1);
    const now = this.now();
    const phaseMs =
      this.animationOriginMs === undefined ? 0 : Math.max(0, now - this.animationOriginMs);
    const { result: rendered, signatures } = runAnimationFrame(phaseMs, () =>
      this.render(width, height),
    );
    const animatedRows = extractAnimatedRows(rendered, signatures);
    const extractedCursor = extractCursorPosition(rendered);
    // A visible but disabled editor still emits its layout marker. Only a
    // focused component may own the hardware cursor; otherwise forced exit
    // would leave the shell prompt inside the editor instead of after it.
    const cursor = this.focusedComponent === undefined ? undefined : extractedCursor;
    const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
    const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;

    // Keep off-screen animated rows frozen when their underlying content did not
    // change, so animation ticks never clear terminal scrollback.
    if (this.hasRendered && !widthChanged && !heightChanged && animatedRows.size > 0) {
      for (const [index, signature] of animatedRows) {
        if (
          index < this.previousViewportTop &&
          index < this.previousRenderedLines.length &&
          this.previousAnimatedRows.get(index) === signature
        ) {
          rendered[index] = this.previousRenderedLines[index]!;
        }
      }
    }

    const lines = rendered.map((line, index) =>
      // Cached transcript components return the same strings between keystrokes.
      // Reuse their normalized form to avoid recalculating CJK display widths.
      this.previousWidth === width && this.previousRenderedLines[index] === line
        ? this.previousLines[index]!
        : normalizeLine(line, width),
    );
    const nextViewportTop = viewportTopFor(lines.length, height);
    let hasVisibleAnimation = false;
    for (const row of animatedRows.keys()) {
      if (row >= nextViewportTop) {
        hasVisibleAnimation = true;
        break;
      }
    }

    this.previousRenderedLines = rendered;
    this.previousAnimatedRows = animatedRows;
    this.syncAnimationTimer(hasVisibleAnimation, now);

    if (!this.hasRendered || widthChanged || heightChanged) {
      this.fullRender(lines, cursor, width, height);
      return;
    }

    const changed = findChangedRange(this.previousLines, lines);
    const grew = lines.length > this.previousLines.length;
    const shrank = lines.length < this.previousLines.length;

    if (!changed && !grew && !shrank) {
      this.positionHardwareCursor(cursor, width, height);
      this.previousWidth = width;
      this.previousHeight = height;
      return;
    }

    if (changed && changed.first < this.previousViewportTop) {
      // The changed line has already scrolled out of the visible working area.
      // Redraw the current screen instead of corrupting terminal scrollback.
      this.fullRender(lines, cursor, width, height);
      return;
    }

    const nextTail = Math.max(0, lines.length - 1);

    if (shrank && nextTail < this.previousViewportTop) {
      this.fullRender(lines, cursor, width, height);
      return;
    }

    if (!this.renderChangedLines(lines, changed, cursor, width, height)) {
      this.fullRender(lines, cursor, width, height);
    }
  }

  private fullRender(
    lines: string[],
    cursor: { row: number; column: number } | undefined,
    width: number,
    height: number,
  ): void {
    const viewportTop = viewportTopFor(lines.length, height);
    let buffer = `\x1b[?2026h\x1b[?25l\x1b[2J\x1b[H\x1b[3J${lines.join("\r\n")}`;

    this.previousViewportTop = viewportTop;

    const positioned = this.appendHardwareCursorPosition(
      buffer,
      cursor,
      Math.max(0, lines.length - 1),
      width,
      height,
    );

    buffer = `${positioned.buffer}\x1b[?2026l`;

    this.terminal.write(buffer);
    this.hardwareCursorRow = positioned.row;
    this.hasRendered = true;
    this.previousLines = lines;
    this.previousWidth = width;
    this.previousHeight = height;
  }

  private renderChangedLines(
    lines: string[],
    changed: ChangedRange | undefined,
    cursor: { row: number; column: number } | undefined,
    width: number,
    height: number,
  ): boolean {
    const previousLineCount = this.previousLines.length;
    const previousViewportBottom = this.previousViewportTop + height - 1;
    const isAddressable = (row: number) =>
      row >= this.previousViewportTop && row <= previousViewportBottom;

    if (!isAddressable(this.hardwareCursorRow)) {
      return false;
    }

    if (changed && (!isAddressable(changed.first) || !isAddressable(changed.last))) {
      return false;
    }

    if (lines.length > previousLineCount) {
      const appendAnchor = Math.max(0, previousLineCount - 1);

      if (!isAddressable(appendAnchor)) {
        return false;
      }
    }

    if (lines.length < previousLineCount && !isAddressable(lines.length)) {
      return false;
    }

    let buffer = "\x1b[?2026h\x1b[?25l";
    let currentRow = this.hardwareCursorRow;

    if (changed) {
      buffer = moveToRow(buffer, currentRow, changed.first);
      buffer += "\r";

      for (let index = changed.first; index <= changed.last; index += 1) {
        if (index > changed.first) {
          buffer += "\r\n";
        }

        buffer += `\x1b[2K${lines[index]}`;
      }

      currentRow = changed.last;
    }

    if (lines.length > previousLineCount) {
      const appendAnchor = Math.max(0, previousLineCount - 1);
      buffer = moveToRow(buffer, currentRow, appendAnchor);
      buffer += previousLineCount === 0 ? "\r" : "\r\n";

      for (let index = previousLineCount; index < lines.length; index += 1) {
        if (index > previousLineCount) {
          buffer += "\r\n";
        }

        buffer += `\x1b[2K${lines[index]}`;
      }

      currentRow = lines.length - 1;
      // A prior local shrink can leave logical rows in scrollback even when the
      // frame is shorter than the terminal. Appending can advance this boundary,
      // but it cannot make those rows addressable again.
      this.previousViewportTop = Math.max(
        this.previousViewportTop,
        viewportTopFor(lines.length, height),
      );
    }

    if (lines.length < previousLineCount) {
      buffer = moveToRow(buffer, currentRow, lines.length);
      buffer += "\r";

      for (let index = lines.length; index < previousLineCount; index += 1) {
        if (index > lines.length) {
          buffer += "\r\n";
        }

        buffer += "\x1b[2K";
      }

      const nextTail = Math.max(0, lines.length - 1);
      buffer = moveToRow(buffer, previousLineCount - 1, nextTail);
      currentRow = nextTail;
    }

    const positioned = this.appendHardwareCursorPosition(buffer, cursor, currentRow, width, height);

    buffer = `${positioned.buffer}\x1b[?2026l`;
    this.terminal.write(buffer);

    this.hardwareCursorRow = positioned.row;
    this.previousLines = lines;
    this.previousWidth = width;
    this.previousHeight = height;
    return true;
  }

  private positionHardwareCursor(
    cursor: { row: number; column: number } | undefined,
    width: number,
    height: number,
  ): void {
    const sequence = this.formatHardwareCursorSequence(
      cursor,
      this.hardwareCursorRow,
      width,
      height,
    );
    if (!sequence || !cursor) {
      this.terminal.write("\x1b[?25l");
      return;
    }
    this.terminal.write(sequence);
    this.hardwareCursorRow = cursor.row;
  }

  private appendHardwareCursorPosition(
    buffer: string,
    cursor: { row: number; column: number } | undefined,
    currentRow: number,
    width: number,
    height: number,
  ): { buffer: string; row: number } {
    const sequence = this.formatHardwareCursorSequence(cursor, currentRow, width, height);
    if (!sequence || !cursor) {
      return { buffer, row: currentRow };
    }
    // Keep the cursor hidden while repainting, then reveal it at its final
    // position before releasing synchronized output.
    return { buffer: `${buffer}${sequence}`, row: cursor.row };
  }

  private formatHardwareCursorSequence(
    cursor: { row: number; column: number } | undefined,
    currentRow: number,
    width: number,
    height: number,
  ): string | undefined {
    if (!cursor) {
      return undefined;
    }

    const viewportBottom = this.previousViewportTop + height - 1;
    if (cursor.row < this.previousViewportTop || cursor.row > viewportBottom) {
      return undefined;
    }

    return `${moveToRow("", currentRow, cursor.row)}\x1b[${Math.min(cursor.column, width - 1) + 1}G\x1b[?25h`;
  }

  private syncAnimationTimer(needsAnimation: boolean, now: number): void {
    if (!needsAnimation || this.stopped) {
      this.clearAnimationTimer();
      this.animationOriginMs = undefined;
      return;
    }

    this.animationOriginMs ??= now;
    if (this.animationTimer) {
      return;
    }

    const intervalMs =
      getTerminalColorMode() === "uncolored"
        ? UNCOLORED_ANIMATION_FRAME_INTERVAL_MS
        : ANIMATION_FRAME_INTERVAL_MS;
    this.animationTimer = setTimeout(() => {
      this.animationTimer = undefined;
      if (this.stopped || this.renderRequested) {
        return;
      }
      this.renderNow();
    }, intervalMs);
  }

  private clearAnimationTimer(): void {
    if (this.animationTimer) {
      clearTimeout(this.animationTimer);
      this.animationTimer = undefined;
    }
  }
}

export function extractCursorPosition(
  lines: string[],
): { row: number; column: number } | undefined {
  for (const [row, line] of [...lines.entries()].reverse()) {
    const markerIndex = line.indexOf(CURSOR_MARKER);

    if (markerIndex < 0) {
      continue;
    }

    const beforeMarker = line.slice(0, markerIndex);
    lines[row] = line.slice(0, markerIndex) + line.slice(markerIndex + CURSOR_MARKER.length);

    return {
      row,
      column: visibleWidth(beforeMarker),
    };
  }

  return undefined;
}

function normalizeLine(line: string, width: number): string {
  // iTerm2 and Terminal.app advance the cursor for U+200B despite its zero width.
  // Dropping it keeps a full-width row from wrapping and shifting relative repaints.
  const visible = line.replaceAll("\u200b", "");
  const truncated = visibleWidth(visible) > width ? truncateToWidth(visible, width) : visible;

  return `${truncated}\x1b[0m`;
}

function findChangedRange(previousLines: string[], lines: string[]): ChangedRange | undefined {
  const sharedLineCount = Math.min(previousLines.length, lines.length);
  let first = -1;
  let last = -1;

  for (let index = 0; index < sharedLineCount; index += 1) {
    if (previousLines[index] !== lines[index]) {
      if (first === -1) {
        first = index;
      }

      last = index;
    }
  }

  return first === -1 ? undefined : { first, last };
}

function moveToRow(buffer: string, fromRow: number, toRow: number): string {
  const rowDelta = toRow - fromRow;

  if (rowDelta > 0) {
    return `${buffer}\x1b[${rowDelta}B`;
  }

  if (rowDelta < 0) {
    return `${buffer}\x1b[${-rowDelta}A`;
  }

  return buffer;
}

function viewportTopFor(lineCount: number, height: number): number {
  return Math.max(0, Math.max(lineCount, height) - height);
}

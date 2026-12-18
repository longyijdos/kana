import type { UserImage } from "@/core";
import type {
  KanaPromptTemplate,
  KanaSkillActivation,
  KanaTodoItem,
  MemoryConsolidationActivity,
} from "@/kana";

import {
  base64ByteLength,
  color,
  formatByteSize,
  graphemeSegments,
  type HighlightedLineToken,
  normalizeLineEndings,
  renderHighlightedLine,
  truncateToWidth,
  visibleWidth,
} from "../../render";
import type { Component } from "../../runtime";
import {
  isCtrlKey,
  isCtrlV,
  isDown,
  isEnter,
  isEscape,
  isPrintable,
  isShiftEnter,
  isTab,
  isUp,
} from "../../runtime";
import { tuiTheme } from "../../theme";
import { BracketedPasteBuffer } from "../../utils/bracketed-paste";
import { ListViewport, visibleLimitForHeight } from "../../utils/list-viewport";
import { TodoChecklistBlock } from "../chat-blocks/todo-checklist-block";
import {
  PROMPT_PREFIX,
  renderOverflowIndicator,
  renderRule,
  renderStripHeader,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "../chrome";
import {
  type CommandState,
  completeCommand,
  createCommandSubmit,
  createRandomPromptPlaceholder,
  formatPromptCommandHelpLine,
  getCommandState,
  type PromptSubmit,
} from "./commands";
import { createEditorDisplayState, splitEditorDisplayRange } from "./display";
import { resolveEditorInputAction } from "./input-actions";
import {
  createPasteInsertAction,
  createTextInsertAction,
  moveCursorVertically,
  renderInputLine,
} from "./input-frame";
import { createInputLayout, findInputCursorLine } from "./input-layout";
import {
  type EditorBackgroundActivityItem,
  type EditorInputPreviews,
  type EditorNotice,
  type EditorQueuedInput,
  type EditorScheduledInputSummary,
  type EditorUserTaskItem,
  hasInputPreviews,
  renderEditorNotice,
  renderInputPreviews,
  renderMemoryActivity,
} from "./previews";
import {
  completeSkillReference,
  createSkillReferenceSubmit,
  formatSkillReferenceHelpLine,
  getSkillReferenceState,
  type SkillReferenceState,
} from "./skills";
import { applyEditorAction, type EditorAction, LONG_PASTE_CHARACTER_THRESHOLD } from "./state";
import { renderStatusLine, type StatusLineState } from "./status-line";
import {
  completePromptTemplate,
  createPromptTemplateSubmit,
  formatPromptTemplateHelpLine,
  getPromptTemplateState,
  type PromptTemplateState,
} from "./templates";
import type { CollapsedPaste, EditorDisplayState, EditorTextState } from "./text-state";

const MAX_INPUT_LINES = 5;
const COMMAND_PALETTE_VISIBLE_LIMIT = 10;
const MAX_INPUT_IMAGES = 10;

export type EditorOptions = {
  model?: string;
  cleanMode?: boolean;
  commandPaletteVisibleLimit?: number;
  collapseLongPastes?: boolean;
  promptTemplates?: readonly KanaPromptTemplate[];
  skills?: readonly KanaSkillActivation[];
};

type EditorHistoryEntry = {
  value: string;
  collapsedPastes: CollapsedPaste[];
};

type EditorPaletteState =
  | ({ kind: "command" } & CommandState)
  | ({ kind: "template" } & PromptTemplateState)
  | ({ kind: "skill" } & SkillReferenceState)
  | {
      kind: "none";
      isCommandMode: false;
      showPalette: false;
      query: "";
      suggestions: [];
    };

export class Editor implements Component {
  private state: EditorTextState = {
    value: "",
    cursorOffset: 0,
    collapsedPastes: [],
  };
  private history: EditorHistoryEntry[] = [];
  private historyIndex = -1;
  private readonly paletteViewport: ListViewport;
  private readonly maximumVisibleSuggestions: number;
  private readonly collapseLongPastes: boolean;
  private readonly promptTemplates: readonly KanaPromptTemplate[];
  private readonly skills: readonly KanaSkillActivation[];
  private lastPaletteKey = "";
  private readonly bracketedPaste = new BracketedPasteBuffer();
  private model?: string;
  private inputColumns = 80;
  private inputVisibleLines = MAX_INPUT_LINES;
  private inputViewportStartLine: number | undefined;
  private loading = false;
  private statusState: StatusLineState = {};
  private readonly todoChecklist = new TodoChecklistBlock();
  private hasTodoItems = false;
  private previews: EditorInputPreviews = {
    queuedInputs: [],
    backgroundActivity: [],
    pendingUserTasks: [],
  };
  private memoryActivity: MemoryConsolidationActivity[] = [];
  private notice?: EditorNotice;
  private paletteDismissed = false;
  private images: UserImage[] = [];
  // Keep the selected tip stable between submissions so terminal redraws do not make it flicker.
  private placeholder = createRandomPromptPlaceholder();

  onSubmit?: (submit: PromptSubmit) => void;
  onQueue?: (submit: PromptSubmit) => void;
  onPasteClipboard?: () => void;
  onEscape?: () => void;
  onError?: (error: unknown) => void;

  constructor(options: EditorOptions = {}) {
    this.model = options.model;
    this.statusState.cleanMode = options.cleanMode;
    this.maximumVisibleSuggestions =
      options.commandPaletteVisibleLimit ?? COMMAND_PALETTE_VISIBLE_LIMIT;
    this.collapseLongPastes = options.collapseLongPastes ?? true;
    this.promptTemplates = options.promptTemplates ?? [];
    this.skills = options.skills ?? [];
    this.paletteViewport = new ListViewport(this.maximumVisibleSuggestions);
  }

  getText(): string {
    return this.state.value;
  }

  setText(value: string): void {
    const normalized = normalizeLineEndings(value);
    const killBuffer = this.state.killBuffer;

    this.state = {
      value: normalized,
      cursorOffset: normalized.length,
      collapsedPastes: [],
      ...(killBuffer === undefined ? {} : { killBuffer }),
    };
    this.inputViewportStartLine = undefined;
    this.historyIndex = -1;
    this.paletteDismissed = false;
    this.syncPaletteSelection();
  }

  clear(): void {
    this.setText("");
    this.images = [];
  }

  setLoading(loading: boolean): void {
    this.loading = loading;
  }

  hasDraft(): boolean {
    return this.state.value.length > 0 || this.images.length > 0;
  }

  attachImage(image: UserImage): void {
    if (this.images.length >= MAX_INPUT_IMAGES) {
      throw new Error(`Kana supports at most ${MAX_INPUT_IMAGES} images in one input.`);
    }
    this.images.push(image);
  }

  setModel(model: string | undefined): void {
    this.model = model;
  }

  addToHistory(value: string): void {
    const prompt = value.trim();

    if (!prompt || this.history[0]?.value === prompt) {
      return;
    }

    this.history.unshift(this.createHistoryEntry(prompt));

    if (this.history.length > 100) {
      this.history.pop();
    }
  }

  updateStatus(state: Partial<StatusLineState>): void {
    this.statusState = {
      ...this.statusState,
      ...state,
    };
  }

  setQueuedInputs(inputs: EditorQueuedInput[]): void {
    this.previews = { ...this.previews, queuedInputs: inputs };
  }

  setScheduledInputSummary(summary: EditorScheduledInputSummary | undefined): void {
    this.previews = { ...this.previews, scheduledInputSummary: summary };
  }

  setBackgroundActivity(items: EditorBackgroundActivityItem[]): void {
    this.previews = { ...this.previews, backgroundActivity: items };
  }

  setPendingUserTasks(items: EditorUserTaskItem[]): void {
    this.previews = { ...this.previews, pendingUserTasks: items };
  }

  setMemoryActivity(items: MemoryConsolidationActivity[]): void {
    this.memoryActivity = items;
  }

  setTodoItems(items: readonly KanaTodoItem[]): void {
    this.todoChecklist.setItems(items);
    this.hasTodoItems = items.some((item) => item.status !== "completed");
  }

  setNotice(notice: EditorNotice | undefined): void {
    this.notice = notice;
  }

  clearNotice(restorePalette = false): void {
    this.notice = undefined;
    if (restorePalette) {
      this.paletteDismissed = false;
    }
  }

  invalidate(): void {
    this.todoChecklist.invalidate();
  }

  render(width: number, availableHeight?: number): string[] {
    const promptWidth = visibleWidth(PROMPT_PREFIX);
    // Leave a cell for the hardware cursor after a full row.
    const inputColumns = Math.max(1, width - promptWidth - 1);
    const paletteState = this.getPaletteState();
    const showPalette = !this.loading && !this.paletteDismissed && paletteState.showPalette;
    const showStatus = !showPalette && (availableHeight === undefined || availableHeight >= 4);
    const imageRows = this.images.length > 0 ? 1 : 0;
    const showNotice =
      !this.loading &&
      this.notice !== undefined &&
      (availableHeight === undefined || availableHeight >= 4 + imageRows);
    const showMemory =
      showStatus &&
      this.memoryActivity.length > 0 &&
      (availableHeight === undefined || availableHeight >= 4 + imageRows + (showNotice ? 1 : 0));
    const inputReservedRows =
      1 +
      imageRows +
      (showStatus ? 1 : 0) +
      (showPalette ? 3 : 0) +
      (showNotice ? 1 : 0) +
      (showMemory ? 1 : 0);
    const maximumInputLines = visibleLimitForHeight(
      MAX_INPUT_LINES,
      availableHeight,
      inputReservedRows,
    );
    this.inputColumns = inputColumns;
    this.inputVisibleLines = maximumInputLines;
    const display = createEditorDisplayState(this.state);
    const inputValue = this.loading
      ? `${display.value}${display.value ? " " : ""}(Loading...)`
      : display.value;
    const layout = createInputLayout({
      value: inputValue,
      cursorOffset: this.loading ? inputValue.length : display.cursorOffset,
      columns: inputColumns,
      maxLines: maximumInputLines,
      preferredStartLine: this.inputViewportStartLine,
    });
    this.inputViewportStartLine = layout.startLine;
    const lines: string[] = [];

    if (this.images.length > 0) {
      lines.push(formatImageSummary(this.images));
    }

    for (const [index, line] of layout.lines.entries()) {
      const linePrompt = index === 0 ? PROMPT_PREFIX : " ".repeat(promptWidth);
      const promptEnd = Math.max(0, display.value.length - line.startOffset);
      const tokens: HighlightedLineToken[] = this.loading
        ? [
            { text: linePrompt + line.text.slice(0, promptEnd), color: tuiTheme.textMuted },
            { text: line.text.slice(promptEnd), color: tuiTheme.command },
          ]
        : [
            ...(linePrompt ? [{ text: linePrompt, color: tuiTheme.accent }] : []),
            ...renderInputLine(line, index === layout.cursor.line, display, {
              placeholder: truncateToWidth(this.placeholder, this.inputColumns),
              renderText: (text, start) => this.renderInputTokens(text, start, display),
            }),
          ];
      lines.push(renderHighlightedLine(tokens));
    }

    lines.push(renderRule(width));
    if (showPalette) {
      if (showNotice && this.notice) {
        lines.push(renderEditorNotice(this.notice, width));
      }
      const commandPaletteHeight =
        availableHeight === undefined
          ? undefined
          : Math.max(1, Math.floor(availableHeight) - lines.length);
      lines.push(...this.renderSuggestionPalette(paletteState, width, commandPaletteHeight));
    }

    if (showStatus) {
      lines.push(renderStatusLine(width, this.model, this.statusState));
    }

    if (!showPalette && showNotice && this.notice) {
      lines.push(renderEditorNotice(this.notice, width));
    }

    if (showMemory) {
      lines.push(renderMemoryActivity(this.memoryActivity));
    }

    if (!showPalette && (this.hasTodoItems || hasInputPreviews(this.previews))) {
      const previewHeight =
        availableHeight === undefined
          ? undefined
          : Math.max(0, Math.floor(availableHeight) - lines.length);
      lines.push(...renderInputPreviews(this.previews, width, previewHeight, this.todoChecklist));
    }

    return lines.map((line) => truncateToWidth(line, width));
  }

  handleInput(data: string): void {
    const wasPaletteDismissed = this.paletteDismissed;
    this.notice = undefined;
    this.paletteDismissed = false;
    const paste = this.bracketedPaste.consume(data);

    if (paste !== undefined) {
      if (paste.text) {
        this.applyPaste(paste.text);
      }
      if (paste.remaining) {
        queueMicrotask(() => this.handleInput(paste.remaining));
      }
      return;
    }

    if (isEscape(data)) {
      this.onEscape?.();
      return;
    }

    if (isCtrlV(data)) {
      this.onPasteClipboard?.();
      return;
    }

    if (isShiftEnter(data)) {
      this.applyText("\n");
      return;
    }

    if (isEnter(data)) {
      this.placeholder = createRandomPromptPlaceholder(Math.random, this.placeholder);
      const paletteState = this.getPaletteState();
      if (
        wasPaletteDismissed &&
        paletteState.showPalette &&
        !paletteState.suggestions.some((candidate) => candidate.name === paletteState.query)
      ) {
        return;
      }
      const submit = this.createSubmit(paletteState);
      if (submit) {
        this.onSubmit?.(submit);
      }
      if (this.notice !== undefined && this.getPaletteState().showPalette) {
        this.paletteDismissed = true;
      }
      return;
    }

    const editAction = resolveEditorInputAction(data);
    if (editAction) {
      if (editAction.type === "deleteBefore" && !this.state.value && this.images.length > 0) {
        this.images.pop();
        return;
      }
      this.applyAction(editAction);
      return;
    }

    const historyUp = isCtrlKey(data, "p");
    const historyDown = isCtrlKey(data, "n");
    if (isUp(data) || isDown(data) || historyUp || historyDown) {
      const paletteState = this.getPaletteState();
      const direction = isUp(data) || historyUp ? -1 : 1;

      if (paletteState.showPalette && paletteState.suggestions.length > 0) {
        this.paletteViewport.move(direction, paletteState.suggestions.length);
        return;
      }

      if (historyUp || historyDown) {
        this.navigateHistory(direction === -1 ? 1 : -1);
        return;
      }

      if (!this.moveVertically(direction) && !this.moveToBoundary(direction)) {
        this.navigateHistory(direction === -1 ? 1 : -1);
      }
      return;
    }

    if (isTab(data)) {
      const paletteState = this.getPaletteState();
      if (wasPaletteDismissed && paletteState.showPalette) {
        return;
      }
      const completed = paletteState.showPalette
        ? completePaletteSuggestion(paletteState, this.paletteViewport.selectedIndex)
        : undefined;
      if (completed !== undefined) {
        this.setText(completed);
        return;
      }

      const submit = this.createSubmit(paletteState);
      if (submit) {
        this.onQueue?.(submit);
      }
      return;
    }

    if (isPrintable(data)) {
      this.applyText(data);
    }
  }

  private renderInputTokens(
    text: string,
    absoluteStart: number,
    display: EditorDisplayState,
  ): HighlightedLineToken[] {
    return splitEditorDisplayRange(display, absoluteStart, absoluteStart + text.length).flatMap(
      (segment) =>
        segment.collapsedPaste
          ? [{ text: segment.text, color: tuiTheme.textMuted }]
          : this.renderSpecialInputTokens(segment.text, segment.startOffset, display.value),
    );
  }

  private renderSpecialInputTokens(
    text: string,
    absoluteStart: number,
    displayValue: string,
  ): HighlightedLineToken[] {
    const commandEnd = specialInputTokenEnd(displayValue);

    if (commandEnd === undefined || !text) {
      return text ? [{ text, color: tuiTheme.text }] : [];
    }

    const absoluteEnd = absoluteStart + text.length;

    if (absoluteStart >= commandEnd || absoluteEnd <= 0) {
      return [{ text, color: tuiTheme.text }];
    }

    const highlightEnd = Math.min(text.length, commandEnd - absoluteStart);
    const command = text.slice(0, highlightEnd);
    const after = text.slice(highlightEnd);

    return [
      ...(command ? [{ text: command, color: tuiTheme.command }] : []),
      ...(after ? [{ text: after, color: tuiTheme.text }] : []),
    ];
  }

  private renderSuggestionPalette(
    paletteState: EditorPaletteState,
    width: number,
    availableHeight?: number,
  ): string[] {
    if (!paletteState.showPalette) {
      return [];
    }

    if (paletteState.suggestions.length === 0) {
      return [
        color(
          paletteState.kind === "template"
            ? "No matching prompt templates"
            : paletteState.kind === "skill"
              ? "No matching Skills"
              : "No matching commands",
          tuiTheme.error,
        ),
      ];
    }

    this.paletteViewport.setVisibleLimit(
      visibleLimitForHeight(this.maximumVisibleSuggestions, availableHeight, 2),
      paletteState.suggestions.length,
    );
    const viewport = this.paletteViewport.window(paletteState.suggestions.length);
    const lines: string[] = [];
    const label =
      paletteState.kind === "template"
        ? "templates"
        : paletteState.kind === "skill"
          ? "Skills"
          : "commands";

    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", label));
    }

    for (let index = viewport.start; index < viewport.end; index += 1) {
      const selected = index === this.paletteViewport.selectedIndex;
      const prefix = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const helpLine = formatPaletteHelpLine(
        paletteState,
        index,
        this.skills,
        this.promptTemplates,
      );
      const line = truncateToWidth(`${prefix}${helpLine}`, width);

      lines.push(color(line, selected ? tuiTheme.command : tuiTheme.textMuted));
    }

    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", label));
    }

    return lines;
  }

  private applyText(text: string): void {
    const action = createTextInsertAction(text);
    if (action) this.applyAction(action);
  }

  private applyPaste(text: string): void {
    const action = createPasteInsertAction(text, this.collapseLongPastes);
    if (action) this.applyAction(action);
  }

  private applyAction(action: EditorAction): void {
    const previousValue = this.state.value;
    this.state = applyEditorAction(this.state, action);
    if (this.state.value !== previousValue) {
      this.historyIndex = -1;
    }
    this.syncPaletteSelection();
  }

  // Builds the submission for the current input, resolving the selected palette
  // suggestion. Invalid input is reported through onError.
  private createSubmit(paletteState: EditorPaletteState): PromptSubmit | undefined {
    try {
      const submit = createPaletteSubmit(
        paletteState,
        this.paletteViewport.selectedIndex,
        this.state.value,
        this.skills,
        this.promptTemplates,
      );
      return submit && this.withImages(submit);
    } catch (error) {
      this.onError?.(error);
      return undefined;
    }
  }

  private withImages(submit: PromptSubmit): PromptSubmit {
    return submit.type === "message" && this.images.length > 0
      ? { ...submit, images: [...this.images] }
      : submit;
  }

  private moveVertically(direction: -1 | 1): boolean {
    const moved = moveCursorVertically(
      this.state,
      {
        columns: this.inputColumns,
        visibleLines: this.inputVisibleLines,
        startLine: this.inputViewportStartLine,
      },
      direction,
    );
    if (!moved) {
      return false;
    }
    this.state = moved.state;
    this.inputViewportStartLine = moved.startLine;
    this.syncPaletteSelection();
    return true;
  }

  private moveToBoundary(direction: -1 | 1): boolean {
    const cursorOffset = direction === -1 ? 0 : this.state.value.length;

    if (this.state.cursorOffset === cursorOffset) {
      return false;
    }

    this.state = {
      ...this.state,
      cursorOffset,
    };
    const display = createEditorDisplayState(this.state);
    this.inputViewportStartLine =
      direction === -1
        ? 0
        : Math.max(
            0,
            findInputCursorLine({
              value: display.value,
              cursorOffset: display.cursorOffset,
              columns: this.inputColumns,
            }) -
              this.inputVisibleLines +
              1,
          );
    this.syncPaletteSelection();

    return true;
  }

  private navigateHistory(direction: 1 | -1): void {
    if (this.history.length === 0) {
      return;
    }

    const nextIndex = this.historyIndex + direction;

    if (nextIndex < -1 || nextIndex >= this.history.length) {
      return;
    }

    this.historyIndex = nextIndex;
    const entry = this.history[this.historyIndex];
    this.setText(entry?.value ?? "");
    if (entry) {
      this.state = {
        ...this.state,
        collapsedPastes: [...entry.collapsedPastes],
      };
    }
    this.historyIndex = nextIndex;
  }

  private createHistoryEntry(value: string): EditorHistoryEntry {
    if (this.state.value.trim() !== value) {
      return { value, collapsedPastes: [] };
    }

    const trimmedStartOffset = this.state.value.length - this.state.value.trimStart().length;
    const trimmedEndOffset = trimmedStartOffset + value.length;
    const collapsedPastes = (this.state.collapsedPastes ?? []).flatMap(
      (paste): CollapsedPaste[] => {
        const sourceStartOffset = Math.max(paste.startOffset, trimmedStartOffset);
        const sourceEndOffset = Math.min(paste.endOffset, trimmedEndOffset);
        if (sourceStartOffset >= sourceEndOffset) {
          return [];
        }

        const characterCount =
          sourceStartOffset === paste.startOffset && sourceEndOffset === paste.endOffset
            ? paste.characterCount
            : graphemeSegments(this.state.value.slice(sourceStartOffset, sourceEndOffset)).length;
        if (characterCount < LONG_PASTE_CHARACTER_THRESHOLD) {
          return [];
        }

        return [
          {
            startOffset: sourceStartOffset - trimmedStartOffset,
            endOffset: sourceEndOffset - trimmedStartOffset,
            characterCount,
          },
        ];
      },
    );

    return { value, collapsedPastes };
  }

  private getPaletteState(): EditorPaletteState {
    const commandState = getCommandState(this.state.value);
    if (commandState.isCommandMode) {
      return { kind: "command", ...commandState };
    }
    const templateState = getPromptTemplateState(this.state.value, this.promptTemplates);
    if (templateState.isTemplateMode) {
      return { kind: "template", ...templateState };
    }
    const skillState = getSkillReferenceState(this.state.value, this.skills);
    if (skillState.isSkillMode) {
      return { kind: "skill", ...skillState };
    }
    return {
      kind: "none",
      isCommandMode: false,
      showPalette: false,
      query: "",
      suggestions: [],
    };
  }

  private syncPaletteSelection(): void {
    const paletteState = this.getPaletteState();
    const paletteKey = `${paletteState.kind}:${paletteState.query}`;

    if (paletteKey !== this.lastPaletteKey) {
      this.paletteViewport.moveTo(0, paletteState.suggestions.length);
      this.lastPaletteKey = paletteKey;
      return;
    }

    this.paletteViewport.moveTo(
      this.paletteViewport.selectedIndex,
      paletteState.suggestions.length,
    );
  }
}

function formatImageSummary(images: UserImage[]): string {
  const dimensions = images
    .slice(0, 3)
    .map((image) => `${image.width}×${image.height}`)
    .join(", ");
  const remaining = images.length > 3 ? `, +${images.length - 3}` : "";
  const totalBytes = images.reduce((total, image) => total + base64ByteLength(image.data), 0);
  return renderStripHeader(
    "Images",
    `${images.length} · ${dimensions}${remaining} · ${formatByteSize(totalBytes)}`,
    tuiTheme.info,
  );
}

function specialInputTokenEnd(value: string): number | undefined {
  if (!value.startsWith("/") && !value.startsWith(":") && !value.startsWith("@")) {
    return undefined;
  }

  const match = /^[/:@]\S*/.exec(value);
  return match?.[0].length;
}

function completePaletteSuggestion(
  paletteState: EditorPaletteState,
  selectedIndex: number,
): string | undefined {
  switch (paletteState.kind) {
    case "skill": {
      const suggestion = paletteState.suggestions[selectedIndex];
      return suggestion ? completeSkillReference(suggestion) : undefined;
    }
    case "template": {
      const suggestion = paletteState.suggestions[selectedIndex];
      return suggestion ? completePromptTemplate(suggestion) : undefined;
    }
    case "command": {
      const suggestion = paletteState.suggestions[selectedIndex];
      return suggestion ? completeCommand(suggestion) : undefined;
    }
    case "none":
      return undefined;
  }
}

function formatPaletteHelpLine(
  paletteState: EditorPaletteState,
  index: number,
  skills: readonly KanaSkillActivation[],
  promptTemplates: readonly KanaPromptTemplate[],
): string {
  switch (paletteState.kind) {
    case "skill":
      return formatSkillReferenceHelpLine(paletteState.suggestions[index]!, skills);
    case "template":
      return formatPromptTemplateHelpLine(paletteState.suggestions[index]!, promptTemplates);
    case "command":
      return formatPromptCommandHelpLine(paletteState.suggestions[index]!);
    case "none":
      return "";
  }
}

function createPaletteSubmit(
  paletteState: EditorPaletteState,
  selectedIndex: number,
  value: string,
  skills: readonly KanaSkillActivation[],
  promptTemplates: readonly KanaPromptTemplate[],
): PromptSubmit | undefined {
  switch (paletteState.kind) {
    case "skill":
      return createSkillReferenceSubmit(value, paletteState.suggestions[selectedIndex], skills);
    case "template":
      return createPromptTemplateSubmit(
        value,
        paletteState.suggestions[selectedIndex],
        promptTemplates,
      );
    case "command":
      return createCommandSubmit(value, paletteState.suggestions[selectedIndex]);
    case "none":
      return createCommandSubmit(value, undefined);
  }
}

import { renderRule } from "../components/chrome";
import { type EditorNotice, renderEditorNotice } from "../components/editor/previews";
import type { Component } from "../runtime";

const BOTTOM_HEIGHT_TIERS = [
  { minimumTerminalHeight: 30, bottomHeight: 15 },
  { minimumTerminalHeight: 24, bottomHeight: 12 },
  { minimumTerminalHeight: 18, bottomHeight: 9 },
  { minimumTerminalHeight: 7, bottomHeight: 7 },
] as const;

export type AppLayoutOptions = {
  main: Component;
  bottom: Component;
  editor?: Component;
  activity?: Component;
};

export class AppLayout implements Component {
  private readonly defaultMain: Component;
  private main: Component;
  private bottom: Component;
  private readonly editor?: Component;
  private activity?: Component;
  private overlayNotice?: EditorNotice;

  constructor(options: AppLayoutOptions) {
    this.defaultMain = options.main;
    this.main = options.main;
    this.bottom = options.bottom;
    this.editor = options.editor;
    this.activity = options.activity;
  }

  setActivity(component: Component | undefined): void {
    this.activity = component;
  }

  setOverlayNotice(notice: EditorNotice | undefined): void {
    this.overlayNotice = notice;
  }

  showMain(component: Component): void {
    this.main = component;
  }

  isMain(component: Component): boolean {
    return this.main === component;
  }

  showBottom(component: Component): void {
    this.bottom = component;
  }

  isBottom(component: Component): boolean {
    return this.bottom === component;
  }

  render(width: number, availableHeight?: number): string[] {
    const bottomHeight = resolveBottomHeight(availableHeight);
    const bottomContentHeight = Math.max(0, bottomHeight - 1);
    const mainHeight =
      availableHeight === undefined || !Number.isFinite(availableHeight)
        ? undefined
        : Math.max(0, Math.floor(availableHeight) - bottomHeight);
    const mainLines = this.main.render(width, mainHeight);
    const activityLines =
      this.activity && this.isMain(this.defaultMain) ? this.activity.render(width) : [];
    const mainWithActivity =
      activityLines.length === 0
        ? mainLines
        : mainLines.length > 0
          ? [...mainLines, "", ...activityLines]
          : activityLines;
    const showOverlayNotice =
      this.overlayNotice !== undefined &&
      this.editor !== undefined &&
      !this.isBottom(this.editor) &&
      bottomContentHeight >= 2;
    const effectiveBottomHeight = showOverlayNotice ? bottomContentHeight - 1 : bottomContentHeight;
    const bottomLines = this.bottom.render(width, effectiveBottomHeight);
    const renderedBottom = showOverlayNotice
      ? [...bottomLines, renderEditorNotice(this.overlayNotice!, width)]
      : bottomLines;

    // Layout owns the divider and padding so swapping bottom components cannot move the boundary.
    return [
      ...mainWithActivity,
      renderRule(width),
      ...renderedBottom,
      ...Array.from({ length: Math.max(0, bottomContentHeight - renderedBottom.length) }, () => ""),
    ];
  }

  invalidate(): void {
    invalidateComponent(this.main);
    invalidateComponent(this.activity);
    invalidateComponent(this.bottom);
  }
}

function invalidateComponent(component: Component | undefined): void {
  component?.invalidate?.();
}

function resolveBottomHeight(availableHeight: number | undefined): number {
  if (availableHeight === undefined || !Number.isFinite(availableHeight)) {
    return BOTTOM_HEIGHT_TIERS[0].bottomHeight;
  }

  const terminalHeight = Math.max(1, Math.floor(availableHeight));
  const tier = BOTTOM_HEIGHT_TIERS.find(
    ({ minimumTerminalHeight }) => terminalHeight >= minimumTerminalHeight,
  );

  // Below the smallest tier, reserve the terminal for bottom and let the
  // active component choose its compact rendering strategy.
  return tier?.bottomHeight ?? terminalHeight;
}

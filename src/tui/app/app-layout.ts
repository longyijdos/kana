import { renderRule } from "../components/chrome";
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
  dock?: Component;
};

export class AppLayout implements Component {
  private main: Component;
  private bottom: Component;
  private dock?: Component;

  constructor(options: AppLayoutOptions) {
    this.main = options.main;
    this.bottom = options.bottom;
    this.dock = options.dock;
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
    const dockLines = this.dock?.render(width, resolveDockHeight(mainHeight)) ?? [];
    const bottomLines = this.bottom.render(width, bottomContentHeight);
    const upperLines = [...mainLines];

    if (dockLines.length > 0) {
      if (upperLines.length > 0) {
        upperLines.push("");
      }
      upperLines.push(...dockLines);
    }

    // Layout owns the divider and padding so swapping bottom components cannot move the boundary.
    return [
      ...upperLines,
      renderRule(width),
      ...bottomLines,
      ...Array.from({ length: Math.max(0, bottomContentHeight - bottomLines.length) }, () => ""),
    ];
  }

  invalidate(): void {
    invalidateComponent(this.main);
    invalidateComponent(this.dock);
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

// Keep the pinned dock bounded relative to remaining transcript height so
// short terminals never push active tool rows into scrollback.
function resolveDockHeight(mainHeight: number | undefined): number | undefined {
  if (mainHeight === undefined) {
    return undefined;
  }
  if (mainHeight <= 4) {
    return 0;
  }
  if (mainHeight <= 9) {
    return 1;
  }
  return Math.min(6, Math.max(3, Math.floor(mainHeight / 2)));
}

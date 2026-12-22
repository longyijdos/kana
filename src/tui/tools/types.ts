import type { ToolCallContent } from "@/core";

export type ToolState = "running" | "done" | "failed" | "cancelled";

export type ToolCategory = "read" | "search" | "edit" | "command" | "code" | "other";

export type ToolExplorationKind = "read" | "search" | "list" | "mcp";

export type ToolTranscriptTitle = {
  activity: string;
  hint?: string;
  target?: string;
};

export type ToolApprovalText = {
  title: string;
  detail: string;
};

export type ToolApprovalSource = {
  kind: "mcp";
  serverId: string;
  remoteToolName: string;
};

// Full-fidelity detail: content is never summarized or truncated here;
// wrapping/paging/truncation stay in the consuming component.
export type ToolDetailSection = {
  label: string;
  content: string;
};

export type ToolDetail = {
  title: string;
  sections: ToolDetailSection[];
};

export type ToolWording = {
  action: string;
  approvalTitle: string;
  doneTitle: string;
  runningActivity: string;
};

export type StaticWordingSpec = readonly [
  action: string,
  approvalPhrase: string,
  doneTitle: string,
  runningActivity: string,
];

type DetailSectionOptions = {
  readonly includeMaterial: boolean;
  readonly result?: unknown;
};

export type ToolPresentation = {
  readonly detailTitle?: string;
  readonly resultHeading?: "Output" | "Result";
  readonly category?: ToolCategory;
  readonly explorationKind?: ToolExplorationKind;
  readonly clusterSample?: (cleanTarget: string) => string;
  readonly collapsedCallNames?: (result: unknown) => readonly string[] | undefined;
  readonly wording: StaticWordingSpec | ((args: unknown, requesterName: string) => ToolWording);
  readonly target?: (toolCall: ToolCallContent, result?: unknown) => string | undefined;
  readonly formatTitle?: (
    toolCall: ToolCallContent,
    state: ToolState,
    result: unknown,
    elapsedSeconds: number | undefined,
  ) => ToolTranscriptTitle | undefined;
  readonly rowStat?: (
    toolCall: ToolCallContent,
    state: ToolState,
    result: unknown,
  ) => string | undefined;
  readonly detailSections?: (args: unknown, options: DetailSectionOptions) => ToolDetailSection[];
  readonly includeMaterialInInspector?: (
    toolCall: ToolCallContent,
    result: unknown,
    state: ToolState,
  ) => boolean;
  readonly inspectorSections?: (result: unknown) => ToolDetailSection[] | undefined;
  readonly formatFullOutput?: (
    toolCall: ToolCallContent,
    result: object,
    width: number,
  ) => string[];
  readonly formatFailure?: (
    result: object,
    width: number,
    maxLines: number,
  ) => string[] | undefined;
};

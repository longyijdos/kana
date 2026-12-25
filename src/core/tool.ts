import type { TSchema } from "typebox";

export type ToolConcurrency = "parallel" | "exclusive";

type ToolExecutionPolicy = {
  readonly concurrency?: ToolConcurrency;
  readonly deadlineMs?: number;
  readonly supportsNestedTools?: boolean;
};

export type ToolSpec<T extends TSchema = TSchema> = {
  readonly name: string;
  readonly description: string;
  // TypeBox schemas are JSON Schema objects, so provider adapters can pass them
  // through as function parameters without a schema conversion step.
  readonly parameters: T;
  readonly execution?: ToolExecutionPolicy;
};

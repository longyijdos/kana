import { Type } from "typebox";

import type { Tool } from "@/tools";
import { strictObject } from "@/utils";
import type { KanaGoalSnapshot, KanaGoalUpdate } from "../goal-controller";

export const updateGoalParameters = strictObject({
  status: Type.Union([Type.Literal("completed"), Type.Literal("blocked")], {
    description:
      "Use completed only when the objective is achieved; use blocked when progress requires user input or an external state change.",
  }),
  detail: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 2_000,
      description: "A concise blocker or completion detail.",
    }),
  ),
});

export type UpdateGoalToolOptions = {
  update: (change: KanaGoalUpdate) => KanaGoalSnapshot;
};

type UpdateGoalToolResult = Pick<KanaGoalUpdate, "status">;

export function createUpdateGoalTool(
  options: UpdateGoalToolOptions,
): Tool<typeof updateGoalParameters, UpdateGoalToolResult> {
  return {
    name: "update_goal",
    description:
      "End an active goal continuation when runtime context authorizes a goal. Mark it completed only when the objective is actually achieved, or blocked only when meaningful progress cannot continue without user input or an external state change. Do not call this when no goal is active or while you can still make meaningful progress.",
    parameters: updateGoalParameters,
    outputSchema: Type.Object({
      status: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]),
    }),
    execution: {
      concurrency: "exclusive",
    },
    execute: (args) => {
      options.update({
        status: args.status,
        ...(args.detail === undefined ? {} : { detail: args.detail }),
      });
      return {
        content: `Goal marked ${args.status}.`,
        result: { status: args.status },
      };
    },
  };
}

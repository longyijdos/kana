import { timingSafeEqual } from "node:crypto";
import { type Static, type TSchema, Type } from "typebox";
import { createUserMessage } from "@/core";
import {
  type ConversationRuntime,
  type KanaLaunchMode,
  KanaSessionInUseError,
  type KanaToolApprovalConfig,
  type KanaToolApprovals,
} from "@/kana";
import type { Logger } from "@/logging";
import { nonEmptyString, parseWithSchema } from "@/utils";
import { type ApprovalDecision, ServerApprovals } from "./approvals";
import { ServerProjection } from "./projection";
import { projectError, type ServerEvent, type ServerEventType, stringifyJson } from "./protocol";

const SessionScopedSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
});

const ForkSessionSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
  prompt: Type.Optional(Type.String({ errorMessage: "must be a string" })),
});

const PostMessageSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
  message: nonEmptyString(),
  delivery: Type.Optional(Type.Enum(["auto", "queue"], { errorMessage: "must be auto or queue" })),
});

const StartGoalSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
  objective: nonEmptyString(),
});

const CreateScheduleSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
  message: nonEmptyString(),
  after_minutes: Type.Integer({
    minimum: 1,
    maximum: 1_440,
    errorMessage: "must be an integer from 1 to 1440",
  }),
  repeat: Type.Optional(Type.Boolean({ errorMessage: "must be a boolean" })),
});

const ApprovalDecisionSchema = Type.Object({
  session_id: Type.Optional(Type.Unknown()),
  decision: Type.Enum(["allow", "reject", "always", "never"], {
    errorMessage: "must be allow, reject, always or never",
  }),
});

export type ServerApiOptions = {
  token: string;
  runtime: ConversationRuntime;
  launchMode?: KanaLaunchMode;
  getApprovalConfig: () => KanaToolApprovalConfig;
  getApprovals: () => KanaToolApprovals;
  addTrustedShellCommand: (command: string) => void;
  getLogger: () => Logger;
};

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function createServerApi(options: ServerApiOptions) {
  if (!options.token.trim()) throw new Error("KANA_SERVER_TOKEN is required.");
  const credential = Buffer.from(`Bearer ${options.token}`);
  const clients = new Set<{ send: (frame: Uint8Array) => void; close: () => void }>();
  const encoder = new TextEncoder();
  let closed = false;
  let transitioning = false;
  const { runtime } = options;
  const projection = new ServerProjection(runtime, emit);
  const approvals = new ServerApprovals({
    getSessionId: () => runtime.sessionId,
    getConfig: options.getApprovalConfig,
    getApprovals: options.getApprovals,
    addTrustedShellCommand: options.addTrustedShellCommand,
    emit,
  });
  runtime.setBeforeToolExecution(approvals.request);
  const unsubscribe = runtime.subscribe((event) => {
    if (event.type === "session_changed") approvals.resetSession();
    projection.handle(event);
  });
  const heartbeat = setInterval(() => broadcast(encoder.encode(": heartbeat\n\n")), 15_000);
  heartbeat.unref();

  function envelope(type: ServerEventType, data: unknown): ServerEvent {
    return {
      schema_version: 1,
      type,
      session_id: runtime.sessionId ?? null,
      run_id: projection.runId,
      data,
    };
  }

  function snapshot() {
    return { ...projection.snapshot(), approvals: approvals.snapshot };
  }

  function frame(event: ServerEvent): Uint8Array {
    return encoder.encode(`event: ${event.type}\ndata: ${stringifyJson(event)}\n\n`);
  }

  function broadcast(bytes: Uint8Array): void {
    for (const client of clients) client.send(bytes);
  }

  function emit(type: ServerEventType, data: unknown): void {
    broadcast(frame(envelope(type, data)));
  }

  function json(data: unknown, status = 200): Response {
    return jsonResponse({ schema_version: 1, data }, status);
  }

  function requireSavedSessions(): void {
    if (options.launchMode === "clean") {
      throw new ApiError(
        400,
        "unavailable",
        "Saved session operations are unavailable in clean mode.",
      );
    }
  }

  function requireSession(sessionId: unknown): void {
    if (closed) throw new ApiError(503, "stopping", "Server is stopping.");
    if (sessionId !== runtime.sessionId) {
      throw new ApiError(409, "session_mismatch", "session_id must match the active session.");
    }
    if (transitioning) throw new ApiError(409, "busy", "A session transition is active.");
  }

  async function transition<T>(operation: () => T | Promise<T>): Promise<T> {
    if (closed) throw new ApiError(503, "stopping", "Server is stopping.");
    if (transitioning || runtime.isRunning)
      throw new ApiError(409, "busy", "Stop the current run before changing sessions.");
    transitioning = true;
    try {
      return await operation();
    } catch (error) {
      if (error instanceof KanaSessionInUseError) {
        throw new ApiError(409, "session_in_use", error.message);
      }
      throw error;
    } finally {
      transitioning = false;
    }
  }

  function background(promise: Promise<unknown>): void {
    void promise.catch((error) => {
      options
        .getLogger()
        .error("server.submission_failed", { errorType: projectError(error).name });
    });
  }

  function events(request: Request): Response {
    let disconnect = (_closeController = true) => {};
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let disconnected = false;
          const onAbort = () => disconnect();
          const client = {
            send(bytes: Uint8Array) {
              if (disconnected) return;
              if ((controller.desiredSize ?? 0) <= 0) {
                disconnect();
                return;
              }
              controller.enqueue(bytes);
            },
            close: () => disconnect(),
          };
          disconnect = (closeController = true) => {
            if (disconnected) return;
            disconnected = true;
            clients.delete(client);
            request.signal.removeEventListener("abort", onAbort);
            if (closeController) controller.close();
          };
          if (request.signal.aborted) {
            disconnect();
            return;
          }
          clients.add(client);
          request.signal.addEventListener("abort", onAbort, { once: true });
          client.send(frame(envelope("snapshot", snapshot())));
        },
        cancel() {
          disconnect(false);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 1_048_576 }),
    );
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }

  async function handleForkSession(request: Request): Promise<Response> {
    requireSavedSessions();
    const body = await parseJsonBody(request, ForkSessionSchema);
    requireSession(body.session_id);
    const session = await transition(() => runtime.forkSession(body.prompt ?? ""));
    return json({ session_id: session.id }, 201);
  }

  async function handleResumeSession(rawId: string): Promise<Response> {
    requireSavedSessions();
    const id = decodePathParam(rawId);
    const session = await transition(() => {
      if (!runtime.listSessions().some((candidate) => candidate.id === id)) {
        throw new ApiError(404, "not_found", "Saved session not found.");
      }
      return runtime.resumeSession(id);
    });
    return json({ session_id: session.id });
  }

  async function handleDeleteSession(rawId: string): Promise<Response> {
    requireSavedSessions();
    const id = decodePathParam(rawId);
    const deleted = await transition(() => runtime.deleteSession(id));
    if (!deleted) throw new ApiError(404, "not_found", "Saved session not found or is active.");
    return json({ deleted: true });
  }

  async function handlePostMessage(request: Request): Promise<Response> {
    const body = await parseJsonBody(request, PostMessageSchema);
    requireSession(body.session_id);
    const delivery = body.delivery ?? "auto";
    const input = createUserMessage({ content: body.message, provenance: { kind: "user_input" } });
    let disposition: "submitted" | "steering" | "queued";
    if (delivery === "queue") {
      runtime.queueInput(input);
      disposition = "queued";
    } else if (runtime.canSteer) {
      background(runtime.steer(input));
      disposition = "steering";
    } else if (runtime.isRunning) {
      runtime.queueInput(input);
      disposition = "queued";
    } else {
      background(runtime.submit(input));
      disposition = "submitted";
    }
    return json({ message_id: input.id, delivery: disposition }, 202);
  }

  async function handleStartGoal(request: Request): Promise<Response> {
    const body = await parseJsonBody(request, StartGoalSchema);
    requireSession(body.session_id);
    if (runtime.isRunning) {
      throw new ApiError(409, "busy", "Wait for the current run to finish before starting a goal.");
    }
    // The goal is admitted synchronously; its rounds then run in the background.
    background(runtime.startGoal(body.objective.trim()));
    return json({ goal: runtime.goal ?? null }, 202);
  }

  async function handleCreateSchedule(request: Request): Promise<Response> {
    const body = await parseJsonBody(request, CreateScheduleSchema);
    const message = body.message.trim();
    if (message.length > 4_000) {
      throw new ApiError(400, "invalid_request", "message must be at most 4000 characters.");
    }
    requireSession(body.session_id);
    const scheduled = runtime.scheduleInput(body.after_minutes, message, {
      repeat: body.repeat === true,
    });
    return json({ scheduled }, 201);
  }

  async function handleCancelSchedule(request: Request, rawId: string): Promise<Response> {
    const body = await parseJsonBody(request, SessionScopedSchema);
    requireSession(body.session_id);
    const cancelled = runtime.cancelScheduledInput(decodePathParam(rawId));
    if (cancelled === "not_found") {
      throw new ApiError(404, "not_found", "Scheduled message not found.");
    }
    return json({ cancelled });
  }

  async function handleApprovalDecision(request: Request, rawId: string): Promise<Response> {
    const body = await parseJsonBody(request, ApprovalDecisionSchema);
    requireSession(body.session_id);
    const result = approvals.decide(decodePathParam(rawId), body.decision as ApprovalDecision);
    if (result === "not_found") {
      throw new ApiError(404, "not_found", "Pending approval not found.");
    }
    if (result === "invalid") {
      throw new ApiError(400, "invalid_request", "Only shell commands can be trusted permanently.");
    }
    return json({ resolved: true });
  }

  async function dispatch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const method = request.method;
    if (method === "GET" && pathname === "/v1/state") return json(snapshot());
    if (method === "GET" && pathname === "/v1/events") return events(request);
    if (method === "GET" && pathname === "/v1/sessions") {
      return json({ current_session_id: runtime.sessionId, sessions: runtime.listSessions() });
    }
    if (method === "POST" && pathname === "/v1/sessions") {
      const session = await transition(() => runtime.startNewSession());
      return json({ session_id: session.id }, 201);
    }
    if (method === "POST" && pathname === "/v1/sessions/fork") return handleForkSession(request);
    const resume = pathname.match(/^\/v1\/sessions\/([^/]+)\/resume$/);
    if (method === "POST" && resume) return handleResumeSession(resume[1]!);
    const saved = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
    if (method === "DELETE" && saved) return handleDeleteSession(saved[1]!);
    if (method === "GET" && pathname === "/v1/approvals") return json(approvals.snapshot);
    if (method === "POST" && pathname === "/v1/messages") return handlePostMessage(request);
    if (method === "POST" && pathname === "/v1/goal") return handleStartGoal(request);
    if (method === "POST" && pathname === "/v1/goal/cancel") {
      requireSession((await parseJsonBody(request, SessionScopedSchema)).session_id);
      if (!runtime.cancelGoal()) throw new ApiError(404, "not_found", "No active goal.");
      return json({ cancelled: true });
    }
    if (method === "POST" && pathname === "/v1/schedules") return handleCreateSchedule(request);
    const schedule = pathname.match(/^\/v1\/schedules\/([^/]+)\/cancel$/);
    if (method === "POST" && schedule) return handleCancelSchedule(request, schedule[1]!);
    if (method === "POST" && pathname === "/v1/abort") {
      requireSession((await parseJsonBody(request, SessionScopedSchema)).session_id);
      runtime.abort();
      return json({ stopping: true }, 202);
    }
    const approval = pathname.match(/^\/v1\/approvals\/([^/]+)$/);
    if (method === "POST" && approval) return handleApprovalDecision(request, approval[1]!);
    throw new ApiError(404, "not_found", "API route not found.");
  }

  async function fetch(request: Request): Promise<Response> {
    try {
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) {
        return jsonResponse(
          {
            schema_version: 1,
            error: { code: "unauthorized", message: "A valid Bearer token is required." },
          },
          401,
          { "WWW-Authenticate": "Bearer" },
        );
      }
      if (closed) throw new ApiError(503, "stopping", "Server is stopping.");
      return await dispatch(request);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        options.getLogger().error("server.request_failed", { errorType: projectError(error).name });
      }
      return jsonResponse(
        {
          schema_version: 1,
          error: {
            code: error instanceof ApiError ? error.code : "internal_error",
            message: error instanceof ApiError ? error.message : "Request failed.",
          },
        },
        error instanceof ApiError ? error.status : 500,
      );
    }
  }

  return {
    fetch,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      approvals.close();
      unsubscribe();
      for (const client of clients) client.close();
    },
  };
}

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(stringifyJson(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

async function parseJsonBody<T extends TSchema>(request: Request, schema: T): Promise<Static<T>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw new ApiError(400, "invalid_request", "Expected a JSON object.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "invalid_request", "Expected a JSON object.");
  }
  try {
    return parseWithSchema(schema, value, "request");
  } catch (error) {
    throw new ApiError(
      400,
      "invalid_request",
      error instanceof Error ? error.message : "Invalid request body.",
    );
  }
}

function decodePathParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "invalid_request", "Invalid URL path encoding.");
  }
}

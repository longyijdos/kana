import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import {
  McpClient,
  type McpProgress,
  StdioClientTransport,
  StreamableHTTPClientTransport,
} from "@/mcp";
import { deferred } from "../helpers/async-control";

const clients = new Set<McpClient>();

afterEach(async () => {
  await Promise.all([...clients].map((client) => client.close()));
  clients.clear();
});

describe("MCP SDK integration", () => {
  test.each(["normal", "legacy-2024", "modern"])(
    "discovers paginated tools and forwards progress with %s negotiation",
    async (scenario) => {
      const client = createClient(scenario);
      await client.connect();

      expect(client.serverInfo).toMatchObject({ name: "fake-server", version: "1.0.0" });
      expect(client.serverCapabilities).toMatchObject({ tools: {} });
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo", "slow"]);
      const progress: McpProgress[] = [];
      const result = await client.callTool(
        "slow",
        {},
        { onProgress: (value) => progress.push(value) },
      );
      expect(result.content).toEqual([{ type: "text", text: "{}" }]);
      expect(progress).toEqual([
        { progress: 1, total: 2, message: "started" },
        { progress: 2, total: 2, message: "finished" },
      ]);
    },
  );

  test("aborts an in-flight SDK call without closing the client", async () => {
    const client = createClient("hang");
    await client.connect();
    const controller = new AbortController();
    const pending = client.callTool("slow", {}, { signal: controller.signal });
    controller.abort(new Error("Cancelled by test"));

    await expect(pending).rejects.toThrow("Cancelled by test");
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo", "slow"]);
  });

  test("aborts a hanging stdio version-negotiation probe without waiting for timeout", async () => {
    const client = createClient("hang-discover", 10_000);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = client.connect({ signal: controller.signal });

    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(new Error("Cancelled during stdio probe"));

    await expect(pending).rejects.toThrow("Cancelled during stdio probe");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("aborts a hanging HTTP version-negotiation probe immediately", async () => {
    const fetchStarted = deferred<void>();
    const methods: string[] = [];
    let fetchAborted = false;
    const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.test/mcp"), {
      fetch: (_input, init) => {
        methods.push(init?.method ?? "GET");
        fetchStarted.resolve();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              fetchAborted = true;
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    });
    const client = new McpClient({
      transport,
      clientInfo: { name: "kana-test", version: "1.0.0" },
      initializeTimeoutMs: 10_000,
      requestTimeoutMs: 10_000,
    });
    clients.add(client);

    const controller = new AbortController();
    const pending = client.connect({ signal: controller.signal });
    await fetchStarted.promise;

    const abortedAt = Date.now();
    controller.abort(new Error("Cancelled during HTTP probe"));

    await expect(pending).rejects.toThrow("Cancelled during HTTP probe");
    expect(fetchAborted).toBe(true);
    expect(methods).toEqual(["POST"]);
    expect(Date.now() - abortedAt).toBeLessThan(1_000);
  });
});

function createClient(scenario: string, initializeTimeoutMs = 1_000): McpClient {
  const client = new McpClient({
    transport: new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mcp-stdio-server.ts")],
      env: { KANA_TEST_MCP_SCENARIO: scenario },
      stderr: "ignore",
    }),
    clientInfo: { name: "kana-test", version: "1.0.0" },
    initializeTimeoutMs,
    requestTimeoutMs: 1_000,
  });
  clients.add(client);
  return client;
}

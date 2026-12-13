import { describe, expect, test } from "bun:test";
import { SerialTaskQueue } from "@/utils";
import { deferred } from "../helpers/async-control";

describe("SerialTaskQueue", () => {
  test("aborts a queued task immediately without blocking later tasks", async () => {
    const queue = new SerialTaskQueue();
    const firstGate = deferred();
    const order: string[] = [];

    const first = queue.run(async () => {
      order.push("first:start");
      await firstGate.promise;
      order.push("first:end");
      return "first";
    });

    const controller = new AbortController();
    const cancelled = queue.run(() => {
      order.push("cancelled");
      return "cancelled";
    }, controller.signal);

    const third = queue.run(() => {
      order.push("third");
      return "third";
    });

    controller.abort(new Error("User cancelled"));
    await expect(cancelled).rejects.toThrow("User cancelled");
    expect(order).toEqual(["first:start"]);

    firstGate.resolve();
    expect(await first).toBe("first");
    expect(await third).toBe("third");
    expect(order).toEqual(["first:start", "first:end", "third"]);
  });

  test("rejects immediately when given an already aborted signal", async () => {
    const queue = new SerialTaskQueue();
    const controller = new AbortController();
    controller.abort();
    let executed = false;

    await expect(
      queue.run(() => {
        executed = true;
      }, controller.signal),
    ).rejects.toThrow(/aborted/i);
    expect(executed).toBe(false);
  });
});

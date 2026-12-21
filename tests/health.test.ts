import { beforeEach, describe, expect, test } from "bun:test";
import {
  createHandoffRecorder,
  memoryHandoffStore,
  type HandoffEvidence,
  type HandoffStore,
} from "../src";
import {
  clearHandoffHealthLog,
  createHandoffHealthChecks,
  type HandoffHealthCheckName,
  type HandoffHealthOptions,
} from "../src/health";

beforeEach(() => clearHandoffHealthLog());

const run = async (
  name: HandoffHealthCheckName,
  options: HandoffHealthOptions = {},
) => {
  const check = createHandoffHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const evidence = (
  overrides: Partial<HandoffEvidence> = {},
): HandoffEvidence => ({
  at: Date.now(),
  correlationId: "invoice-123",
  operation: "invoice_payment",
  outcome: "started",
  service: "gateway",
  source: "host",
  ...overrides,
});

describe("handoff health", () => {
  test("quiet is never broken; the unsettled check comes with a store that can say", async () => {
    expect(createHandoffHealthChecks().map((check) => check.name)).toEqual([
      "handoff_store",
      "handoff_observer",
      "handoff_contradictions",
    ]);
    const checks = createHandoffHealthChecks({
      graceMs: 0,
      store: memoryHandoffStore(),
    });
    expect(checks.map((check) => check.name)).toContain("handoff_unsettled");
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/handoff");
    }
  });

  test("a store that keeps failing fails, though recording never throws", async () => {
    const store: HandoffStore = {
      append: () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        });
      },
      list: () => [],
    };
    const recorder = createHandoffRecorder({ store });
    for (let index = 0; index < 3; index += 1) {
      const result = await recorder.record(evidence());
      expect(result.delivered.store).toBe("failed");
    }
    const failed = await run("handoff_store");
    expect(failed.status).toBe("fail");
    expect(failed.message).toBe(
      "Saving handoff evidence failed 3 times in a row: it can't be reached",
    );
    expect(failed.observed?.failing).toEqual(["gateway:invoice_payment"]);
  });

  test("missing tables fail the store at once", async () => {
    const recorder = createHandoffRecorder({
      store: {
        append: () => {
          throw Object.assign(new Error('relation "handoffs" does not exist'), {
            code: "42P01",
          });
        },
        list: () => [],
      },
    });
    await recorder.record(evidence());
    const result = await run("handoff_store");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("have the migrations run?");
  });

  test("a database that refuses the login fails the store at once", async () => {
    for (const refused of [
      Object.assign(new Error("password authentication failed"), {
        code: "28P01",
      }),
      new Error('password authentication failed for user "app"'),
    ]) {
      clearHandoffHealthLog();
      const recorder = createHandoffRecorder({
        store: {
          append: () => {
            throw refused;
          },
          list: () => [],
        },
      });
      await recorder.record(evidence());
      const result = await run("handoff_store");
      expect(result.status).toBe("fail");
      expect(result.message).toContain("refuses the app's credentials");
    }
  });

  test("a role without permission reads as the role, not the login", async () => {
    const recorder = createHandoffRecorder({
      store: {
        append: () => {
          throw Object.assign(new Error("permission denied for table"), {
            code: "42501",
          });
        },
        list: () => [],
      },
    });
    await recorder.record(evidence());
    expect((await run("handoff_store")).message).toContain(
      "refuses the app's role",
    );
  });

  test("a failing observer fails its own check, not the store's", async () => {
    const recorder = createHandoffRecorder({
      observer: () => {
        throw new Error("timed out");
      },
      store: memoryHandoffStore(),
    });
    for (let index = 0; index < 3; index += 1)
      await recorder.record(evidence());
    expect((await run("handoff_observer")).status).toBe("fail");
    expect((await run("handoff_store")).status).toBe("pass");
  });

  test("contradictions warn and never fail", async () => {
    const store = memoryHandoffStore();
    const recorder = createHandoffRecorder({ store });
    for (const id of ["a", "b", "c", "d", "e"]) {
      await recorder.record(
        evidence({
          correlationId: id,
          outcome: "succeeded",
          source: "callback",
        }),
      );
      await recorder.record(
        evidence({
          correlationId: id,
          message: "The hosted page displayed an error",
          outcome: "failed",
          source: "external_surface_report",
        }),
      );
      expect(
        (await recorder.summary({ correlationId: id })).contradiction,
      ).toBe(true);
    }
    const result = await run("handoff_contradictions");
    expect(result.status).toBe("warn");
    expect(result.message).toContain(
      "customers saw a different outcome than the service reported",
    );
    expect(JSON.stringify(result)).not.toContain("hosted page");
  });

  test("handoffs never heard back from warn, each service on its own window", async () => {
    const hour = 60 * 60 * 1000;
    const store = memoryHandoffStore([
      evidence({ at: Date.now() - 2 * hour, correlationId: "lost" }),
      evidence({ at: Date.now() - 2 * hour, correlationId: "paid" }),
      evidence({
        correlationId: "paid",
        outcome: "succeeded",
        source: "callback",
      }),
      // Reported by a customer only: still unsettled.
      evidence({
        at: Date.now() - 2 * hour,
        correlationId: "seen",
        outcome: "succeeded",
        source: "external_surface_report",
      }),
      evidence({
        at: Date.now() - 20 * 60 * 1000,
        correlationId: "mail",
        operation: "send",
        service: "mailer",
      }),
      evidence({ correlationId: "fresh" }),
    ]);
    const result = await run("handoff_unsettled", {
      settleWithinMs: { mailer: 10 * 60 * 1000 },
      store,
    });
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "3 handoffs have no outcome from the service in time: 2 gateway:invoice_payment past 1 h, 1 mailer:send past 10 min (are callbacks or reconciliation arriving?)",
    );
    expect(result.observed?.unsettledBy).toEqual({
      "gateway:invoice_payment": 2,
      "mailer:send": 1,
    });
  });

  test("an unreadable store warns instead of passing", async () => {
    const result = await run("handoff_unsettled", {
      store: {
        unsettled: () => {
          throw new Error("connection terminated");
        },
      },
    });
    expect(result.message).toBe("The evidence store couldn't be read");
  });
});

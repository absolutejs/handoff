/**
 * `@absolutejs/handoff/health` — the health checks of handoff recording, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createHandoffHealthChecks({ store }),
 *   });
 *
 * Nothing to wire: `createHandoffRecorder` records each delivery to the
 * evidence store and the observer, which it returns rather than throws, and
 * each summary that finds a contradiction. Given a store with `unsettled`, a
 * fourth check reads it for handoffs never heard back from. Only service and
 * operation names appear in messages: never a correlation id, reference or
 * message.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import type { HandoffStore } from "./index";
import {
  handoffCounts,
  handoffHealthEvents,
  type HandoffFailureKind,
  type HandoffHealthEvent,
  type HandoffHealthSeries,
} from "./healthLog";

export { clearHandoffHealthLog, type HandoffHealthEvent } from "./healthLog";

export type HandoffHealthCheckName =
  | "handoff_store"
  | "handoff_observer"
  | "handoff_contradictions"
  | "handoff_unsettled";

export type HandoffHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** The evidence store, read for `handoff_unsettled` when it has
   *  `unsettled`. */
  store?: Pick<HandoffStore, "unsettled">;
  /** How long a handoff may go without an authoritative outcome. Default
   *  1 h; per service, e.g. `{ gateway: 10 * 60_000 }`. */
  settleWithinMs?: number | Record<string, number>;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly HandoffHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<HandoffHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/handoff";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_SETTLE_MS = HOUR;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* A refused login or missing tables stop every write until fixed. */
const LASTING: readonly HandoffHealthEvent["kind"][] = [
  "credentials",
  "schema",
];
const REASONS: Partial<Record<HandoffFailureKind, string>> = {
  busy: ": it has no capacity to spare",
  conflict: ": writes keep colliding",
  contradiction:
    ": customers saw a different outcome than the service reported",
  down: ": it can't be reached",
  full: ": it is out of space",
  credentials: ": it refuses the app's credentials",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date (have the migrations run?)",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly HandoffHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly HandoffHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

const duration = (ms: number) =>
  ms % HOUR === 0 ? `${ms / HOUR} h` : `${Math.round(ms / MINUTE)} min`;

export const createHandoffHealthChecks = (
  options: HandoffHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: HandoffHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: HandoffHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: HandoffFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = handoffHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = handoffCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  const settleFor = (service: string) => {
    const setting = options.settleWithinMs;
    if (typeof setting === "number") return setting;
    return setting?.[service] ?? DEFAULT_SETTLE_MS;
  };

  /* Handoffs the store holds with no authoritative outcome in time. */
  const unsettled = async (
    read: NonNullable<HandoffStore["unsettled"]>,
  ): Promise<CheckResult> => {
    const at = now();
    const windows = [
      ...new Set([
        DEFAULT_SETTLE_MS,
        ...(typeof options.settleWithinMs === "number"
          ? [options.settleWithinMs]
          : Object.values(options.settleWithinMs ?? {})),
      ]),
    ];
    let late: { count: number; key: string; settleMs: number }[];
    try {
      // The shortest window catches every candidate; each group is then
      // held to its own service's window.
      const groups = await read({ before: at - Math.min(...windows) });
      late = groups
        .filter((group) => group.oldestAt < at - settleFor(group.service))
        .map((group) => ({
          count: group.count,
          key: `${group.service}:${group.operation}`,
          settleMs: settleFor(group.service),
        }))
        .toSorted((left, right) => left.key.localeCompare(right.key));
    } catch {
      return verdict("warn", "The evidence store couldn't be read", {
        readable: false,
      });
    }
    if (late.length === 0)
      return verdict("pass", "Every handoff hears back in time", {
        unsettled: 0,
      });
    const total = late.reduce((sum, group) => sum + group.count, 0);
    return verdict(
      "warn",
      `${plural(total, "handoff has", "handoffs have")} no outcome from the service in time: ${late
        .map(
          (group) =>
            `${group.count} ${group.key} past ${duration(group.settleMs)}`,
        )
        .join(", ")} (are callbacks or reconciliation arriving?)`,
      {
        unsettled: total,
        unsettledBy: Object.fromEntries(
          late.map((group) => [group.key, group.count]),
        ),
      },
    );
  };

  add(
    "handoff_store",
    {
      summary:
        "Evidence can't be saved to or read from the handoff store, so outcomes can't be reconciled later. The operations themselves go on.",
      title: "Handoff evidence store",
    },
    () =>
      judge("store", {
        failed: "Saving handoff evidence failed",
        working: "Handoff evidence is saved",
      }),
  );

  add(
    "handoff_observer",
    {
      summary:
        "The handoff observer (logs, metrics, alerts) fails, so handoffs stop showing up there. The operations themselves go on.",
      title: "Handoff observer",
    },
    () =>
      judge("observer", {
        failed: "Delivering handoff evidence to the observer failed",
        working: "The observer receives handoff evidence",
      }),
  );

  add(
    "handoff_contradictions",
    {
      summary:
        "Customers or operators report a different outcome than the service did (paid, but the page showed an error). The service's answer stands; this warns so someone looks. Never fails.",
      title: "Handoff contradictions",
    },
    () => {
      const result = judge("summary", {
        failed: "Handoff summaries found contradictions",
        working: "Customers see what the services report",
      });
      return result.status === "fail" ? { ...result, status: "warn" } : result;
    },
  );

  const read = options.store?.unsettled?.bind(options.store);
  if (read)
    add(
      "handoff_unsettled",
      {
        summary:
          "Handoffs go without an outcome from the service (no callback, API answer or reconciliation) for longer than they should, so work may have been lost on the other side.",
        title: "Unsettled handoffs",
      },
      () => unsettled(read),
    );

  return checks;
};

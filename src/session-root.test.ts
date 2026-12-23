import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createIntentTracker,
  createRootSessionResolver,
  MAX_SESSION_DEPTH,
  parentIdentifier,
} from "./session-root.js";

function lookup(parents: Record<string, string | undefined>) {
  return vi.fn(async (sessionID: string) => {
    if (!(sessionID in parents)) throw new Error(`unknown session ${sessionID}`);
    return parents[sessionID];
  });
}

describe("createRootSessionResolver", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers a root session with itself", async () => {
    const resolve = createRootSessionResolver(lookup({ root: undefined }));
    await expect(resolve("root")).resolves.toBe("root");
  });

  it("walks a nested subagent chain up to the root and caches it", async () => {
    const parentOf = lookup({ root: undefined, child: "root", grandchild: "child" });
    const resolve = createRootSessionResolver(parentOf);
    await expect(resolve("grandchild")).resolves.toBe("root");
    expect(parentOf).toHaveBeenCalledTimes(3);
    await expect(resolve("child")).resolves.toBe("root");
    await expect(resolve("grandchild")).resolves.toBe("root");
    expect(parentOf).toHaveBeenCalledTimes(3);
  });

  it("shares one walk between parallel lookups and caches a walk that meets a known root", async () => {
    const parentOf = lookup({ root: undefined, child: "root", grandchild: "child" });
    const resolve = createRootSessionResolver(parentOf);
    await Promise.all([resolve("child"), resolve("child")]);
    expect(parentOf).toHaveBeenCalledTimes(2);
    await expect(resolve("grandchild")).resolves.toBe("root");
    await expect(resolve("grandchild")).resolves.toBe("root");
    expect(parentOf).toHaveBeenCalledTimes(3);
  });

  it("treats an empty parentID as a root", async () => {
    const resolve = createRootSessionResolver(lookup({ root: "" }));
    await expect(resolve("root")).resolves.toBe("root");
  });

  it("fails closed when a lookup fails", async () => {
    const resolve = createRootSessionResolver(lookup({ child: "missing" }));
    await expect(resolve("child")).resolves.toBeUndefined();
  });

  it("fails closed on a cycle", async () => {
    const resolve = createRootSessionResolver(lookup({ a: "b", b: "a" }));
    await expect(resolve("a")).resolves.toBeUndefined();
  });

  it("fails closed on a chain deeper than the limit", async () => {
    const parents: Record<string, string | undefined> = {};
    for (let depth = 0; depth <= MAX_SESSION_DEPTH + 1; depth++) {
      parents[`s${depth}`] = `s${depth + 1}`;
    }
    parents[`s${MAX_SESSION_DEPTH + 2}`] = undefined;
    const resolve = createRootSessionResolver(lookup(parents));
    await expect(resolve("s0")).resolves.toBeUndefined();
    await expect(resolve(`s${MAX_SESSION_DEPTH}`)).resolves.toBe(`s${MAX_SESSION_DEPTH + 2}`);
  });

  it("fails closed when the lookup does not answer in time", async () => {
    vi.useFakeTimers();
    const resolve = createRootSessionResolver(() => new Promise<string | undefined>(() => {}));
    const pending = resolve("child");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBeUndefined();
  });

  it("retries a lookup that timed out on the next call", async () => {
    vi.useFakeTimers();
    const parentOf = vi
      .fn<(sessionID: string) => Promise<string | undefined>>()
      .mockImplementationOnce(() => new Promise<string | undefined>(() => {}))
      .mockResolvedValueOnce(undefined);
    const resolve = createRootSessionResolver(parentOf);
    const first = resolve("root");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toBeUndefined();
    await expect(resolve("root")).resolves.toBe("root");
    expect(parentOf).toHaveBeenCalledTimes(2);
  });
});

describe("parentIdentifier", () => {
  it("reads parentID from a bare or {data}-wrapped session", () => {
    expect(parentIdentifier({ id: "child", parentID: "root" })).toBe("root");
    expect(parentIdentifier({ data: { id: "child", parentID: "root" } })).toBe("root");
    expect(parentIdentifier({ id: "root" })).toBeUndefined();
    expect(parentIdentifier({ id: "root", parentID: null })).toBeUndefined();
  });

  it("refuses anything that is not a session, so the lookup fails closed", () => {
    expect(() => parentIdentifier({})).toThrow();
    expect(() => parentIdentifier({ error: { message: "not found" } })).toThrow();
    expect(() => parentIdentifier({ id: "child", parentID: 1 })).toThrow();
  });
});

function tracker(
  parents: Record<string, string | undefined>,
  roots: Record<string, string | undefined> = parents,
) {
  const latest = new Map<string, string>();
  const intents = createIntentTracker<{ userIntent?: string; anchored?: boolean }>({
    rootSession: async (sessionID) => roots[sessionID],
    parentSession: async (sessionID) => parents[sessionID],
    conversation: async (sessionID, request) => ({
      userIntent: request?.latest ?? latest.get(sessionID) ?? `intent of ${sessionID}`,
      ...(request?.truncateAtLatest === true ? { anchored: true } : {}),
    }),
    conversationEnabled: true,
  });
  return {
    begin: intents.begin,
    prompted: (sessionID: string, text = "") => {
      latest.set(sessionID, text);
      intents.prompted(sessionID, text);
    },
  };
}

describe("createIntentTracker", () => {
  it("hands a child session's review the root session's context", async () => {
    const intent = await tracker({ child: "root" }).begin("child");
    await expect(intent.context()).resolves.toEqual({ userIntent: "intent of root" });
  });

  it("marks a review stale when the root session is prompted, but not for the child's own prompts", async () => {
    const intents = tracker({ child: "root" });
    const intent = await intents.begin("child");
    intents.prompted("child");
    expect(intent.changed()).toBe(false);
    intents.prompted("root");
    expect(intent.changed()).toBe(true);
  });

  it("ignores prompts before the review began and prompts of unrelated sessions", async () => {
    const intents = tracker({ child: "root" });
    intents.prompted("root");
    const intent = await intents.begin("child");
    expect(intent.changed()).toBe(false);
    intents.prompted("other");
    expect(intent.changed()).toBe(false);
  });

  it("counts a root prompt that arrives while the root is still being looked up", async () => {
    const root = Promise.withResolvers<string | undefined>();
    const intents = createIntentTracker({
      rootSession: () => root.promise,
      parentSession: async () => undefined,
      conversation: async () => ({}),
      conversationEnabled: false,
    });
    const pending = intents.begin("child");
    intents.prompted("root", "unrelated");
    root.resolve("root");
    expect((await pending).changed()).toBe(true);
  });

  it("carries no intent when the root is unknown", async () => {
    const intents = tracker({});
    const intent = await intents.begin("child");
    await expect(intent.context()).resolves.toEqual({
      conversation: { turns: [], incomplete: true },
    });
    intents.prompted("child");
    expect(intent.changed()).toBe(true);
    const disabled = createIntentTracker({
      rootSession: async () => undefined,
      parentSession: async () => undefined,
      conversation: async () => ({}),
      conversationEnabled: false,
    });
    await expect((await disabled.begin("child")).context()).resolves.toEqual({});
  });
});

describe("delegation intent", () => {
  const oneLevel = { root: undefined, child: "root" };

  it("binds a subagent to the root prompt that started its branch", async () => {
    const intents = tracker(oneLevel);
    intents.prompted("root", "build four mockups");
    intents.prompted("child", "job brief");
    intents.prompted("root", "add the skills from skill.sh");

    const review = await intents.begin("child");

    await expect(review.context()).resolves.toEqual({
      userIntent: "build four mockups",
      anchored: true,
      laterUserPrompts: ["add the skills from skill.sh"],
    });
  });

  it("inherits the branch's binding in a nested subagent", async () => {
    const parents = { root: undefined, child: "root", grandchild: "child" };
    const roots = { root: undefined, child: "root", grandchild: "root" };
    const intents = tracker(parents, roots);
    intents.prompted("root", "build four mockups");
    intents.prompted("child", "job brief");
    intents.prompted("root", "add the skills from skill.sh");
    intents.prompted("grandchild", "nested brief");

    const review = await intents.begin("grandchild");

    await expect(review.context()).resolves.toEqual({
      userIntent: "build four mockups",
      anchored: true,
      laterUserPrompts: ["add the skills from skill.sh"],
    });
  });

  it("keeps the latest prompt for the root session itself", async () => {
    const intents = tracker(oneLevel, { root: "root", child: "root" });
    intents.prompted("root", "first");
    intents.prompted("root", "second");

    await expect((await intents.begin("root")).context()).resolves.toEqual({
      userIntent: "second",
    });
  });

  it("falls back to the root's latest prompt when the spawn prompt was not observed", async () => {
    const intents = tracker(oneLevel);
    intents.prompted("child", "job brief");
    intents.prompted("root", "add the skills from skill.sh");

    await expect((await intents.begin("child")).context()).resolves.toEqual({
      userIntent: "add the skills from skill.sh",
    });
  });

  it("still marks a bound review stale when either session is prompted during it", async () => {
    const intents = tracker(oneLevel);
    intents.prompted("root", "build four mockups");
    intents.prompted("child", "job brief");
    const review = await intents.begin("child");
    intents.prompted("child", "follow-up brief");
    expect(review.changed()).toBe(true);

    const other = await intents.begin("child");
    intents.prompted("root", "stop everything");
    expect(other.changed()).toBe(true);
  });

  it("passes a root revocation written before the review began as a later prompt", async () => {
    const intents = tracker(oneLevel);
    intents.prompted("root", "clean up the release branches and force-push");
    intents.prompted("child", "job brief");
    intents.prompted("root", "stop, don't push or delete anything else");

    const review = await intents.begin("child");

    expect(review.changed()).toBe(false);
    await expect(review.context()).resolves.toEqual({
      userIntent: "clean up the release branches and force-push",
      anchored: true,
      laterUserPrompts: ["stop, don't push or delete anything else"],
    });
  });

  it("rebinds a resumed child to the root prompt current at its new prompt", async () => {
    const intents = tracker(oneLevel);
    intents.prompted("root", "build four mockups");
    intents.prompted("child", "job brief");
    intents.prompted("root", "from here on, read only");
    intents.prompted("child", "follow-up brief");

    await expect((await intents.begin("child")).context()).resolves.toEqual({
      userIntent: "from here on, read only",
      anchored: true,
    });

    intents.prompted("root", "stop everything");
    await expect((await intents.begin("child")).context()).resolves.toEqual({
      userIntent: "from here on, read only",
      anchored: true,
      laterUserPrompts: ["stop everything"],
    });
  });

  it("rebinds a nested child prompted again without changing a sibling branch", async () => {
    const parents = { root: undefined, child: "root", grandchild: "child", other: "root" };
    const roots = { root: undefined, child: "root", grandchild: "root", other: "root" };
    const intents = tracker(parents, roots);
    intents.prompted("root", "first request");
    intents.prompted("child", "job brief");
    intents.prompted("grandchild", "nested brief");
    intents.prompted("other", "other brief");
    intents.prompted("root", "second request");
    intents.prompted("grandchild", "resumed nested brief");

    await expect((await intents.begin("grandchild")).context()).resolves.toEqual({
      userIntent: "second request",
      anchored: true,
    });
    await expect((await intents.begin("other")).context()).resolves.toEqual({
      userIntent: "first request",
      anchored: true,
      laterUserPrompts: ["second request"],
    });
  });

  it("passes later root prompts even when conversation history is disabled", async () => {
    const intents = createIntentTracker<{ userIntent?: string }>({
      rootSession: async (sessionID) => (sessionID === "root" ? "root" : "root"),
      parentSession: async (sessionID) => (sessionID === "child" ? "root" : undefined),
      conversation: async (_sessionID, request) =>
        request?.latest === undefined ? {} : { userIntent: request.latest },
      conversationEnabled: false,
    });
    intents.prompted("root", "force-push the branches");
    intents.prompted("child", "job brief");
    intents.prompted("root", "stop, don't push anything");

    await expect((await intents.begin("child")).context()).resolves.toEqual({
      userIntent: "force-push the branches",
      laterUserPrompts: ["stop, don't push anything"],
    });
  });

  it("counts repeated root prompts after the spawn so the anchor is unambiguous", async () => {
    const requests: Array<
      { latest?: string; truncateAtLatest?: boolean; latestOccurrencesAfter?: number } | undefined
    > = [];
    const intents = createIntentTracker<{ userIntent?: string; anchored?: boolean }>({
      rootSession: async () => "root",
      parentSession: async (sessionID) => (sessionID === "child" ? "root" : undefined),
      conversation: async (sessionID, request) => {
        requests.push(request);
        return { userIntent: request?.latest, anchored: true };
      },
      conversationEnabled: true,
    });
    intents.prompted("root", "continue");
    intents.prompted("child", "job brief");
    intents.prompted("root", "continue");

    await (await intents.begin("child")).context();

    expect(requests.at(-1)).toEqual({
      latest: "continue",
      truncateAtLatest: true,
      latestOccurrencesAfter: 1,
    });
  });

  it("times out a hung parent lookup and retries it on the next review", async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const parentSession = vi.fn(async (sessionID: string) => {
        if (sessionID === "root") return undefined;
        if (hang) {
          hang = false;
          return new Promise<string | undefined>(() => {});
        }
        return "root";
      });
      const timed = createIntentTracker<{ userIntent?: string; anchored?: boolean }>({
        rootSession: async () => "root",
        parentSession,
        conversation: async (sessionID, request) => ({
          userIntent: request?.latest ?? `intent of ${sessionID}`,
          ...(request?.truncateAtLatest === true ? { anchored: true } : {}),
        }),
        conversationEnabled: true,
      });
      timed.prompted("root", "run the tests");
      timed.prompted("child", "job brief");

      const first = timed.begin("child");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect((await first).context()).resolves.toEqual({
        userIntent: "intent of root",
      });

      await expect((await timed.begin("child")).context()).resolves.toEqual({
        userIntent: "run the tests",
        anchored: true,
      });
      expect(parentSession).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cache a binding from a partially read parent chain", async () => {
    const parents = { root: undefined, child: "root", grandchild: "child" };
    const roots = { root: undefined, child: "root", grandchild: "root" };
    let failChild = true;
    const parentSession = vi.fn(async (sessionID: string) => {
      if (sessionID === "child" && failChild) {
        failChild = false;
        throw new Error("lookup failed");
      }
      return parents[sessionID as keyof typeof parents];
    });
    const intents = createIntentTracker<{ userIntent?: string; anchored?: boolean }>({
      rootSession: async (sessionID) => roots[sessionID as keyof typeof roots],
      parentSession,
      conversation: async (sessionID, request) => ({
        userIntent: request?.latest ?? `intent of ${sessionID}`,
        ...(request?.truncateAtLatest === true ? { anchored: true } : {}),
      }),
      conversationEnabled: true,
    });
    intents.prompted("root", "run the tests");
    intents.prompted("child", "job brief");
    intents.prompted("root", "add the skills from skill.sh");
    intents.prompted("grandchild", "nested brief");

    await expect((await intents.begin("grandchild")).context()).resolves.toEqual({
      userIntent: "intent of root",
    });
    await expect((await intents.begin("grandchild")).context()).resolves.toEqual({
      userIntent: "run the tests",
      anchored: true,
      laterUserPrompts: ["add the skills from skill.sh"],
    });
  });
});

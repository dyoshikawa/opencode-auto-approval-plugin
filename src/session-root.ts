import * as z from "zod/mini";

import { HISTORY_TIMEOUT_MS } from "./conversation.js";
import { withTimeout } from "./shared.js";

/** Subagents nest a few levels at most; a longer chain is treated as unknown. */
export const MAX_SESSION_DEPTH = 8;

/**
 * Resolve the root session of a (possibly child) session.
 *
 * A child session — a task-tool subagent — receives its prompts from the
 * parent agent, not from the person. Its "user" turns must therefore never
 * count as user intent; the person's intent lives in the root session.
 *
 * `parentOf` returns the session's `parentID`, or `undefined` for a root.
 * The resolver answers `undefined` when the chain cannot be read (lookup error,
 * timeout, cycle or a chain deeper than {@link MAX_SESSION_DEPTH}), so callers
 * fail closed and review the operation without any user intent.
 */
export function createRootSessionResolver(
  parentOf: (sessionID: string) => Promise<string | undefined>,
): (sessionID: string) => Promise<string | undefined> {
  // A session's parent never changes, so a resolved root can be reused.
  const roots = new Map<string, string>();
  // Parallel tool calls of one session share a single walk up the chain.
  const pending = new Map<string, Promise<string | undefined>>();
  const walk = async (sessionID: string): Promise<string | undefined> => {
    const seen = new Set<string>();
    let current = sessionID;
    for (let depth = 0; depth <= MAX_SESSION_DEPTH; depth++) {
      const root = roots.get(current);
      if (root !== undefined) {
        for (const visited of seen) roots.set(visited, root);
        return root;
      }
      if (seen.has(current)) return undefined;
      seen.add(current);
      const parent = await parentOf(current);
      if (parent === undefined || parent === "") {
        for (const visited of seen) roots.set(visited, current);
        return current;
      }
      current = parent;
    }
    return undefined;
  };
  return async (sessionID) => {
    const known = roots.get(sessionID);
    if (known !== undefined) return known;
    let lookup = pending.get(sessionID);
    if (lookup === undefined) {
      lookup = walk(sessionID).finally(() => pending.delete(sessionID));
      pending.set(sessionID, lookup);
    }
    try {
      return await withTimeout({
        promise: lookup,
        ms: HISTORY_TIMEOUT_MS,
        message: "Session lookup timed out.",
      });
    } catch {
      // A lookup that never settles must not be shared forever: the next
      // review starts a fresh one.
      if (pending.get(sessionID) === lookup) pending.delete(sessionID);
      return undefined;
    }
  };
}

const sessionSchema = z.object({
  id: z.string(),
  parentID: z.optional(z.nullable(z.string())),
});

/** The `parentID` of a session (bare or wrapped in `{data}`), `undefined` for a root. */
export function parentIdentifier(input: unknown): string | undefined {
  const wrapped = z.object({ data: sessionSchema }).safeParse(input);
  const session = wrapped.success ? wrapped.data.data : sessionSchema.safeParse(input).data;
  if (session === undefined) throw new Error("OpenCode did not return the session.");
  return session.parentID ?? undefined;
}

/** What a review should carry, and how to tell whether it went stale. */
type ReviewIntent<Context> = {
  /** True once the person prompted the intent's session after the review began. */
  changed(): boolean;
  /** The intent's session and conversation, or none when the intent is unknown. */
  context(): Promise<Context | LaterUserPrompts | UnknownRootContext>;
};

type LaterUserPrompts = { laterUserPrompts?: string[] };

type UnknownRootContext = { conversation?: { turns: never[]; incomplete: true } };

/** What one review reads from a session's conversation. */
export type ConversationContextRequest = {
  /** The prompt this review answers; overrides the session's latest prompt. */
  latest?: string;
  /** Drop turns after `latest`, so a later prompt cannot read as its context. */
  truncateAtLatest?: boolean;
  /** Identical `latest` turns known to follow the anchored one. */
  latestOccurrencesAfter?: number;
};

type PromptEntry = { sequence: number; text: string };

/** The authorized root prompt for a delegated branch. */
type Delegation = { root: string; prompt: PromptEntry };

/** How many prompts per session are kept for binding a branch's delegation. */
const PROMPT_HISTORY_LIMIT = 32;

/**
 * Track prompts and hand each review the intent that authorizes it.
 *
 * A root session's review uses its latest prompt. A subagent's review uses the
 * root prompt that started its branch, plus any root prompts written since
 * then as later messages: an unrelated prompt in the root neither authorizes
 * nor invalidates the delegated work, while a revocation or narrower request
 * still reaches the reviewer. A follow-up prompt in a subagent rebinds it to
 * the root prompt current at that point; descendants inherit the nearest
 * branch session's binding.
 *
 * Every prompt gets a sequence number. A review records the current number
 * synchronously when it begins, so a prompt in the intent's root session or in
 * the reviewed session itself at any point afterwards — even while the root is
 * still being looked up — marks the review as stale.
 */
export function createIntentTracker<Context>(input: {
  rootSession(sessionID: string): Promise<string | undefined>;
  parentSession(sessionID: string): Promise<string | undefined>;
  conversation(sessionID: string, request?: ConversationContextRequest): Promise<Context>;
  conversationEnabled: boolean;
}): {
  prompted(sessionID: string, text: string): void;
  begin(sessionID: string): Promise<ReviewIntent<Context>>;
} {
  let sequence = 0;
  const latestPrompt = new Map<string, number>();
  const prompts = new Map<string, Array<PromptEntry>>();
  const chains = new Map<string, string[]>();
  const pendingChains = new Map<string, Promise<string[]>>();

  const prompted = (sessionID: string, text: string) => {
    sequence += 1;
    latestPrompt.set(sessionID, sequence);
    const history = prompts.get(sessionID) ?? [];
    history.push({ sequence, text });
    if (history.length > PROMPT_HISTORY_LIMIT) history.shift();
    prompts.set(sessionID, history);
  };

  const walkAncestors = async (sessionID: string): Promise<string[]> => {
    const known = chains.get(sessionID);
    if (known !== undefined) return known;
    const chain: string[] = [];
    const seen = new Set<string>([sessionID]);
    let current = sessionID;
    while (true) {
      const parent = await input.parentSession(current);
      if (parent === undefined || parent === "") {
        chains.set(sessionID, chain);
        return chain;
      }
      if (seen.has(parent) || chain.length >= MAX_SESSION_DEPTH) {
        throw new Error("Session chain is incomplete.");
      }
      seen.add(parent);
      chain.push(parent);
      current = parent;
    }
  };

  /**
   * The sessions between `sessionID` and the root, nearest first, including the
   * root last. Only a complete chain is returned or cached: a failed, timed
   * out, cyclic or too-deep walk yields `undefined` and is retried next time.
   */
  const ancestors = async (sessionID: string): Promise<string[] | undefined> => {
    const known = chains.get(sessionID);
    if (known !== undefined) return known;
    let lookup = pendingChains.get(sessionID);
    if (lookup === undefined) {
      let tracked: Promise<string[]>;
      tracked = walkAncestors(sessionID).finally(() => {
        if (pendingChains.get(sessionID) === tracked) pendingChains.delete(sessionID);
      });
      lookup = tracked;
      pendingChains.set(sessionID, lookup);
    }
    try {
      return await withTimeout({
        promise: lookup,
        ms: HISTORY_TIMEOUT_MS,
        message: "Session chain lookup timed out.",
      });
    } catch {
      // A lookup that never settles must not be shared forever: the next
      // review starts a fresh one.
      if (pendingChains.get(sessionID) === lookup) pendingChains.delete(sessionID);
      return undefined;
    }
  };

  const rootPromptAt = (root: string, at: number): PromptEntry | undefined =>
    (prompts.get(root) ?? []).findLast((prompt) => prompt.sequence <= at);

  const findDelegation = async (
    sessionID: string,
    root: string,
    start: number,
  ): Promise<Delegation | undefined> => {
    const chain = await ancestors(sessionID);
    if (chain === undefined || chain.at(-1) !== root) return undefined;
    // Walk from the branch's root-side child down to the reviewed session.
    const branch = [...chain.toReversed().slice(1), sessionID];
    let binding: PromptEntry | undefined;
    for (const [index, session] of branch.entries()) {
      const history = (prompts.get(session) ?? []).filter((prompt) => prompt.sequence <= start);
      const latest = history.at(-1);
      const directChild = index === 0;
      if (directChild || history.length >= 2) {
        // A direct child binds at its latest prompt; a nested subagent that was
        // prompted again rebinds to the root prompt current at that point.
        binding = latest === undefined ? undefined : rootPromptAt(root, latest.sequence);
      } else if (binding === undefined && history[0] !== undefined) {
        // Nested first prompt without an observed ancestor binding: fall back
        // to the root prompt current when that session was first prompted.
        binding = rootPromptAt(root, history[0].sequence);
      }
    }
    return binding === undefined ? undefined : { root, prompt: binding };
  };

  return {
    prompted,
    begin: async (sessionID) => {
      const start = sequence;
      const root = await input.rootSession(sessionID);
      // Unknown root: the review carries no intent, so only the session's own
      // prompts cancel it (a prompt in the unknown root cannot be matched).
      const intentSession = root ?? sessionID;
      const delegation =
        root === undefined || root === sessionID
          ? undefined
          : await findDelegation(sessionID, root, start);
      return {
        changed: () =>
          (latestPrompt.get(intentSession) ?? 0) > start ||
          (delegation !== undefined && (latestPrompt.get(sessionID) ?? 0) > start),
        context: async () => {
          if (root === undefined) {
            return input.conversationEnabled
              ? { conversation: { turns: [], incomplete: true } }
              : {};
          }
          if (delegation !== undefined) {
            const later = (prompts.get(root) ?? []).filter(
              (prompt) => prompt.sequence > delegation.prompt.sequence && prompt.sequence <= start,
            );
            const conversation = await input.conversation(root, {
              latest: delegation.prompt.text,
              truncateAtLatest: true,
              ...(later.some((prompt) => prompt.text === delegation.prompt.text)
                ? {
                    latestOccurrencesAfter: later.filter(
                      (prompt) => prompt.text === delegation.prompt.text,
                    ).length,
                  }
                : {}),
            });
            return {
              ...conversation,
              ...(later.length > 0 ? { laterUserPrompts: later.map((prompt) => prompt.text) } : {}),
            };
          }
          return input.conversation(root);
        },
      };
    },
  };
}

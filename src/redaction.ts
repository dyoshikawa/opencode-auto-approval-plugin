// cspell:words apikey pousr glpat
import { type ConversationContext, mapQuestionAnswerStrings } from "./conversation.js";
import type { Reviewer, ReviewRequest, ReviewVerdict } from "./reviewer.js";
import { isRecord } from "./shared.js";

/**
 * Replaces common credentials in a log line: the reviewer API keys in use,
 * private keys, authorization headers, `--password`-style flags,
 * `*_TOKEN=`-style assignments, URL user info and well-known token formats.
 * Best-effort, and generous: an unterminated quote or key block is redacted
 * to the end, since a log is never read to decide anything. Never use it on
 * what a reviewer judges; see `redactForReview`.
 */
export function redactSecrets(input: { text: string; apiKeys?: string[] }): string {
  let text = input.text;
  for (const apiKey of input.apiKeys ?? []) {
    if (apiKey) text = text.split(apiKey).join("[REDACTED_KEY]");
  }
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /((?:Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token):?\s*(?:Bearer|Basic|Token|Key)?\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"\r\n]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(Bearer|Basic|Token)\s+[^\s;'"\r\n]+/gi, "$1 [REDACTED]")
    .replace(
      /(--(?:password|token|api-key|secret|auth|apikey))[=\s]+(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b((?:[A-Za-z0-9_]*_)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)(?:_[A-Za-z0-9_]*)?)=(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(/((?:https?|ftp|ssh):\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(wellKnownTokens, "[REDACTED_TOKEN]");
}

const wellKnownTokens =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,}|sk-[A-Za-z0-9_-]{20,}|typesafe_[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,})\b/gi;

/**
 * What a credential value looks like to `redactForReview`: one long run of
 * key characters, or a JWT. Neither can hold a space, quote, `$`, backtick,
 * bracket or shell operator, nor a `.`, `/`, `~`, `:` or `@` outside a JWT,
 * so no path, host, URL or command can pass for a credential and be hidden
 * from the reviewer.
 */
const secretValue =
  "(?:[A-Za-z0-9_+=-]{16,256}|[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{8,1024})";
const secretOnly = new RegExp(`^${secretValue}$`);
/** A variable that holds a credential, not one that points at it (`*_PATH`, `SSH_AUTH_SOCK`). */
const secretName = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i;
/** Not a character of a secret-shaped value, nor of a path, host or URL it could run into. */
const valueEnd = "(?![A-Za-z0-9_+=./~:@-])";
/**
 * Beyond this, a string is only checked for the API keys, private keys and
 * token formats, whose patterns stay cheap; the contextual ones cost
 * seconds on a few megabytes of file content.
 */
const maxContextualLength = 262_144;

/**
 * Replaces credentials in what a reviewer is shown, conservatively: only a
 * secret-shaped value (see `secretValue`) next to what names it as one, the
 * reviewer API keys in use, complete private key blocks, URL passwords and
 * well-known token formats. Crafted text cannot make it hide a destination,
 * a file or a command. Every quantifier is bounded, so it runs in linear
 * time.
 */
export function redactForReview(input: {
  text: string;
  apiKeys: string[];
  patterns: RegExp[];
}): string {
  let text = input.text;
  for (const apiKey of input.apiKeys) {
    if (apiKey.length >= 8) text = text.split(apiKey).join("[REDACTED_KEY]");
  }
  for (const pattern of input.patterns) {
    text = text.replace(pattern, (match) => (secretOnly.test(match) ? "[REDACTED]" : match));
  }
  text = text.replace(
    /-----BEGIN ([A-Z ]{0,40})PRIVATE KEY-----[A-Za-z0-9+/=\s]{1,100000}?-----END \1PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  if (text.length <= maxContextualLength) text = redactInContext(text);
  return text
    .replace(
      /((?:https?|ftp|ssh):\/\/[A-Za-z0-9._~%+-]{1,256}):[A-Za-z0-9._~%+-]{1,256}@/gi,
      "$1:[REDACTED]@",
    )
    .replace(wellKnownTokensInReview, "[REDACTED_TOKEN]");
}

/**
 * The token formats, but only as a whole word: never inside a path or file
 * name (`./sk-…`), where replacing it would hide what runs.
 */
const wellKnownTokensInReview = new RegExp(
  `(?<![A-Za-z0-9_./~-])(?:${wellKnownTokens.source
    .replaceAll("\\b", "")
    .replaceAll(/\{(\d+),\}/g, "{$1,1024}")})${valueEnd}`,
  "g",
);

/** How often each identifier occurs in `text`, counted in one pass. */
function identifierCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [word] of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/** Secret-shaped values after a header, a flag or a variable that names them as credentials. */
function redactInContext(text: string): string {
  let counts: Map<string, number> | undefined;
  return text
    .replace(
      new RegExp(
        `\\b((?:(?:Proxy-)?Authorization|X-API-Key|X-Auth-Token):[ \\t]{0,8}(?:(?:Bearer|Basic|Token)[ \\t]{1,8})?|Bearer[ \\t]{1,8})${secretValue}${valueEnd}`,
        "gi",
      ),
      "$1[REDACTED]",
    )
    .replace(
      new RegExp(
        `(--(?:password|token|api-key|secret|apikey)(?:=|[ \\t]{1,8}))(["']?)${secretValue}\\2${valueEnd}`,
        "gi",
      ),
      "$1$2[REDACTED]$2",
    )
    .replace(
      new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]{0,63})=(["']?)${secretValue}\\2${valueEnd}`, "g"),
      (match, name: string, quote: string) =>
        // A variable the same text names again (`$NAME`, `printenv NAME`)
        // may decide what runs, so its value stays visible.
        secretName.test(name) && (counts ??= identifierCounts(text)).get(name) === 1
          ? `${name}=${quote}[REDACTED]${quote}`
          : match,
    );
}

/**
 * Hands the reviewer a copy of the operation, the user's intent and the
 * conversation with credentials replaced, so they never reach a model
 * provider. The original objects are never changed: they are the live tool
 * input OpenCode runs.
 */
export class RedactingReviewer implements Reviewer {
  readonly #reviewer: Reviewer;
  readonly #redact: (text: string) => string;
  readonly #redactReason: (text: string) => string;

  constructor(input: { reviewer: Reviewer; apiKeys: string[]; patterns: RegExp[] }) {
    this.#reviewer = input.reviewer;
    this.#redact = (text) =>
      redactForReview({ text, apiKeys: input.apiKeys, patterns: input.patterns });
    // The reason is output, never judged, so the generous log rules apply on
    // top: a key block cut at the 300-character limit, a short or quoted value.
    this.#redactReason = (text) =>
      redactSecrets({ text: this.#redact(text), apiKeys: input.apiKeys });
  }

  isReviewerSession(input: { sessionID: string }): boolean {
    return this.#reviewer.isReviewerSession(input);
  }

  async review(input: ReviewRequest): Promise<ReviewVerdict> {
    const verdict = await this.#reviewer.review({
      ...input,
      resource: redactedCopy({ value: input.resource, redact: this.#redact }),
      ...(input.userIntent === undefined ? {} : { userIntent: this.#redact(input.userIntent) }),
      ...(input.laterUserPrompts === undefined
        ? {}
        : { laterUserPrompts: input.laterUserPrompts.map(this.#redact) }),
      ...(input.conversation === undefined
        ? {}
        : {
            conversation: redactedConversation({
              conversation: input.conversation,
              redact: this.#redact,
            }),
          }),
    });
    // The reason reaches the agent (a tool error) and the audit log; a reviewer
    // that read a credential must not hand it on there.
    return { ...verdict, reason: this.#redactReason(verdict.reason) };
  }
}

function redactedConversation(input: {
  conversation: ConversationContext;
  redact: (text: string) => string;
}): ConversationContext {
  return {
    ...input.conversation,
    turns: input.conversation.turns.map((turn) => ({
      ...turn,
      // A question-answer turn is JSON-encoded: redact each answer before the
      // encoding escapes the newlines and quotes the rules look for.
      text:
        (turn.source === "question-answer"
          ? mapQuestionAnswerStrings({ text: turn.text, map: input.redact })
          : undefined) ?? input.redact(turn.text),
    })),
  };
}

/**
 * A deep copy of plain JSON-like data with every string redacted. Anything
 * else (a Date, a Buffer) is passed as it is; tool input is parsed JSON.
 */
function redactedCopy(input: { value: unknown; redact: (text: string) => string }): unknown {
  const { value, redact } = input;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactedCopy({ value: item, redact }));
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactedCopy({ value: item, redact })]),
  );
}

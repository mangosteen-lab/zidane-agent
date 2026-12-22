/**
 * What went wrong with a prompt, in terms the person who asked can act on.
 *
 * A failed prompt used to reach nobody. `PROMPT_DONE` carried `status: "error"` and the
 * error string, and the control plane records a message only when there is a reply — so
 * a provider refusing to serve the request looked exactly like an agent going quiet, in
 * a chat window with no way to tell the two apart. The most useful thing to say is
 * usually the provider's own words, so they travel; what they need first is a name for
 * what happened, because "429 Too Many Requests: too many requests" tells a person
 * nothing about whether to wait, fix a key, or give up.
 *
 * Redaction comes from `connectors.mjs` for the same reason it exists there: a failing
 * request is exactly where a credential comes back in an error body.
 */

import { redact } from "./connectors.mjs";

/**
 * The limit the caller hit, in the order a message has to be tested.
 *
 * `429` first: a rate-limit body routinely mentions a quota and a plan, and calling
 * that a billing problem sends somebody to the wrong page. Each pattern is matched
 * against the provider's text, which is why they are broad — one provider's `429` is
 * another's `RESOURCE_EXHAUSTED`.
 */
const KINDS = [
  ["rate_limit", /\b429\b|rate[\s_-]?limits?|too many requests|slow[\s_-]?down|resource[\s_-]?exhausted/i],
  ["quota", /\b402\b|quota (?:exceeded|reached)|out of credit|insufficient (?:quota|credit|funds|balance)|billing|payment required|spend(?:ing)? limit/i],
  ["overloaded", /\b(?:503|529)\b|overloaded|server is busy|temporarily unavailable|capacity/i],
  ["auth", /\b401\b|\b403\b|unauthorized|unauthenticated|invalid[\s_-]?api[\s_-]?key|authentication failed|no credentials|not (?:signed|logged) in/i],
  ["no_model", /unknown pi model|model not found|no model (?:configured|selected)|unknown provider/i],
];

/**
 * The response headers the provider refused us with, as a plain lowercase map.
 *
 * Pi's provider errors carry `status` and a `Headers`, which is where the only
 * authoritative answer to "when does this lift?" lives. A plain object is accepted too
 * so a wrapped or re-thrown error still gives up what it has.
 */
function headersOf(error) {
  const raw = error?.headers ?? error?.response?.headers;
  if (!raw) return {};
  const found = {};
  if (typeof raw.forEach === "function" && typeof raw.get === "function") {
    raw.forEach((value, key) => { found[String(key).toLowerCase()] = String(value); });
    return found;
  }
  if (typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) found[key.toLowerCase()] = String(value);
  }
  return found;
}

/**
 * One header value as a number of seconds from now, in the three shapes providers use.
 *
 * `retry-after` is seconds or an HTTP date; Anthropic's `…-reset` headers are RFC3339
 * timestamps; OpenAI's are Go durations (`6m0s`, `1.5s`, `100ms`). A value that parses
 * to nothing returns 0, which the caller reads as "this header said nothing".
 */
function headerSeconds(value) {
  if (!value) return 0;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.ceil(Number(text));
  const duration = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(text);
  if (duration && duration.slice(1).some(Boolean)) {
    const [hours, minutes, seconds, millis] = duration.slice(1).map((part) => Number(part || 0));
    return Math.ceil(hours * 3_600 + minutes * 60 + seconds + millis / 1_000);
  }
  const at = Date.parse(text);
  return Number.isNaN(at) ? 0 : Math.ceil((at - Date.now()) / 1_000);
}

/**
 * Headers worth asking, soonest-wins.
 *
 * `retry-after` is what a provider says when it means it. The `*-reset` headers are
 * what it publishes anyway, and on a 429 they are the window that has to pass. Reading
 * the smallest positive one is deliberate: being told the tokens budget resets in six
 * minutes and the requests budget in one means we are free again in one.
 */
const WAIT_HEADERS = [
  "retry-after-ms",
  "retry-after",
  "anthropic-ratelimit-unified-reset",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-reset",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "x-ratelimit-reset",
];

/**
 * When the provider will serve this agent again, in seconds, or 0 when it did not say.
 *
 * **This is why there is no probe.** Nobody publishes an "am I still limited?" endpoint,
 * and the nearest things — a models list, a token count — are metered in a different
 * bucket, so a 200 from one proves nothing about inference. What providers do publish
 * is the reset, on the very response that refused us. It costs no request and no token,
 * and it is exact. When it is absent, the honest answer is silence: a guessed window
 * would have the console announce a recovery that never happened.
 */
function retryAfterSeconds(error, text) {
  const headers = headersOf(error);
  const stated = WAIT_HEADERS
    .map((name) => (name === "retry-after-ms"
      ? Math.ceil(Number(headers[name]) / 1_000) || 0
      : headerSeconds(headers[name])))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0 && seconds <= 86_400);
  if (stated.length) return Math.min(...stated);
  // Nothing structured. Some providers only say it in the body they refused with.
  const found = /retry[\s_-]?after["'\s:=]*(\d{1,6})|try again in (\d{1,6})\s*(?:seconds|secs|s)\b/i.exec(text);
  const seconds = Number(found?.[1] ?? found?.[2]);
  return Number.isInteger(seconds) && seconds > 0 && seconds <= 86_400 ? seconds : 0;
}

/**
 * Classify one failed prompt.
 *
 * `cancelled` is deliberately not an error: somebody stopped it on purpose, and saying
 * so in red in the transcript would be a lie about what happened.
 */
export function describeFailure(error) {
  // An error thrown with no message still has a name worth keeping — `AbortError` says
  // something, the bare `Error` every empty throw carries does not.
  const raw = error instanceof Error ? (error.message.trim() || error.name || "") : String(error ?? "");
  const cleaned = redact(raw).trim();
  const message = cleaned && cleaned !== "Error" ? cleaned : "The agent failed without saying why.";
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const haystack = Number.isInteger(status) ? `${status} ${message}` : message;
  const reason = KINDS.find(([, pattern]) => pattern.test(haystack))?.[0] ?? "error";
  const retryAfter = retryAfterSeconds(error, haystack);
  // Named for the frame it goes into: `PROMPT_DONE` has always carried `error`, and a
  // second name for the same string would be one more thing to keep in step.
  return { reason, error: message, ...(retryAfter ? { retry_after_seconds: retryAfter } : {}) };
}

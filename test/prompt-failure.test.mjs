import assert from "node:assert/strict";
import { test } from "node:test";
import { describeFailure } from "../src/prompt-failure.mjs";

test("a refused prompt is named by what refused it, not by its status line", () => {
  // The provider's own words, classified. "429 Too Many Requests: too many requests"
  // tells a person nothing about whether to wait, fix a key, or top up an account.
  assert.equal(describeFailure(new Error("429 Too Many Requests: too many requests")).reason, "rate_limit");
  assert.equal(describeFailure(new Error("RESOURCE_EXHAUSTED: quota for requests per minute")).reason, "rate_limit");
  assert.equal(describeFailure(Object.assign(new Error("slow down"), { status: 429 })).reason, "rate_limit");
  // A rate-limit body routinely mentions a quota; calling that billing sends somebody
  // to the wrong page, so 429 is tested before anything else.
  assert.equal(describeFailure(new Error("402 Payment Required: insufficient credit")).reason, "quota");
  assert.equal(describeFailure(new Error("529 overloaded_error: Overloaded")).reason, "overloaded");
  assert.equal(describeFailure(new Error("401 Unauthorized: authentication failed")).reason, "auth");
  assert.equal(describeFailure(new Error("unknown Pi model: github-copilot/gpt-9")).reason, "no_model");
  assert.equal(describeFailure(new Error("ENOENT: no such file or directory")).reason, "error");
});

test("the wait comes from the headers the provider refused us with", () => {
  // There is no probe for this, on purpose. Nobody publishes an "am I still limited?"
  // endpoint, and the nearest things — a models list, a token count — are metered in a
  // different bucket, so a 200 from one proves nothing about inference. What every
  // provider does publish is the reset, on the response that refused us: no extra
  // request, no tokens, and exact.
  const refused = (headers, message = "429 Too Many Requests") =>
    describeFailure(Object.assign(new Error(message), { status: 429, headers: new Headers(headers) }));

  assert.equal(refused({ "retry-after": "30" }).retry_after_seconds, 30);
  // Milliseconds, which the OpenAI and Anthropic SDKs both prefer when they have them.
  assert.equal(refused({ "retry-after-ms": "4500" }).retry_after_seconds, 5);
  // An HTTP date, which `retry-after` is equally allowed to be.
  assert.equal(
    refused({ "retry-after": new Date(Date.now() + 120_000).toUTCString() }).retry_after_seconds,
    120,
  );
  // Anthropic publishes RFC3339 timestamps; the unified header is the subscription one.
  assert.equal(
    refused({ "anthropic-ratelimit-unified-reset": new Date(Date.now() + 1_800_000).toISOString() })
      .retry_after_seconds,
    1800,
  );
  // OpenAI publishes Go durations. Soonest wins: told the tokens budget resets in six
  // minutes and the requests budget in thirty seconds, we are free again in thirty.
  assert.equal(
    refused({ "x-ratelimit-reset-requests": "6m0s", "x-ratelimit-reset-tokens": "30s" })
      .retry_after_seconds,
    30,
  );
  assert.equal(refused({ "x-ratelimit-reset-tokens": "1.5s" }).retry_after_seconds, 2);

  // A plain object, for an error that was wrapped on its way here.
  assert.equal(
    describeFailure(Object.assign(new Error("429"), { status: 429, headers: { "Retry-After": "12" } }))
      .retry_after_seconds,
    12,
  );

  // Said nothing: say nothing. A guessed window would have the console count down to a
  // recovery that never happened, and the badge clears on the next served prompt anyway.
  assert.equal(refused({}).retry_after_seconds, undefined);
  assert.equal(refused({ "x-ratelimit-reset-requests": "" }).retry_after_seconds, undefined);
  // A reset already in the past is not a wait.
  assert.equal(
    refused({ "retry-after": new Date(Date.now() - 60_000).toUTCString() }).retry_after_seconds,
    undefined,
  );
});

test("what the provider asked for is passed on, and what it leaked is not", () => {
  const limited = describeFailure(new Error("Rate limit reached. retry-after: 30"));
  assert.equal(limited.reason, "rate_limit");
  assert.equal(limited.retry_after_seconds, 30);

  // Nonsense and absurd waits are dropped rather than shown to somebody as a promise.
  assert.equal(describeFailure(new Error("rate limit; retry after a while")).retry_after_seconds, undefined);
  assert.equal(describeFailure(new Error("429 rate limit, retry-after: 999999")).retry_after_seconds, undefined);

  // A failing request is exactly where a credential comes back in an error body, and
  // this one is about to be written into a chat anybody in the room can read.
  const leaked = describeFailure(new Error('401 invalid api key: "sk-live-abcdef123456"'));
  assert.equal(leaked.reason, "auth");
  assert.equal(leaked.error.includes("sk-live-abcdef123456"), false);
  assert.match(leaked.error, /\[redacted\]/);

  // Something that fails without saying anything still says something.
  assert.equal(describeFailure(new Error("")).error, "The agent failed without saying why.");
});

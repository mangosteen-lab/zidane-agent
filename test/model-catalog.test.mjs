import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { initialise } from "../src/config.mjs";
import { loadModelCatalog } from "../src/model-catalog.mjs";

test("model catalog comes from the bundled Pi SDK", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "zidane-model-catalog-test-"));
  try {
    const local = await initialise({
      name: "test",
      version: "1",
      description: "test",
      capacity: 1,
      workingDirectory: root,
    });
    const catalog = await loadModelCatalog(local);
    const openai = catalog.find((provider) => provider.id === "openai");
    const openaiCodex = catalog.find((provider) => provider.id === "openai-codex");
    const anthropic = catalog.find((provider) => provider.id === "anthropic");

    assert.ok(openai);
    assert.ok(openai.models.some((model) => model.id === "gpt-4.1"));
    // A key and a ChatGPT sign-in. The pair is the point: the console draws an API-key
    // field or a login button from `type`, and `subscription` is what tells it which.
    assert.deepEqual(openai.auth.map((method) => method.type), ["api_key", "oauth"]);
    assert.equal(openai.auth.find((method) => method.type === "oauth").subscription, true);
    assert.ok(openaiCodex);
    assert.ok(openaiCodex.models.some((model) => model.id === "gpt-5.6-sol"));
    assert.deepEqual(openaiCodex.auth, [
      {
        type: "oauth",
        name: "OpenAI (ChatGPT Plus/Pro)",
        subscription: true,
      },
    ]);
    assert.ok(anthropic);
    assert.ok(anthropic.models.length > 0);
    assert.deepEqual(anthropic.auth.map((method) => method.type), ["api_key", "oauth"]);
    // The two models this agent is on Pi 1.x for. Nothing here can reach a model the
    // bundled SDK does not carry — the control plane advertises what this catalog
    // says — so an upgrade that lost them would otherwise pass every test.
    assert.ok(anthropic.models.some((model) => model.id === "claude-opus-5-5"));
    assert.ok(openaiCodex.models.some((model) => model.id === "gpt-6.3-astra"));
    assert.ok(catalog.every((provider) => provider.models.length > 0));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

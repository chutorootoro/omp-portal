import assert from "node:assert/strict";
import test from "node:test";

import {
  extractUpstreamErrorDetails,
  formatModelUnavailableError,
  formatUpstreamModelError,
  isModelInCatalog,
  modelsForProvider,
  parseModelSelector,
} from "./model-health.ts";

const models = [
  { id: "deepseek/deepseek-v4.1-flash-1214-free", provider: "tokenrouter", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek/deepseek-v4.1-flash-1017-free", provider: "tokenrouter", name: "Old DeepSeek" },
  { id: "gpt-5.4", provider: "openai", name: "GPT-5.4" },
];

test("parses provider/modelId selectors with slashes in the model id", () => {
  assert.deepEqual(
    parseModelSelector("tokenrouter/deepseek/deepseek-v4.1-flash-1214-free"),
    { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-1214-free" },
  );
  assert.deepEqual(parseModelSelector("openai/gpt-5.4"), { provider: "openai", modelId: "gpt-5.4" });
  assert.equal(parseModelSelector(undefined), undefined);
  assert.equal(parseModelSelector("/gpt-5"), undefined);
  assert.equal(parseModelSelector("missing-slash"), undefined);
});

test("checks catalog membership by provider and model id case-insensitively", () => {
  assert.equal(isModelInCatalog(models, { provider: "TokenRouter", modelId: "deepseek/deepseek-v4.1-flash-1214-free" }), true);
  assert.equal(isModelInCatalog(models, { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-1017-free" }), true);
  assert.equal(isModelInCatalog(models, { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-9999-free" }), false);
  assert.equal(isModelInCatalog([], { provider: "openai", modelId: "gpt-5.4" }), false);
  assert.equal(isModelInCatalog(models, null), false);
});

test("filters provider models and lists them in the unavailable error", () => {
  assert.deepEqual(
    modelsForProvider(models, "tokenrouter").map((m) => m.id),
    ["deepseek/deepseek-v4.1-flash-1214-free", "deepseek/deepseek-v4.1-flash-1017-free"],
  );

  const message = formatModelUnavailableError({
    provider: "tokenrouter",
    modelId: "deepseek/deepseek-v4.1-flash-1017-free",
    availableModels: models,
    defaultModel: { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-1214-free" },
  });

  assert.match(message, /tokenrouter\/deepseek\/deepseek-v4\.1-flash-1017-free/);
  assert.match(message, /no longer available/);
  assert.match(message, /Pick a current model/);
  assert.match(message, /Available from tokenrouter: deepseek\/deepseek-v4\.1-flash-1214-free/);
  assert.match(message, /Default model: tokenrouter\/deepseek\/deepseek-v4\.1-flash-1214-free/);
});

test("extracts HTTP status and request id from upstream errors", () => {
  assert.deepEqual(
    extractUpstreamErrorDetails("403 Forbidden. (request id: 20261217-abc-123) (type=api_error)"),
    { status: 403, requestId: "20261217-abc-123" },
  );
  assert.deepEqual(
    extractUpstreamErrorDetails("OpenAI API error (404): model not found"),
    { status: 404 },
  );
  assert.deepEqual(extractUpstreamErrorDetails("Connection closed"), {});
});

test("maps upstream model rejections to an actionable message and keeps the raw request id", () => {
  const formatted = formatUpstreamModelError(
    "403 Forbidden. (request id: req-9) (type=api_error)",
    { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-1017-free" },
  );

  assert.match(formatted, /Provider "tokenrouter" rejected model "deepseek\/deepseek-v4\.1-flash-1017-free" \(HTTP 403\)/);
  assert.match(formatted, /Pick a current model/);
  assert.match(formatted, /Upstream: 403 Forbidden\. \(request id: req-9\)/);
});

test("names an explicit model-not-found response as unavailable", () => {
  const formatted = formatUpstreamModelError(
    "Error: model deepseek/deepseek-v4.1-flash-1017-free not found (HTTP 404)",
    { provider: "tokenrouter", modelId: "deepseek/deepseek-v4.1-flash-1017-free" },
  );

  assert.match(formatted, /is no longer available from provider "tokenrouter" \(HTTP 404\)/);
  assert.match(formatted, /Upstream: Error: model deepseek\/deepseek-v4\.1-flash-1017-free not found/);
});

test("leaves unrelated and already formatted errors untouched", () => {
  const unrelated = "Connection closed";
  assert.equal(formatUpstreamModelError(unrelated, { provider: "openai", modelId: "gpt-5.4" }), unrelated);

  const already = 'Model "openai/gpt-5.4" is no longer available. Pick a current model in the model menu.\nUpstream: 404';
  assert.equal(formatUpstreamModelError(already, { provider: "openai", modelId: "gpt-5.4" }), already);
});

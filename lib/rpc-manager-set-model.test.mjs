import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

// Stand-in for the SDK's ModelRegistry. `find` mirrors the real (provider, modelId)
// signature and fails the same way the SDK does when it is handed a single pre-joined
// "provider/modelId" selector — the regression that made the model picker unusable.
function createRegistry({ models, appearAfterRefresh = false }) {
  const findCalls = [];
  let refreshes = 0;
  let visible = appearAfterRefresh ? [] : models;

  return {
    findCalls,
    refreshCount: () => refreshes,
    registry: {
      find(...args) {
        findCalls.push(args);
        const [provider, modelId] = args;
        if (typeof modelId !== "string") {
          throw new TypeError("undefined is not an object (evaluating 'modelId.trim')");
        }
        const wantProvider = provider.trim().toLowerCase();
        const wantModel = modelId.trim().toLowerCase();
        return visible.find(
          (model) => model.provider.toLowerCase() === wantProvider && model.id.toLowerCase() === wantModel,
        );
      },
      getAll: () => models,
      getAvailable: () => visible,
      async refresh() {
        refreshes += 1;
        visible = models;
      },
    },
  };
}

function createWrapper(modelRegistry) {
  const setModelCalls = [];
  const inner = {
    sessionId: "test-session",
    modelRegistry,
    async setModel(model, role) {
      setModelCalls.push([model, role]);
    },
  };
  const eventBus = { on: () => () => {}, off: () => {}, emit: () => {} };
  return { wrapper: new AgentSessionWrapper(inner, eventBus), setModelCalls };
}

test("set_model looks the model up with (provider, modelId), not a joined selector", async () => {
  const { registry, findCalls } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper, setModelCalls } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "openai", modelId: "gpt-5" });

  assert.deepEqual(findCalls, [["openai", "gpt-5"]]);
  assert.deepEqual(result, { id: "gpt-5", provider: "openai" });
  assert.deepEqual(setModelCalls, [[{ provider: "openai", id: "gpt-5" }, undefined]]);
});

test("set_model retries with both arguments after an offline refresh", async () => {
  const { registry, findCalls, refreshCount } = createRegistry({
    models: [{ provider: "litellm", id: "claude-opus-5" }],
    appearAfterRefresh: true,
  });
  const { wrapper } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "litellm", modelId: "claude-opus-5" });

  assert.equal(refreshCount(), 1);
  assert.deepEqual(findCalls, [
    ["litellm", "claude-opus-5"],
    ["litellm", "claude-opus-5"],
  ]);
  assert.deepEqual(result, { id: "claude-opus-5", provider: "litellm" });
});

test("set_model reports an unknown model with the provider's available models", async () => {
  const { registry } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper } = createWrapper(registry);

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "openai", modelId: "does-not-exist" }),
    (error) => {
      assert.match(error.message, /Model "openai\/does-not-exist" is no longer available/);
      assert.match(error.message, /Available from openai: gpt-5/);
      return true;
    },
  );
});

test("set_model passes the role through when one is given", async () => {
  const { registry } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper, setModelCalls } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "openai", modelId: "gpt-5", role: "plan" });

  assert.deepEqual(result, { id: "gpt-5", provider: "openai", role: "plan" });
  assert.deepEqual(setModelCalls, [[{ provider: "openai", id: "gpt-5" }, "plan"]]);
});

const OLD_MODEL = { provider: "tokenrouter", id: "deepseek/deepseek-v4.1-flash-1017-free" };
const NEW_MODEL = { provider: "tokenrouter", id: "deepseek/deepseek-v4.1-flash-1214-free" };
const OLD_REF = { provider: OLD_MODEL.provider, modelId: OLD_MODEL.id };

function createPromptWrapper({
  models = [NEW_MODEL, OLD_MODEL],
  activeModel = OLD_MODEL,
  reloadRemovesActive = false,
  promptImpl = async () => true,
} = {}) {
  const promptCalls = [];
  let visible = models;
  let refreshIfStaleCalls = 0;
  const registry = {
    find(provider, modelId) {
      return visible.find((model) => model.provider === provider && model.id === modelId);
    },
    getAll: () => visible,
    getAvailable: () => visible,
    async refresh() {},
    async refreshIfStale() {
      refreshIfStaleCalls += 1;
      if (reloadRemovesActive) {
        visible = visible.filter(
          (model) => model.provider !== activeModel.provider || model.id !== activeModel.id,
        );
        return true;
      }
      return false;
    },
  };
  const inner = {
    sessionId: "test-session",
    sessionFile: undefined,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    model: activeModel,
    modelRegistry: registry,
    sessionManager: { getCwd: () => "/tmp", getEntries: () => [] },
    settings: { getModelRole: () => "tokenrouter/deepseek/deepseek-v4.1-flash-1214-free" },
    getPlanModeState: () => ({ enabled: false, planFilePath: "" }),
    async setModel(model) { this.model = model; },
    async prompt(message) { promptCalls.push(message); return promptImpl(message); },
    async steer() {},
    async followUp() {},
    subscribe: () => () => {},
  };
  const eventBus = { on: () => () => {}, off: () => {}, emit: () => {} };
  const wrapper = new AgentSessionWrapper(inner, eventBus);
  return { wrapper, inner, promptCalls, refreshIfStaleCalls: () => refreshIfStaleCalls };
}

test("blocks a prompt before sending when the active model disappeared from the catalog", async () => {
  const { wrapper, inner, promptCalls } = createPromptWrapper({ reloadRemovesActive: true });

  await assert.rejects(
    wrapper.send({ type: "prompt", message: "hello" }),
    (error) => {
      assert.match(error.message, /tokenrouter\/deepseek\/deepseek-v4\.1-flash-1017-free/);
      assert.match(error.message, /no longer available/);
      assert.match(error.message, /Available from tokenrouter: .*1214-free/);
      return true;
    },
  );

  assert.deepEqual(promptCalls, []);
  assert.deepEqual(wrapper.getModelUnavailable(), OLD_REF);
  assert.equal(inner.model, OLD_MODEL);
});

test("blocks a prompt when a stored session model is missing until the user picks a current one", async () => {
  const { wrapper, promptCalls } = createPromptWrapper({
    models: [NEW_MODEL],
    activeModel: NEW_MODEL,
  });
  wrapper.setInitialModelState({ missingModel: OLD_REF });

  await assert.rejects(
    wrapper.send({ type: "prompt", message: "hello" }),
    /deepseek\/deepseek-v4\.1-flash-1017-free.*is no longer available/s,
  );
  assert.deepEqual(promptCalls, []);

  const result = await wrapper.send({
    type: "set_model",
    provider: NEW_MODEL.provider,
    modelId: NEW_MODEL.id,
  });
  assert.deepEqual(result, { id: NEW_MODEL.id, provider: NEW_MODEL.provider });
  assert.equal(wrapper.getModelUnavailable(), null);

  await wrapper.send({ type: "prompt", message: "after picking a model" });
  assert.deepEqual(promptCalls, ["after picking a model"]);
});

test("formats upstream 403 model rejections and keeps the request id", async () => {
  const { wrapper } = createPromptWrapper({
    models: [NEW_MODEL],
    activeModel: NEW_MODEL,
    promptImpl: async () => {
      throw new Error("403 Forbidden. (request id: req-9) (type=api_error)");
    },
  });
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await wrapper.send({ type: "prompt", message: "hello" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const promptError = events.find((event) => event.type === "prompt_error");
  assert.ok(promptError, "expected a prompt_error event");
  assert.match(promptError.errorMessage, /Provider "tokenrouter" rejected model "deepseek\/deepseek-v4\.1-flash-1214-free" \(HTTP 403\)/);
  assert.match(promptError.errorMessage, /req-9/);
});

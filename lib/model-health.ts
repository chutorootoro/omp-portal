export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface ModelCatalogEntry {
  id: string;
  provider: string;
  name?: string;
}

export interface ModelUnavailableContext extends ModelRef {
  availableModels?: readonly ModelCatalogEntry[];
  defaultModel?: ModelRef | null;
}

export interface UpstreamModelErrorContext {
  provider?: string;
  modelId?: string;
}

const MAX_AVAILABLE_MODELS_IN_ERROR = 8;
const MODEL_UNAVAILABLE_TEXT =
  /model\b[^.\n]{0,120}?\b(?:not found|does not exist|doesn't exist|no such model|unavailable|deprecated|removed|retired|invalid|unknown|unsupported)\b|(?:not found|does not exist|no such model|unavailable|deprecated|removed|retired|unknown model)\b/i;
const STATUS_AFTER_LABEL = /(?:^|\b(?:http|status|code|error)\s*[:=]?\s*|\bAPI error\s*\()\s*([45]\d{2})\b/i;
const STATUS_BEFORE_REASON =
  /\b([45]\d{2})\s+(?:Forbidden|Not Found|Bad Request|Unauthorized|Too Many Requests|Internal Server Error|Service Unavailable|Bad Gateway|Gateway Timeout)\b/i;
const REQUEST_ID_PATTERN = /request[ _-]?id\s*[:=]\s*([A-Za-z0-9._:-]+)/i;

function normalizeProvider(provider: string): string {
  return provider.trim().toLocaleLowerCase();
}

function normalizeModelId(modelId: string): string {
  return modelId.trim().toLocaleLowerCase();
}

/**
 * Split a `provider/modelId` selector on the first slash. Model IDs may contain
 * slashes themselves (`tokenrouter/deepseek/deepseek-v4.1-flash-1214-free`).
 */
export function parseModelSelector(selector: string | null | undefined): ModelRef | undefined {
  const trimmed = selector?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return {
    provider: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}

/**
 * Whether `ref` is present in a model list. Matches the provider and model ID
 * case-insensitively, mirroring omp's own model lookup.
 */
export function isModelInCatalog(
  models: readonly { id: string; provider: string }[],
  ref: { provider: string; modelId?: string; id?: string } | null | undefined,
): boolean {
  if (!ref) return false;
  const modelId = ref.modelId ?? ref.id;
  if (!modelId) return false;
  const provider = normalizeProvider(ref.provider);
  const candidateIds = [normalizeModelId(modelId)];
  // Session selectors can carry an `@upstream` routing pin (`provider/model@host`).
  const at = modelId.indexOf("@");
  if (at > 0) candidateIds.push(normalizeModelId(modelId.slice(0, at)));
  return models.some(
    (model) => normalizeProvider(model.provider) === provider && candidateIds.includes(normalizeModelId(model.id)),
  );
}

export function modelsForProvider(
  models: readonly ModelCatalogEntry[],
  provider: string,
): ModelCatalogEntry[] {
  const normalized = normalizeProvider(provider);
  return models.filter((model) => normalizeProvider(model.provider) === normalized);
}

/**
 * Actionable error for a stored or selected model that is absent from the
 * current catalog, listing the provider's current models and the default.
 */
export function formatModelUnavailableError(context: ModelUnavailableContext): string {
  const selector = `${context.provider}/${context.modelId}`;
  const providerModels = context.availableModels
    ? modelsForProvider(context.availableModels, context.provider)
    : [];
  const ids = [...new Set(providerModels.map((model) => model.id))];
  const lines = [
    `Model "${selector}" is no longer available. Pick a current model in the model menu.`,
  ];
  if (ids.length > 0) {
    const shown = ids.slice(0, MAX_AVAILABLE_MODELS_IN_ERROR).join(", ");
    const more = ids.length > MAX_AVAILABLE_MODELS_IN_ERROR
      ? `, and ${ids.length - MAX_AVAILABLE_MODELS_IN_ERROR} more`
      : "";
    lines.push(`Available from ${context.provider}: ${shown}${more}.`);
  }
  if (
    context.defaultModel
    && (
      normalizeProvider(context.defaultModel.provider) !== normalizeProvider(context.provider)
      || normalizeModelId(context.defaultModel.modelId) !== normalizeModelId(context.modelId)
    )
  ) {
    lines.push(`Default model: ${context.defaultModel.provider}/${context.defaultModel.modelId}.`);
  }
  return lines.join("\n");
}

/** Pull the HTTP status and upstream request id out of a provider error string. */
export function extractUpstreamErrorDetails(rawError: string): { status?: number; requestId?: string } {
  const statusMatch = rawError.match(STATUS_AFTER_LABEL) ?? rawError.match(STATUS_BEFORE_REASON);
  const requestIdMatch = rawError.match(REQUEST_ID_PATTERN);
  return {
    ...(statusMatch ? { status: Number(statusMatch[1]) } : {}),
    ...(requestIdMatch ? { requestId: requestIdMatch[1] } : {}),
  };
}

/**
 * Rewrite an upstream 403/404 (or explicit "model not found") error so the UI
 * names the provider and model and tells the operator what to do, while keeping
 * the raw upstream response — including its request id — for debugging.
 */
export function formatUpstreamModelError(
  rawError: string,
  context: UpstreamModelErrorContext = {},
): string {
  const raw = rawError.trim();
  if (!raw) return raw;
  if (raw.includes("Pick a current model")) return raw;

  const { status } = extractUpstreamErrorDetails(raw);
  const mentionsMissingModel = MODEL_UNAVAILABLE_TEXT.test(raw);
  const isModelRejection = status === 403 || status === 404 || mentionsMissingModel;
  const provider = context.provider?.trim();
  const modelId = context.modelId?.trim();
  if (!isModelRejection || !provider || !modelId) return raw;

  const selector = `${provider}/${modelId}`;
  const headline = mentionsMissingModel
    ? `Model "${selector}" is no longer available from provider "${provider}"${status ? ` (HTTP ${status})` : ""}. Pick a current model in the model menu.`
    : `Provider "${provider}" rejected model "${modelId}" (HTTP ${status}). The model may no longer be available or this key may lack access. Pick a current model in the model menu.`;
  return `${headline}\nUpstream: ${raw}`;
}

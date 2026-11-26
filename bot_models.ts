import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

const localMagpie = "http://127.0.0.1:3425/v1";

function tokenLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

async function loadMagpieModel(baseUrl: string, apiKey: string, modelId: string, fetcher: typeof fetch) {
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error("无法连接 Magpie，请检查它是否正在运行以及 MAGPIE_BASE_URL 是否正确");
  }
  if (!response.ok) throw new Error(`Magpie 模型列表请求失败（HTTP ${response.status}）`);
  const catalog: unknown = await response.json().catch(() => undefined);
  if (!catalog || typeof catalog !== "object" || !("data" in catalog) || !Array.isArray(catalog.data)) {
    throw new Error("Magpie 返回了无效的模型列表");
  }
  return catalog.data.find((item: unknown): item is Record<string, unknown> => (
    !!item && typeof item === "object" && "id" in item && item.id === modelId
  ));
}

export async function configureBotModels(env = process.env, fetcher = fetch) {
  const providerId = env.DISCORD_MODEL_PROVIDER?.trim() || "openai";
  const modelOverride = env.DISCORD_ASK_MODEL?.trim();
  const models = createModels();

  if (providerId === "openai") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw new Error("请设置 OPENAI_API_KEY");
    const provider = openaiProvider();
    const modelId = modelOverride || "gpt-5-mini";
    if (!provider.getModels().some((model) => model.id === modelId)) {
      throw new Error(`此版本的 pi-ai 不识别 OpenAI 模型 ${modelId}`);
    }
    models.setProvider({
      ...provider,
      auth: { ...provider.auth, apiKey: { name: "OpenAI API key", resolve: async () => ({ auth: { apiKey } }) } },
    });
    return { models, model: { provider: provider.id, modelId } };
  }

  if (providerId !== "magpie") throw new Error("DISCORD_MODEL_PROVIDER 必须是 openai 或 magpie");
  const endpoint = URL.parse(env.MAGPIE_BASE_URL?.trim() || localMagpie);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("MAGPIE_BASE_URL 必须是有效的 HTTP(S) API 地址");
  }
  const baseUrl = endpoint.href.replace(/\/+$/, "");
  const apiKey = env.MAGPIE_API_KEY?.trim() || "magpie";
  const modelId = modelOverride || "group/workhorse";
  const entry = await loadMagpieModel(baseUrl, apiKey, modelId, fetcher);
  const allowUnlisted = Boolean(modelOverride) && env.MAGPIE_ALLOW_UNLISTED_MODEL?.trim() === "true";
  if (!entry && !allowUnlisted) throw new Error(`Magpie 没有提供模型 ${modelId}`);
  const contextWindow = tokenLimit(entry?.context_window, 128_000);
  models.setProvider(createProvider<"openai-completions">({
    id: providerId,
    name: "Magpie",
    baseUrl,
    auth: { apiKey: { name: "Magpie API key", resolve: async () => ({ auth: { apiKey } }) } },
    models: [{
      id: modelId,
      name: typeof entry?.display_name === "string" ? entry.display_name : modelId,
      api: "openai-completions",
      provider: providerId,
      baseUrl,
      reasoning: entry?.reasoning === true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens: Math.min(contextWindow, tokenLimit(entry?.max_output_tokens, 16_384)),
      compat: { sendSessionAffinityHeaders: true },
    }],
    api: openAICompletionsApi(),
  }));
  return { models, model: { provider: providerId, modelId } };
}

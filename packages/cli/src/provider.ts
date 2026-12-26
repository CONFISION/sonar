/**
 * 由 config.json 解析出可用的模型 provider（中文清晰报错）。
 *
 * 规则：config.model → models[model] → providers[provider]，
 * 协议支持 openai（OpenAI 兼容 chat completions）与 anthropic（Anthropic Messages）；
 * 凭据取 provider.apiKey（明文）或 provider.apiKeyEnv 指向的环境变量。
 */
import { createAnthropicProvider, createOpenAIProvider } from "@sonar/ai";
import type { ChatProvider } from "@sonar/ai";
import { SUPPORTED_PROVIDER_PROTOCOLS, type Env, type ProviderConfig, type ResolvedSonarConfig } from "./config.ts";

/** 运行期装配错误（配置能读出，但无法跑起来）→ 中文报错 + 退出码 1。 */
export class RuntimeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeSetupError";
  }
}

export interface ResolvedProvider {
  /** 模型 id。 */
  model: string;
  /** provider 名（config.json 中的键）。 */
  providerName: string;
  provider: ChatProvider;
}

/** 解析 provider 凭据：明文 apiKey 优先，否则要求 apiKeyEnv 指向的环境变量非空。 */
export function resolveApiKey(providerName: string, providerConfig: ProviderConfig, env: Env): string {
  const { apiKey, apiKeyEnv } = providerConfig;
  if (apiKey !== undefined && apiKey.trim().length > 0) return apiKey;
  if (apiKeyEnv !== undefined) {
    const value = env[apiKeyEnv]?.trim();
    if (value === undefined || value.length === 0) {
      throw new RuntimeSetupError(
        `缺少凭据：provider ${JSON.stringify(providerName)} 通过环境变量 ${apiKeyEnv} 读取凭据，但该环境变量未设置或为空。`,
      );
    }
    return value;
  }
  throw new RuntimeSetupError(
    `缺少凭据：provider ${JSON.stringify(providerName)} 未配置 apiKey，也未配置 apiKeyEnv。请在 config.json 中补充其一。`,
  );
}

/** 从已校验的配置装配模型 provider（按 protocol 分派 openai / anthropic）。 */
export function createProviderFromConfig(config: ResolvedSonarConfig, env: Env): ResolvedProvider {
  const model = config.model;
  if (model === undefined) {
    const defined = Object.keys(config.models);
    const hint =
      defined.length > 0
        ? `（models 中已定义：${defined.map((name) => JSON.stringify(name)).join("、")}）`
        : "（当前未定义任何 models，请先在 config.json 中定义）";
    throw new RuntimeSetupError(`未配置模型：请在 config.json 的 model 字段指定要使用的模型 id。${hint}`);
  }

  // loadConfig 的校验已保证 model ∈ models 且 models[model].provider ∈ providers；
  // 这里只在配置对象被手工构造时兜底，合并成一条信息避免重复分支。
  const modelConfig = config.models[model];
  const providerName = modelConfig?.provider;
  const providerConfig = providerName === undefined ? undefined : config.providers[providerName];
  if (modelConfig === undefined || providerName === undefined || providerConfig === undefined) {
    throw new RuntimeSetupError(
      `配置不一致：模型 ${JSON.stringify(model)} 未能解析到已定义的 provider，请检查 config.json 的 models 与 providers。`,
    );
  }

  // loadConfig 已按 PROVIDER_PROTOCOLS 拦住未知协议，而 SUPPORTED_PROVIDER_PROTOCOLS 目前与
  // PROVIDER_PROTOCOLS 同源，所以对校验过的配置这条分支不可达；保留它作为手工构造配置的
  // 防御性兜底，也便于将来某个协议只进词表、尚未实现驱动时收窄 SUPPORTED。
  if (!SUPPORTED_PROVIDER_PROTOCOLS.includes(providerConfig.protocol)) {
    const supported = SUPPORTED_PROVIDER_PROTOCOLS.map((protocol) => JSON.stringify(protocol)).join("、");
    throw new RuntimeSetupError(
      `暂不支持的协议：provider ${JSON.stringify(providerName)} 的 protocol 为 ${JSON.stringify(providerConfig.protocol)}；` +
        `当前版本支持 ${supported}（OpenAI 兼容 chat completions 与 Anthropic Messages 流式端点）。`,
    );
  }

  const apiKey = resolveApiKey(providerName, providerConfig, env);
  const provider =
    providerConfig.protocol === "anthropic"
      ? createAnthropicProvider({ model, baseUrl: providerConfig.baseUrl, apiKey })
      : createOpenAIProvider({ model, baseUrl: providerConfig.baseUrl, apiKey });
  return { model, providerName, provider };
}

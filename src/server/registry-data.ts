// Starting point for the Dynamic Model Registry. NOT exhaustive, NOT a ranking, NOT verified.
// Everything seeded here is lifecycle=discovered, disabled, allowlist=false, price unknown.
export const ORGS: [slug: string, name: string, kind: string][] = [
  ["openai", "OpenAI", "company"], ["anthropic", "Anthropic", "company"], ["google-deepmind", "Google DeepMind", "company"],
  ["meta", "Meta", "company"], ["xai", "xAI", "company"], ["microsoft", "Microsoft", "company"], ["amazon", "Amazon", "company"],
  ["nvidia", "NVIDIA", "company"], ["ibm", "IBM", "company"], ["ai2", "Allen Institute for AI (AI2)", "lab"], ["cohere", "Cohere", "company"],
  ["ai21", "AI21 Labs", "company"], ["perplexity", "Perplexity", "company"], ["writer", "Writer", "company"], ["alibaba-qwen", "Alibaba / Qwen", "company"],
  ["deepseek", "DeepSeek", "company"], ["zai", "Z.ai / Zhipu", "company"], ["moonshot", "Moonshot / Kimi", "company"], ["minimax", "MiniMax", "company"],
  ["bytedance", "ByteDance", "company"], ["tencent", "Tencent", "company"], ["baidu", "Baidu", "company"], ["iflytek", "iFlytek", "company"],
  ["huawei", "Huawei", "company"], ["sensetime", "SenseTime", "company"], ["stepfun", "StepFun", "company"], ["01ai", "01.AI", "company"],
  ["mistral", "Mistral AI", "company"], ["aleph-alpha", "Aleph Alpha", "company"], ["stability", "Stability AI", "company"],
  ["black-forest-labs", "Black Forest Labs", "company"], ["deepl", "DeepL", "company"], ["sarvam", "Sarvam AI", "company"],
  ["ai4bharat", "AI4Bharat", "lab"], ["krutrim", "Krutrim", "company"], ["sakana", "Sakana AI", "company"], ["preferred-networks", "Preferred Networks", "company"],
  ["naver", "Naver", "company"], ["lg-ai-research", "LG AI Research", "lab"], ["samsung-research", "Samsung Research", "lab"],
  ["universities", "Universities (placeholder group)", "university"], ["independent-researchers", "Independent researchers (placeholder group)", "independent"],
  ["open-communities", "Open communities (placeholder group)", "community"],
];

export type ProviderSeed = { slug: string; name: string; adapter: string; baseUrl: string; keyEnv: string | null; aggregator?: boolean; note?: string };
export const PROVIDERS: ProviderSeed[] = [
  { slug: "openrouter", name: "OpenRouter", adapter: "openai_compatible", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", aggregator: true, note: "Aggregator: recorded as the actual provider, not the model creator." },
  { slug: "gemini-api", name: "Google Gemini Developer API", adapter: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", keyEnv: "GEMINI_API_KEY" },
  { slug: "groq", name: "Groq", adapter: "openai_compatible", baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY" },
  { slug: "nvidia-nim", name: "NVIDIA NIM", adapter: "openai_compatible", baseUrl: "https://integrate.api.nvidia.com/v1", keyEnv: "NVIDIA_API_KEY" },
  { slug: "ollama-cloud", name: "Ollama Cloud (remote)", adapter: "openai_compatible", baseUrl: "https://ollama.com/v1", keyEnv: "OLLAMA_API_KEY", note: "Remote service; no local runtime." },
  { slug: "sambanova", name: "SambaNova", adapter: "openai_compatible", baseUrl: "https://api.sambanova.ai/v1", keyEnv: "SAMBANOVA_API_KEY" },
  { slug: "zai", name: "Z.ai", adapter: "openai_compatible", baseUrl: "https://api.z.ai/api/paas/v4", keyEnv: "ZAI_API_KEY" },
  { slug: "cloudflare-workers-ai", name: "Cloudflare Workers AI", adapter: "cloudflare", baseUrl: "https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/run", keyEnv: "CLOUDFLARE_API_TOKEN", note: "Replace ACCOUNT_ID before use." },
  { slug: "cohere-api", name: "Cohere", adapter: "cohere", baseUrl: "https://api.cohere.com/v2", keyEnv: "COHERE_API_KEY" },
  { slug: "opencode-zen", name: "OpenCode Zen", adapter: "openai_compatible", baseUrl: "https://opencode.ai/zen/v1", keyEnv: "OPENCODE_API_KEY" },
  { slug: "mock", name: "Mock provider (offline, test-only)", adapter: "mock", baseUrl: "mock://local", keyEnv: null, note: "Deterministic stand-in for tests. Not a real model. Disabled unless ALLOW_MOCK_PROVIDER=true or test mode." },
];

// Historical candidates carried from the earlier prototypes. UNVERIFIED: exact ids, availability, price and quota must be re-checked.
export type EndpointSeed = { key: string; org: string; family: string; version: string; provider: string; modelId: string; openWeight: boolean; note: string };
export const DEMO_ENDPOINTS: EndpointSeed[] = [
  { key: "cand-llama-or", org: "meta", family: "Llama", version: "llama-3.2-3b-instruct", provider: "openrouter", modelId: "meta-llama/llama-3.2-3b-instruct:free", openWeight: true, note: "Historical candidate; unverified" },
  { key: "cand-gemini-lite", org: "google-deepmind", family: "Gemini", version: "gemini-3.5-flash-lite", provider: "gemini-api", modelId: "gemini-3.5-flash-lite", openWeight: false, note: "Historical candidate; unverified" },
  { key: "cand-gemini-flash", org: "google-deepmind", family: "Gemini", version: "gemini-3.8-flash", provider: "gemini-api", modelId: "gemini-3.8-flash", openWeight: false, note: "Historical candidate; experimental; unverified" },
  { key: "mock-v1", org: "independent-researchers", family: "Mock", version: "mock-citizen-v1", provider: "mock", modelId: "mock-citizen-v1", openWeight: false, note: "Test-only deterministic stand-in" },
];

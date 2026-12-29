export default {
  id: "munito",
  priority: 70,
  alias: "munito",
  display: {
    name: "Munito AI",
    icon: "cloud",
    color: "#1F6F5F",
    textIcon: "MU",
    website: "https://munito.ai",
    notice: {
      apiKeyUrl: "https://console.munito.ai/keys",
      text: "Requests can be charged when the organization has credits. Free allowances depend on the organization's usage tier. PipoRouter applies no spending protection to this provider.",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.munito.ai/inference/v1/chat/completions",
    validateUrl: "https://api.munito.ai/inference/v1/models",
  },
  // Deprecated IDs are left out: they become aliases of another model.
  models: [
    { id: "deepseek-ai/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "munito/deepseek-v4.1-flash-1017-abliterated", name: "DeepSeek V4.1 Flash 1017 Abliterated (paid tier only)" },
  ],
  serviceKinds: ["llm"],
  passthroughModels: true,
};

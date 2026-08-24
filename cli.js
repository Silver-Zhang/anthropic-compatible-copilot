"use strict";
/**
 * Copilot CLI bridge.
 *
 * GitHub Copilot CLI (`@github/copilot`) is a separate process, so it cannot
 * see the `vscode.lm` provider this extension registers. It does however have
 * its own BYOK support, driven entirely by environment variables, and the three
 * wire formats it speaks are exactly the three in protocols.js. So the job here
 * is configuration translation, not proxying: turn one `enumerateModels()`
 * entry into the environment a `copilot` process needs.
 *
 * Only `COPILOT_PROVIDER_BASE_URL`, `COPILOT_PROVIDER_TYPE`,
 * `COPILOT_PROVIDER_API_KEY` and `COPILOT_MODEL` are documented publicly:
 * https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models
 * The rest were read off the CLI's own runtime, which registers them alongside
 * the documented four, and each is written only when the model configuration
 * actually calls for it — an unset variable is the CLI's own default.
 *
 * Two limits are inherent to the CLI and are surfaced to the user rather than
 * worked around: a custom provider empties the model list, so `/model` cannot
 * switch models mid-session, and setting a base URL takes over all routing, so
 * GitHub-hosted models are gone for that process. The CLI does have a
 * multi-model registry (`providers`/`models`) that keeps `/model` working, but
 * it is reachable only through the SDK's `getSession({clientKind: "sdk", …})` —
 * the interactive binary has no environment variable, flag or settings key that
 * feeds it. Switching within one gateway is still cheap, though: `COPILOT_MODEL`
 * is only a default, so relaunching as `copilot --model <id>` reuses the same
 * environment. See `cliSiblingModels`.
 */

const { PROTOCOLS, resolveEndpoint } = require("./protocols");

/** PolyBridge apiType -> the CLI's `COPILOT_PROVIDER_TYPE`. */
const PROVIDER_TYPES = {
  anthropic: "anthropic",
  "chat-completions": "openai",
  responses: "openai",
};

/** How the CLI authenticates by default, per provider type. */
const CLI_DEFAULT_AUTH = {
  anthropic: "x-api-key",
  openai: "authorization",
};

/** Stands in for the real key when a snippet leaves the extension host. */
const KEY_PLACEHOLDER = "YOUR_API_KEY_HERE";

/** Emitted in this order so snippets stay stable across runs. */
const ENV_ORDER = [
  "COPILOT_PROVIDER_BASE_URL",
  "COPILOT_PROVIDER_TYPE",
  "COPILOT_PROVIDER_WIRE_API",
  "COPILOT_MODEL",
  "COPILOT_PROVIDER_API_KEY",
  "COPILOT_PROVIDER_BEARER_TOKEN",
  "COPILOT_PROVIDER_HEADERS",
  "COPILOT_PROVIDER_MAX_PROMPT_TOKENS",
  "COPILOT_PROVIDER_MAX_OUTPUT_TOKENS",
  "COPILOT_AGENT_REASONING_EFFORT",
];

const SECRET_ENV = new Set([
  "COPILOT_PROVIDER_API_KEY",
  "COPILOT_PROVIDER_BEARER_TOKEN",
]);

/**
 * Copilot uses this list to remove provider credentials from tools and MCP
 * subprocesses, while retaining them for its own upstream client. Keep headers
 * here too: a gateway may carry a key in x-api-key rather than in the standard
 * provider credential variables.
 */
const CLI_SECRET_ENV_NAMES = [
  "COPILOT_PROVIDER_API_KEY",
  "COPILOT_PROVIDER_BEARER_TOKEN",
  "COPILOT_PROVIDER_HEADERS",
];

/** Fixed, shell-safe CLI flags appended to every extension-launched session. */
const CLI_LAUNCH_ARGS = [
  "--secret-env-vars=" + CLI_SECRET_ENV_NAMES.join(","),
];

/** Values accepted by the interactive CLI's documented `--effort` flag. */
const CLI_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** globalState keys backing the "use PolyBridge in VS Code terminals" switch. */
const CLI_STATE_ENABLED = "cliTerminalEnv";
const CLI_STATE_MODEL = "cliModel";

/**
 * Read the switch. Takes a `Memento` so this stays testable without vscode; a
 * missing one reads as "off" rather than throwing, since every caller's fallback
 * is the same and an exception here would take a whole render down with it.
 */
function readCliState(globalState) {
  if (!globalState) return { enabled: false, pickerId: "" };
  return {
    enabled: globalState.get(CLI_STATE_ENABLED) === true,
    pickerId: globalState.get(CLI_STATE_MODEL) || "",
  };
}

/**
 * `COPILOT_PROVIDER_HEADERS` is newline-separated `Name: Value`, not JSON. The
 * CLI splits on `/\r?\n|\\n/`, so a literal backslash-n also separates entries
 * — which is what lets a whole header set live on one line of a shell snippet.
 * Names must be a valid HTTP token and values printable ASCII; anything else is
 * dropped by the CLI with a warning, so it is dropped here with one too.
 */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function formatHeaders(headers, warnings) {
  const parts = [];
  for (const [name, value] of Object.entries(headers)) {
    const text = String(value);
    if (!HEADER_NAME.test(name) || /[^\t\x20-\x7e]/.test(text)) {
      warnings.push(
        `请求头 ${name} 含 CLI 不接受的字符（名称须是 HTTP token，值须是可打印 ASCII），已略过。`
      );
      continue;
    }
    parts.push(name + ": " + text);
  }
  return parts.join("\\n");
}

/**
 * Reduce a fully resolved endpoint back to the base the CLI wants.
 *
 * The CLI appends the path itself, and where it starts from differs by type:
 * Anthropic is given the root (it appends `/v1/messages`), OpenAI is given the
 * `/v1` prefix (it appends `/chat/completions` or `/responses`). Returns
 * undefined when the endpoint does not end in the protocol's own path, which
 * happens only for a hand-written per-model `url`.
 */
function baseUrlFromEndpoint(endpoint, apiType) {
  const adapter = PROTOCOLS[apiType] || PROTOCOLS.anthropic;
  const suffix = "/" + adapter.defaultPath;
  if (!endpoint.endsWith(suffix)) {
    return undefined;
  }
  const base = endpoint.slice(0, -suffix.length);
  return apiType === "anthropic" ? base.replace(/\/v1$/, "") : base;
}

/**
 * Build a credential-free description of a CLI connection. A model can safely
 * be started with `copilot --model` from an existing terminal only when this
 * entire shape is equal — otherwise `--model` leaves an endpoint, header,
 * token limit or wire API from the old model behind.
 */
function cliConnectionShape(entry) {
  const { provider, model, apiType } = entry;
  const providerType = PROVIDER_TYPES[apiType] || "openai";
  const endpoint = resolveEndpoint(provider.baseUrl, apiType, model.url);
  const baseUrl = baseUrlFromEndpoint(endpoint, apiType);
  // An arbitrary per-model URL cannot be represented by the CLI at all. Its
  // plan falls back to the provider URL, so describe that same actual route.
  const fallback = baseUrlFromEndpoint(
    resolveEndpoint(provider.baseUrl, apiType, undefined),
    apiType
  );
  const adapter = PROTOCOLS[apiType] || PROTOCOLS.anthropic;
  const authHeader = provider.authHeader || adapter.defaultAuth;
  const headers = Object.assign({}, provider.extraHeaders || {});
  if (authHeader !== CLI_DEFAULT_AUTH[providerType] && authHeader === "x-api-key") {
    // The actual key is deliberately absent; the header's *presence* is what
    // matters for a compatible CLI session.
    headers["x-api-key"] = "<provider-api-key>";
  }
  const warnings = [];
  const renderedHeaders = formatHeaders(headers, warnings);
  return {
    // A provider name is a stable, credential-free boundary. Two entries might
    // share an endpoint but still have different saved keys; never recommend
    // taking one provider's environment to another provider's model.
    providerName: provider.name,
    baseUrl: baseUrl === undefined ? fallback : baseUrl,
    providerType,
    wireApi: apiType === "responses" ? "responses" : "",
    authHeader,
    headers: renderedHeaders,
    maxPromptTokens: model.maxInputTokens ? String(model.maxInputTokens) : "",
    maxOutputTokens: model.maxOutputTokens ? String(model.maxOutputTokens) : "",
  };
}

function sameCliConnection(left, right) {
  const leftShape = cliConnectionShape(left);
  const rightShape = cliConnectionShape(right);
  return Object.keys(leftShape).every((key) => leftShape[key] === rightShape[key]);
}

/** Format one restart command, including a selected reasoning effort. */
function cliStartCommand(entry) {
  return "copilot --model " + entry.model.id +
    (entry.effort && CLI_EFFORTS.has(entry.effort)
      ? " --effort " + entry.effort
      : "");
}

/**
 * Translate one picker entry into the environment a `copilot` process needs.
 *
 * `apiKey` may be empty for providers with `requiresApiKey: false` (a local
 * Ollama or vLLM instance); the CLI accepts an unauthenticated provider.
 * Returns the variables plus every PolyBridge capability that does not survive
 * the crossing, so the caller can say so instead of dropping it silently.
 */
function planCliEnv(entry, apiKey) {
  const { provider, model, apiType, effort } = entry;
  const warnings = [];
  const env = {};

  const providerType = PROVIDER_TYPES[apiType] || "openai";
  let baseUrl = baseUrlFromEndpoint(
    resolveEndpoint(provider.baseUrl, apiType, model.url),
    apiType
  );
  if (baseUrl === undefined) {
    // A per-model `url` that is not the protocol's standard path cannot be
    // reduced to a base, so fall back to the provider's own URL.
    baseUrl = baseUrlFromEndpoint(
      resolveEndpoint(provider.baseUrl, apiType, undefined),
      apiType
    );
    warnings.push(
      `模型 ${model.id} 配了自定义请求地址 ${model.url}，CLI 只接受根地址、路径由它自己拼，` +
        `因此改用中转站地址 ${baseUrl}。若该模型必须走自定义路径，CLI 侧用不了。`
    );
  }

  env.COPILOT_PROVIDER_BASE_URL = baseUrl;
  env.COPILOT_PROVIDER_TYPE = providerType;
  if (apiType === "responses") {
    env.COPILOT_PROVIDER_WIRE_API = "responses";
  }
  env.COPILOT_MODEL = model.id;

  const headers = Object.assign({}, provider.extraHeaders || {});
  if (apiKey) {
    const adapter = PROTOCOLS[apiType] || PROTOCOLS.anthropic;
    const authHeader = provider.authHeader || adapter.defaultAuth;
    if (authHeader === CLI_DEFAULT_AUTH[providerType]) {
      env.COPILOT_PROVIDER_API_KEY = apiKey;
    } else if (authHeader === "authorization") {
      // Anthropic-protocol gateway that wants `Authorization: Bearer` instead
      // of `x-api-key`. The CLI has a variable for exactly this.
      env.COPILOT_PROVIDER_BEARER_TOKEN = apiKey;
    } else {
      // OpenAI-protocol gateway that wants a raw `x-api-key`. The CLI has no
      // switch for this and refuses to start without an api key, so send both
      // and say so.
      env.COPILOT_PROVIDER_API_KEY = apiKey;
      headers["x-api-key"] = apiKey;
      warnings.push(
        `中转站 ${provider.name} 用 x-api-key 认证，但 CLI 的 OpenAI 协议固定发 ` +
          `Authorization: Bearer。已同时附上 x-api-key，若中转站拒绝多余的认证头则用不了。`
      );
    }
  }
  if (Object.keys(headers).length > 0) {
    const rendered = formatHeaders(headers, warnings);
    if (rendered) {
      env.COPILOT_PROVIDER_HEADERS = rendered;
    }
  }

  if (model.maxInputTokens) {
    env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS = String(model.maxInputTokens);
  }
  if (model.maxOutputTokens) {
    env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS = String(model.maxOutputTokens);
  }
  if (effort) {
    env.COPILOT_AGENT_REASONING_EFFORT = effort;
  }

  if (model.toolCalling === false) {
    warnings.push(
      `模型 ${model.id} 标记为不支持工具调用，而 CLI 要求模型同时支持工具调用和流式输出，很可能直接报错。`
    );
  }
  const cacheTtl = model.anthropicCacheTtl || provider.anthropicCacheTtl || "off";
  if (cacheTtl !== "off") {
    warnings.push(
      "Anthropic 缓存 TTL 兼容处理只在插件里生效，CLI 直连中转站，不经过这一步。"
    );
  }
  if (model.thinking === true) {
    warnings.push(
      "思考内容由 CLI 自己解析，PolyBridge 的 thinking 流式处理不参与。"
    );
  }
  warnings.push(
    "CLI 直连中转站：PolyBridge 的上下文裁剪、工具输出截断和用量统计都不生效，" +
      "上下文由 CLI 自己管理。"
  );
  warnings.push(
    "CLI 配了自定义 provider 后模型列表为空，会话中途的 /model 用不了。" +
      `同一个中转站内换模型：退出后运行 copilot --model <模型ID>，无需重设变量；` +
      "换中转站才需要重新启动。"
  );

  return { env, warnings };
}

/**
 * Models that can safely be reached from an already-configured terminal.
 *
 * Unlike the old provider-name check, this compares the whole credential-free
 * connection shape. `--model` only changes the model name; changing endpoints,
 * headers, protocol or limits requires PolyBridge to inject a new environment.
 * Effort variants intentionally remain distinct, because the CLI's `--model`
 * does not reset `COPILOT_AGENT_REASONING_EFFORT`.
 */
function cliEntryKey(entry) {
  return entry.pickerId || [entry.provider.name, entry.model.id, entry.effort || ""].join("::");
}

function canRestartWithCliCommand(current, target) {
  // With equal effort, omitting --effort faithfully inherits the environment's
  // existing value — including a gateway-specific custom effort. Otherwise the
  // target must be one the CLI itself can express on its command line. A target
  // with no effort cannot clear an existing env var, so it is intentionally not
  // offered from a selected effort variant.
  return current.effort === target.effort ||
    (target.effort && CLI_EFFORTS.has(target.effort));
}

function cliSiblingModels(entry, entries) {
  const seen = new Set([cliEntryKey(entry)]);
  const siblings = [];
  for (const other of entries) {
    const key = cliEntryKey(other);
    if (
      seen.has(key) ||
      !sameCliConnection(entry, other) ||
      !canRestartWithCliCommand(entry, other)
    ) {
      continue;
    }
    seen.add(key);
    siblings.push(other);
  }
  return siblings;
}

function escapePosix(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function escapePowerShell(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/** Replace every exact secret occurrence before an env map reaches the clipboard. */
function redactEnvSecrets(env) {
  const secrets = [...SECRET_ENV]
    .map((name) => env[name])
    .filter((value) => typeof value === "string" && value.length > 0);
  const redacted = {};
  for (const [name, rawValue] of Object.entries(env)) {
    let value = String(rawValue);
    for (const secret of secrets) {
      value = value.split(secret).join(KEY_PLACEHOLDER);
    }
    redacted[name] = SECRET_ENV.has(name) && rawValue ? KEY_PLACEHOLDER : value;
  }
  return redacted;
}

/**
 * Render the environment as a copy-pasteable snippet.
 *
 * With `maskKey` every occurrence of a provider credential is replaced, even
 * when a non-standard auth scheme placed it in `COPILOT_PROVIDER_HEADERS`.
 */
function formatEnvSnippet(env, shell, options) {
  const maskKey = !!(options && options.maskKey);
  const renderedEnv = maskKey ? redactEnvSecrets(env) : env;
  const lines = [];
  for (const name of ENV_ORDER) {
    if (renderedEnv[name] === undefined) {
      continue;
    }
    const value = renderedEnv[name];
    if (shell === "bash") {
      lines.push("export " + name + "=" + escapePosix(value));
    } else if (shell === "cmd") {
      // cmd has no escape for %, so a value containing it would be expanded.
      lines.push('set "' + name + "=" + value + '"');
    } else {
      lines.push("$env:" + name + " = " + escapePowerShell(value));
    }
  }
  lines.push("copilot");
  return lines.join("\n");
}

module.exports = {
  planCliEnv,
  formatEnvSnippet,
  redactEnvSecrets,
  baseUrlFromEndpoint,
  cliConnectionShape,
  sameCliConnection,
  cliSiblingModels,
  cliStartCommand,
  canRestartWithCliCommand,
  readCliState,
  KEY_PLACEHOLDER,
  ENV_ORDER,
  CLI_SECRET_ENV_NAMES,
  CLI_LAUNCH_ARGS,
  CLI_EFFORTS,
  CLI_STATE_ENABLED,
  CLI_STATE_MODEL,
};

// PiRouter magpie provider plugin - assembly only; protocol details live in src/.
import {
  PROVIDER, PROVIDER_NAME, SITE, CONSOLE, BASE, API_ROOT, SDK, ICON, VERSION, USER_AGENT,
  modelsForConfig, modelsForProvider, fallbackCatalog, canonicalModelId, STATIC_MODELS, MODEL_ALIASES,
} from "./src/provider.mjs"
import { tokenOf, normalizeKey, keyProblem, successOf, failedOf, KEY_PREFIX } from "./src/auth.mjs"
import { createRelay, rewriteModelAliases, isAllowedRequest, ALLOWED_HOST } from "./src/relay.mjs"
import { createCatalogReader, parseModels, OK_TTL, FAIL_TTL } from "./src/catalog.mjs"
import {
  CODES, ApiError, mapUpstreamError, errorResponse, errorResponseOf, parseRetryAfter,
} from "./src/errors.mjs"

const getHeaders = () => ({})

function unauthenticated() {
  return errorResponse(401, CODES.signInRequired, "请先登录 PiRouter（magpie plugin login pirouter）", {
    "x-magpie-sign-in": "expired",
  })
}

export const PiRouterPlugin = async (input, options) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const catalog = createCatalogReader({ fetchImpl, getHeaders })
  const makeRelay = (getAuth) => createRelay({ fetchImpl, getAuth, tokenOf, getHeaders })

  return {
    config: async (cfg) => {
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      // Entry-point inventory (each discovered login surface accounted for):
      //   API key (console -> API keys)                         -> implemented below
      //   Email OTP / GitHub / Google OAuth on app.pirouter.ai  -> NOT implemented: every
      //     auth call requires a Cloudflare Turnstile token (sitekey 0x4AAAAAAEMH9dt4TntpNglS),
      //     so a headless plugin cannot complete it; the console session also cannot create
      //     API keys without Turnstile. Users log in on the site themselves and paste a key.
      methods: [
        {
          type: "api",
          label: "PiRouter API key（app.pirouter.ai › API keys，sk-pi- 开头）",
          placeholder: "sk-pi-…",
          prompts: [
            {
              key: "key",
              type: "password",
              message: "PiRouter API key（在 https://app.pirouter.ai 的 API keys 页面创建，形如 sk-pi-…）",
              placeholder: "sk-pi-…",
              validate: (v) => keyProblem(v),
            },
          ],
          authorize: (inputs) => {
            const key = normalizeKey(inputs?.key ?? inputs)
            const problem = keyProblem(key)
            if (problem) return failedOf(problem)
            return successOf({ key })
          },
        },
      ],

      async loader(getAuth) {
        const base = { baseURL: BASE, apiKey: "", headers: getHeaders() }
        if (typeof getAuth !== "function") return { ...base, fetch: () => unauthenticated() }
        let auth
        try { auth = await getAuth() } catch { auth = undefined }
        const key = tokenOf(auth)
        if (!key) return { ...base, fetch: () => unauthenticated() }
        return { ...base, apiKey: key, fetch: makeRelay(getAuth) }
      },

      // No usage(): PiRouter's balance / tier / daily-quota numbers live behind the console
      // session (better-auth cookie + server functions), not behind an API key, and there is
      // no public balance endpoint. Rather than fabricate a 0-quota card we omit the hook;
      // the console remains the source of truth for credits.
    },

    provider: {
      id: PROVIDER,
      async models(_provider, ctx = {}) {
        const key = tokenOf(ctx?.auth)
        return key ? catalog.read(key) : modelsForProvider()
      },
    },

    _internal: {
      PROVIDER, PROVIDER_NAME, SITE, CONSOLE, BASE, API_ROOT, SDK, VERSION, USER_AGENT,
      KEY_PREFIX, STATIC_MODELS, MODEL_ALIASES,
      modelsForConfig, modelsForProvider, fallbackCatalog, canonicalModelId,
      tokenOf, normalizeKey, keyProblem, successOf, failedOf,
      createRelay, rewriteModelAliases, isAllowedRequest, ALLOWED_HOST,
      createCatalogReader, parseModels, OK_TTL, FAIL_TTL,
      CODES, ApiError, mapUpstreamError, errorResponse, errorResponseOf, parseRetryAfter,
    },
  }
}

export default PiRouterPlugin
import { GoogleGenAI } from '@google/genai';
import {
  LLMProviderError,
  createLlmProviderContract,
  redactSecret,
} from './llmProvider.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
export const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;
export const DEFAULT_GEMINI_MAX_RETRIES = 1;

function parsePositiveInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

function extractStatusCode(error) {
  if (typeof error?.status === 'number') {
    return error.status;
  }
  if (typeof error?.statusCode === 'number') {
    return error.statusCode;
  }
  return null;
}

function isTimeoutError(error) {
  const name = String(error?.name ?? '');
  const msg = String(error?.message ?? '').toLowerCase();
  return (
    name === 'RequestTimeoutError' ||
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    msg.includes('timed out') ||
    msg.includes('timeout')
  );
}

function isNetworkFailure(error) {
  const code = error?.code ?? error?.cause?.code ?? '';
  const msg = String(error?.message ?? '').toLowerCase();
  return (
    ['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNRESET'].includes(
      code,
    ) ||
    msg.includes('fetch failed') ||
    msg.includes('network error') ||
    msg.includes('socket hang up')
  );
}

/**
 * Translate Gemini SDK/network errors into safe, actionable LLMProviderError instances.
 * Never exposes the API key.
 */
function mapGeminiError(error, { model, apiKey, timeoutMs }) {
  if (error instanceof LLMProviderError) {
    return error;
  }

  const status = extractStatusCode(error);
  const rawMessage = redactSecret(error?.message ?? 'Unknown Gemini API error', apiKey);
  const lower = rawMessage.toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('unauthenticated') ||
    lower.includes('permission denied')
  ) {
    return new LLMProviderError(
      'Gemini authentication failed. Verify that GEMINI_API_KEY is valid and enabled.',
      { code: 'AUTH_ERROR', provider: 'gemini', status, cause: error },
    );
  }

  if (status === 429 || lower.includes('rate limit') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return new LLMProviderError(
      'Gemini rate limit or quota exceeded. Retry after a short delay or check your quota.',
      { code: 'RATE_LIMIT', provider: 'gemini', status, cause: error },
    );
  }

  if (
    status === 503 ||
    lower.includes('service_unavailable') ||
    lower.includes('high demand')
  ) {
    return new LLMProviderError(
      `Gemini model "${model}" is temporarily unavailable (HTTP 503). Retry later or switch GEMINI_MODEL (e.g., gemini-3.5-flash-lite).`,
      { code: 'SERVICE_UNAVAILABLE', provider: 'gemini', status: status ?? 503, cause: error },
    );
  }

  if (
    status === 404 ||
    lower.includes('not found') ||
    (lower.includes('model') && (lower.includes('invalid') || lower.includes('unsupported') || lower.includes('unknown')))
  ) {
    return new LLMProviderError(
      `Gemini model "${model}" was rejected or not found. Check GEMINI_MODEL.`,
      { code: 'INVALID_MODEL', provider: 'gemini', status, cause: error },
    );
  }

  if (isTimeoutError(error)) {
    return new LLMProviderError(
      `Gemini request timed out after ${timeoutMs}ms for model "${model}". Check network connectivity or try a faster model (e.g., gemini-3.5-flash-lite).`,
      { code: 'TIMEOUT', provider: 'gemini', status, cause: error },
    );
  }

  if (isNetworkFailure(error)) {
    return new LLMProviderError(
      `Unable to reach the Gemini API due to a network error: ${rawMessage}`,
      { code: 'NETWORK_ERROR', provider: 'gemini', status, cause: error },
    );
  }

  return new LLMProviderError(`Gemini API request failed: ${rawMessage}`, {
    code: 'API_ERROR',
    provider: 'gemini',
    status,
    cause: error,
  });
}

function buildRequestOptions(timeoutMs, maxRetries) {
  return {
    timeout_ms: timeoutMs,
    retries:
      maxRetries === 0
        ? { strategy: 'none' }
        : {
            strategy: 'attempt-count-backoff',
            backoff: {
              initialInterval: 500,
              maxInterval: 2000,
              exponent: 2,
              maxElapsedTime: timeoutMs,
            },
            retryConnectionErrors: true,
            maxRetries,
          },
  };
}

/**
 * Create a Gemini LLM provider conforming to the common UpgradeGuard LLM contract.
 * Uses the official @google/genai SDK Interactions API (`client.interactions.create`)
 * with safe per-request timeout and bounded retries.
 *
 * @param {object} [options]
 * @param {string} [options.apiKey] - Overrides GEMINI_API_KEY
 * @param {string} [options.model] - Overrides GEMINI_MODEL (defaults to gemini-3.8-flash)
 * @param {number} [options.timeoutMs] - Overrides GEMINI_TIMEOUT_MS (defaults to 25000)
 * @param {number} [options.maxRetries] - Overrides GEMINI_MAX_RETRIES (defaults to 1)
 * @param {object} [options.client] - Optional pre-built client (useful for unit tests)
 */
export function createGeminiProvider(options = {}) {
  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  const model =
    (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() ||
    DEFAULT_GEMINI_MODEL;
  const timeoutMs = parsePositiveInt(
    options.timeoutMs ?? process.env.GEMINI_TIMEOUT_MS,
    DEFAULT_GEMINI_TIMEOUT_MS,
  );
  const maxRetries = parseNonNegativeInt(
    options.maxRetries ?? process.env.GEMINI_MAX_RETRIES,
    DEFAULT_GEMINI_MAX_RETRIES,
  );

  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    throw new LLMProviderError(
      'Missing or placeholder GEMINI_API_KEY. Copy .env.example to .env and set a valid GEMINI_API_KEY.',
      { code: 'MISSING_API_KEY', provider: 'gemini' },
    );
  }

  const client = options.client ?? new GoogleGenAI({ apiKey });
  const requestOptions = buildRequestOptions(timeoutMs, maxRetries);

  return createLlmProviderContract({
    name: 'gemini',
    model,
    async generateText(input) {
      let localTimer = null;
      try {
        // SDK timeout_ms applies to HTTP requests, while Promise.race also guards
        // against any stalled client operation without leaving an unref'd timer.
        const timeoutPromise = new Promise((_, reject) => {
          localTimer = setTimeout(() => {
            const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
            timeoutErr.name = 'RequestTimeoutError';
            reject(timeoutErr);
          }, timeoutMs + 2000);
          localTimer.unref?.();
        });

        const interaction = await Promise.race([
          client.interactions.create(
            {
              model,
              input,
              store: false,
            },
            requestOptions,
          ),
          timeoutPromise,
        ]);

        const outputText = interaction?.output_text;

        if (typeof outputText !== 'string' || !outputText.trim()) {
          throw new LLMProviderError(
            `Gemini model "${model}" returned an empty response.`,
            { code: 'EMPTY_RESPONSE', provider: 'gemini' },
          );
        }

        return outputText.trim();
      } catch (error) {
        throw mapGeminiError(error, { model, apiKey, timeoutMs });
      } finally {
        if (localTimer) {
          clearTimeout(localTimer);
        }
      }
    },
  });
}

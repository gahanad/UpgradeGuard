import { GoogleGenAI } from '@google/genai';
import {
  LLMProviderError,
  createLlmProviderContract,
  redactSecret,
} from './llmProvider.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

function extractStatusCode(error) {
  if (typeof error?.status === 'number') {
    return error.status;
  }
  if (typeof error?.statusCode === 'number') {
    return error.statusCode;
  }
  return null;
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
function mapGeminiError(error, { model, apiKey }) {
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
    status === 404 ||
    lower.includes('not found') ||
    (lower.includes('model') && (lower.includes('invalid') || lower.includes('unsupported') || lower.includes('unknown')))
  ) {
    return new LLMProviderError(
      `Gemini model "${model}" was rejected or not found. Check GEMINI_MODEL.`,
      { code: 'INVALID_MODEL', provider: 'gemini', status, cause: error },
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

/**
 * Create a Gemini LLM provider conforming to the common UpgradeGuard LLM contract.
 * Uses the official @google/genai SDK Interactions API (`client.interactions.create`).
 *
 * @param {object} [options]
 * @param {string} [options.apiKey] - Overrides GEMINI_API_KEY
 * @param {string} [options.model] - Overrides GEMINI_MODEL (defaults to gemini-3.8-flash)
 * @param {object} [options.client] - Optional pre-built client (useful for unit tests)
 */
export function createGeminiProvider(options = {}) {
  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  const model =
    (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() ||
    DEFAULT_GEMINI_MODEL;

  if (!apiKey) {
    throw new LLMProviderError(
      'Missing GEMINI_API_KEY. Set GEMINI_API_KEY in your environment or .env file.',
      { code: 'MISSING_API_KEY', provider: 'gemini' },
    );
  }

  const client = options.client ?? new GoogleGenAI({ apiKey });

  return createLlmProviderContract({
    name: 'gemini',
    model,
    async generateText(input) {
      try {
        const interaction = await client.interactions.create({
          model,
          input,
          store: false,
        });
        const outputText = interaction?.output_text;

        if (typeof outputText !== 'string' || !outputText.trim()) {
          throw new LLMProviderError(
            `Gemini model "${model}" returned an empty response.`,
            { code: 'EMPTY_RESPONSE', provider: 'gemini' },
          );
        }

        return outputText.trim();
      } catch (error) {
        throw mapGeminiError(error, { model, apiKey });
      }
    },
  });
}

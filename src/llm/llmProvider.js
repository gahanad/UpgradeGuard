/**
 * Provider-independent LLM interface and normalized error model.
 * Intentionally free of any vendor SDK imports so additional providers
 * (e.g., Groq) can implement the exact same contract later.
 */

export class LLMProviderError extends Error {
  /**
   * @param {string} message - Safe, human-readable error message (no secrets).
   * @param {object} [options]
   * @param {string} [options.code='API_ERROR']
   * @param {string} [options.provider='unknown']
   * @param {number|null} [options.status=null]
   * @param {unknown} [options.cause]
   */
  constructor(
    message,
    { code = 'API_ERROR', provider = 'unknown', status = null, cause } = {},
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'LLMProviderError';
    this.code = code;
    this.provider = provider;
    this.status = status;
  }
}

/**
 * Defensively strip a secret string if an upstream SDK error ever echoes it.
 */
export function redactSecret(text, secret) {
  const safeText = String(text ?? '');
  if (!secret) {
    return safeText;
  }
  return safeText.replaceAll(secret, '[REDACTED]');
}

/**
 * Validate that an object conforms to the UpgradeGuard LLM provider contract.
 */
export function assertLlmProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new TypeError('LLM provider must be an object.');
  }
  if (typeof provider.name !== 'string' || !provider.name.trim()) {
    throw new TypeError('LLM provider must define a non-empty "name" string.');
  }
  if (typeof provider.model !== 'string' || !provider.model.trim()) {
    throw new TypeError('LLM provider must define a non-empty "model" string.');
  }
  if (typeof provider.generateText !== 'function') {
    throw new TypeError('LLM provider must implement generateText(input).');
  }
  return provider;
}

/**
 * Create a frozen, contract-validated LLM provider wrapper exposing:
 *   { name, model, generateText(input): Promise<string> }
 */
export function createLlmProviderContract({ name, model, generateText }) {
  const provider = {
    name,
    model,
    async generateText(input) {
      if (typeof input !== 'string' || !input.trim()) {
        throw new LLMProviderError('Prompt input must be a non-empty string.', {
          code: 'INVALID_INPUT',
          provider: name,
        });
      }
      const result = await generateText(input);
      if (typeof result !== 'string') {
        throw new LLMProviderError(
          `Provider "${name}" returned a non-string response.`,
          { code: 'EMPTY_RESPONSE', provider: name },
        );
      }
      return result;
    },
  };

  return Object.freeze(assertLlmProvider(provider));
}

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_GEMINI_MODEL,
  createGeminiProvider,
} from '../src/llm/geminiProvider.js';
import {
  LLMProviderError,
  assertLlmProvider,
  createLlmProviderContract,
} from '../src/llm/llmProvider.js';

describe('LLM provider contract', () => {
  it('validates providers implementing name, model, and generateText(input)', async () => {
    const provider = createLlmProviderContract({
      name: 'mock',
      model: 'mock-1',
      async generateText(input) {
        return `echo: ${input}`;
      },
    });

    assert.equal(provider.name, 'mock');
    assert.equal(provider.model, 'mock-1');
    assert.equal(await provider.generateText('hello'), 'echo: hello');
    assert.equal(assertLlmProvider(provider), provider);

    assert.throws(() => assertLlmProvider(null), TypeError);
    assert.throws(() => assertLlmProvider({ name: 'x', model: 'm' }), TypeError);
  });

  it('rejects empty or non-string prompt input', async () => {
    const provider = createLlmProviderContract({
      name: 'mock',
      model: 'mock-1',
      async generateText(input) {
        return input;
      },
    });

    await assert.rejects(
      () => provider.generateText('   '),
      (err) => err instanceof LLMProviderError && err.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => provider.generateText(123),
      (err) => err instanceof LLMProviderError && err.code === 'INVALID_INPUT',
    );
  });

  it('keeps llmProvider.js completely free of Gemini SDK imports', async () => {
    const source = await fs.readFile(
      path.resolve('src/llm/llmProvider.js'),
      'utf8',
    );
    assert.doesNotMatch(source, /@google\/genai/i);
    assert.doesNotMatch(source, /gemini/i);
  });
});

describe('Gemini provider', () => {
  it('throws a clear MISSING_API_KEY error when GEMINI_API_KEY is missing or blank', () => {
    const previous = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      assert.throws(
        () => createGeminiProvider({ apiKey: '' }),
        (err) =>
          err instanceof LLMProviderError &&
          err.code === 'MISSING_API_KEY' &&
          err.provider === 'gemini',
      );
    } finally {
      if (previous !== undefined) {
        process.env.GEMINI_API_KEY = previous;
      }
    }
  });

  it('uses the default Flash model and honors model overrides via Interactions API', async () => {
    const calls = [];
    const optionsSeen = [];
    const fakeClient = {
      interactions: {
        async create(payload, reqOptions) {
          calls.push(payload);
          optionsSeen.push(reqOptions);
          return { output_text: 'Node.js is a JavaScript runtime.' };
        },
      },
    };

    const defaultProvider = createGeminiProvider({
      apiKey: 'fake-key-for-unit-test',
      timeoutMs: 12000,
      maxRetries: 1,
      client: fakeClient,
    });
    assert.equal(defaultProvider.name, 'gemini');
    assert.equal(defaultProvider.model, DEFAULT_GEMINI_MODEL);
    assert.equal(assertLlmProvider(defaultProvider), defaultProvider);

    const text = await defaultProvider.generateText('Explain Node.js.');
    assert.equal(text, 'Node.js is a JavaScript runtime.');
    assert.deepEqual(calls[0], {
      model: DEFAULT_GEMINI_MODEL,
      input: 'Explain Node.js.',
      store: false,
    });
    assert.equal(optionsSeen[0].timeout_ms, 12000);
    assert.equal(optionsSeen[0].retries.maxRetries, 1);

    const overrideProvider = createGeminiProvider({
      apiKey: 'fake-key-for-unit-test',
      model: 'gemini-3.5-flash-lite',
      client: fakeClient,
    });
    assert.equal(overrideProvider.model, 'gemini-3.5-flash-lite');
  });

  it('maps auth, rate limit, service unavailable, timeout, invalid model, network, empty response, and redacts API keys', async () => {
    const fakeKey = 'unit-test-secret-value-123';

    const scenarios = [
      {
        error: Object.assign(new Error(`Invalid key ${fakeKey}`), { status: 401 }),
        expectedCode: 'AUTH_ERROR',
      },
      {
        error: Object.assign(new Error('Resource exhausted'), { status: 429 }),
        expectedCode: 'RATE_LIMIT',
      },
      {
        error: Object.assign(new Error('high demand'), { status: 503 }),
        expectedCode: 'SERVICE_UNAVAILABLE',
      },
      {
        error: Object.assign(new Error('Request timed out'), { name: 'RequestTimeoutError' }),
        expectedCode: 'TIMEOUT',
      },
      {
        error: Object.assign(new Error('Model not found'), { status: 404 }),
        expectedCode: 'INVALID_MODEL',
      },
      {
        error: Object.assign(new Error('fetch failed'), {
          cause: { code: 'ENOTFOUND' },
        }),
        expectedCode: 'NETWORK_ERROR',
      },
      {
        error: new Error(`Unexpected failure echoing ${fakeKey}`),
        expectedCode: 'API_ERROR',
      },
    ];

    for (const scenario of scenarios) {
      const provider = createGeminiProvider({
        apiKey: fakeKey,
        client: {
          interactions: {
            async create() {
              throw scenario.error;
            },
          },
        },
      });

      await assert.rejects(
        () => provider.generateText('hi'),
        (err) => {
          assert.ok(err instanceof LLMProviderError);
          assert.equal(err.code, scenario.expectedCode);
          assert.equal(err.message.includes(fakeKey), false);
          return true;
        },
      );
    }

    const emptyProvider = createGeminiProvider({
      apiKey: fakeKey,
      client: {
        interactions: {
          async create() {
            return { output_text: '   ' };
          },
        },
      },
    });
    await assert.rejects(
      () => emptyProvider.generateText('hi'),
      (err) => err instanceof LLMProviderError && err.code === 'EMPTY_RESPONSE',
    );
  });
});

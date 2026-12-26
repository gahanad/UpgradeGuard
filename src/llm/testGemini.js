import { loadEnv } from './env.js';
import { createGeminiProvider } from './geminiProvider.js';

const TEST_PROMPT = 'Explain in one sentence what Node.js is.';

async function main() {
  loadEnv();

  let provider;
  try {
    provider = createGeminiProvider();
  } catch (error) {
    console.error(`Configuration error [${error.code ?? 'ERROR'}]: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Provider: ${provider.name}`);
  console.log(`Model:    ${provider.model}`);
  console.log(`Prompt:   ${TEST_PROMPT}`);
  console.log('');

  try {
    const response = await provider.generateText(TEST_PROMPT);
    console.log('Response:');
    console.log(response);
  } catch (error) {
    const statusSuffix = error.status ? ` (HTTP ${error.status})` : '';
    console.error(
      `Gemini connectivity test failed [${error.code ?? 'ERROR'}]${statusSuffix}: ${error.message}`,
    );
    process.exitCode = 1;
  }
}

main();

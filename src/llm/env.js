import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.resolve(__dirname, '../../.env');

/**
 * Load environment variables from the project root .env file without
 * overwriting variables already set in the process environment and
 * without logging any variable values.
 */
export function loadEnv(envPath = DEFAULT_ENV_PATH) {
  dotenv.config({
    path: envPath,
    override: false,
    quiet: true,
  });
}

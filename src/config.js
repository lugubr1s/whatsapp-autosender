import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function integer(env, name, fallback, { min = 1, max = 600000 } = {}) {
  const raw = env?.[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Параметр ${name} должен быть целым числом от ${min} до ${max}.`);
  }
  return value;
}

function cdpEndpoint(raw) {
  const value = String(raw || 'http://127.0.0.1:9222').trim();
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('CDP_URL должен быть корректным адресом, например http://127.0.0.1:9222.');
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new Error('CDP_URL должен начинаться с http://, https://, ws:// или wss://.');
  }
  return value;
}

function whatsappTarget(raw) {
  const value = String(raw || 'https://web.whatsapp.com/').trim();
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('WHATSAPP_URL должен быть корректным URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('WHATSAPP_URL должен начинаться с http:// или https://.');
  }
  return value;
}

function countryCode(raw) {
  const value = String(raw || 'RU').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(value)) {
    throw new Error('DEFAULT_COUNTRY должен состоять из двух латинских букв, например RU.');
  }
  return value;
}

export function loadConfig(env = process.env, overrides = {}) {
  const port = integer(env, 'PORT', 4310, { min: 1024, max: 65535 });
  const dataFile = env.DATA_FILE
    ? path.resolve(env.DATA_FILE)
    : path.join(ROOT_DIR, 'data', 'contacts.json');

  return {
    rootDir: ROOT_DIR,
    port,
    host: '127.0.0.1',
    cdpUrl: cdpEndpoint(env.CDP_URL),
    dataFile,
    whatsappUrl: whatsappTarget(env.WHATSAPP_URL),
    defaultCountry: countryCode(env.DEFAULT_COUNTRY),
    publicDir: path.join(ROOT_DIR, 'public'),
    pipeline: {
      python: String(env.PYTHON_COMMAND || (process.platform === 'win32' ? 'python' : 'python3')).trim(),
      parserScript: path.resolve(env.PARSER_SCRIPT || path.join(ROOT_DIR, 'parser', 'yandex_hotels.py')),
      assistantScript: path.resolve(
        env.ASSISTANT_SCRIPT || path.join(ROOT_DIR, 'parser', 'whatsapp_assistant.py'),
      ),
      messagesFile: path.resolve(env.MESSAGES_FILE || path.join(ROOT_DIR, 'messages.toml')),
      runsDir: path.resolve(env.PIPELINE_RUNS_DIR || path.join(path.dirname(dataFile), 'runs')),
      backupsDir: path.resolve(
        env.PIPELINE_BACKUPS_DIR || path.join(path.dirname(dataFile), 'backups'),
      ),
      parserTimeoutMs: integer(env, 'PARSER_TIMEOUT_MS', 600000),
      assistantTimeoutMs: integer(env, 'ASSISTANT_TIMEOUT_MS', 60000),
    },
    timeouts: {
      cdpConnectMs: integer(env, 'CDP_CONNECT_TIMEOUT_MS', 5000),
      waReadyMs: integer(env, 'WA_READY_TIMEOUT_MS', 30000),
      searchMs: integer(env, 'WA_SEARCH_TIMEOUT_MS', 12000),
      chatOpenMs: integer(env, 'WA_CHAT_OPEN_TIMEOUT_MS', 10000),
      composerMs: integer(env, 'WA_COMPOSER_TIMEOUT_MS', 5000),
      verifyMs: integer(env, 'WA_VERIFY_TIMEOUT_MS', 5000),
      newChatDrawerMs: integer(env, 'WA_NEW_CHAT_DRAWER_TIMEOUT_MS', 5000),
      newChatActionMs: integer(env, 'WA_NEW_CHAT_ACTION_TIMEOUT_MS', 5000),
      scheduleDialogMs: integer(env, 'WA_SCHEDULE_DIALOG_TIMEOUT_MS', 5000),
      scheduleActionMs: integer(env, 'WA_SCHEDULE_ACTION_TIMEOUT_MS', 5000),
      scheduleConfirmMs: integer(env, 'WA_SCHEDULE_CONFIRM_TIMEOUT_MS', 15000),
      pollMs: integer(env, 'WA_POLL_INTERVAL_MS', 120, { min: 20, max: 2000 }),
    },
    ...overrides,
  };
}

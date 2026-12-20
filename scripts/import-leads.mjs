#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContactStore, PHASE } from '../src/store.js';
import { ImportError, importLeadsFile } from '../src/importer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  console.log(`Импорт контактов из готовой HTML-страницы WhatsApp-помощника.

Использование:
  npm run import -- <готовая-страница.html> [--output <файл>] [--force]

Параметры:
  --output, -o   Куда сохранить очередь (по умолчанию data/contacts.json).
  --force, -f    Перезаписать очередь, даже если в ней уже есть прогресс.
                 Перед перезаписью создаётся резервная копия в data/backups/.
  --help, -h     Показать эту справку.

Пример:
  npm run import -- hotels_gudauta_leads.html
  npm run import -- hotels_mahachkala_leads.html --output data/mahachkala.json

Скрипт читает встроенный JSON (leads-data), берёт название, основной телефон
и готовый текст сообщения. Исходный HTML не изменяется.`);
}

function parseArgs(argv) {
  const result = { input: null, output: path.join(ROOT, 'data', 'contacts.json'), force: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--force' || arg === '-f') result.force = true;
    else if (arg === '--output' || arg === '-o') {
      const value = argv[index + 1];
      if (!value || value.startsWith('-')) throw new Error('После --output нужен путь к файлу.');
      result.output = path.resolve(value);
      index += 1;
    } else if (arg.startsWith('--output=')) {
      result.output = path.resolve(arg.slice('--output='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Неизвестный параметр: ${arg}`);
    } else if (result.input) {
      throw new Error('Укажите одну готовую HTML-страницу за запуск.');
    } else {
      result.input = path.resolve(arg);
    }
  }
  return result;
}

function hasProgress(outputPath) {
  if (!fs.existsSync(outputPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(outputPath, 'utf8').replace(/^\uFEFF/, ''));
    const contacts = Array.isArray(existing) ? existing : existing?.contacts;
    if (!Array.isArray(contacts)) return true;
    return (
      (existing.phase && existing.phase !== PHASE.IDLE) ||
      contacts.some(
        (contact) =>
          contact &&
          (contact.status !== 'pending' ||
            contact.lastAttemptAt ||
            contact.error ||
            contact.status === 'confirmed' ||
            contact.status === 'skipped'),
      )
    );
  } catch {
    return true;
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Ошибка: ${error.message}\n`);
    usage();
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    usage();
    return;
  }
  if (!options.input) {
    console.error('Ошибка: укажите готовую HTML-страницу.\n');
    usage();
    process.exitCode = 2;
    return;
  }

  let imported;
  try {
    imported = importLeadsFile(options.input);
  } catch (error) {
    if (error instanceof ImportError) {
      console.error(`Не удалось импортировать: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  if (hasProgress(options.output) && !options.force) {
    console.error(
      'В текущей очереди уже есть сохранённый прогресс. Импорт отменён, файл не изменён.\n' +
        'Чтобы заменить очередь и сохранить резервную копию, добавьте --force.',
    );
    process.exitCode = 3;
    return;
  }

  let backupPath = null;
  if (fs.existsSync(options.output)) {
    const backupDir = path.join(path.dirname(options.output), 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(backupDir, `${path.basename(options.output, '.json')}-${stamp}.json`);
    fs.copyFileSync(options.output, backupPath);
  }

  const nowIso = new Date().toISOString();
  const state = {
    version: 1,
    updatedAt: nowIso,
    phase: PHASE.IDLE,
    currentId: null,
    contacts: imported.contacts,
  };
  const store = new ContactStore(options.output);
  store.save(state);

  console.log(`Импортировано контактов: ${imported.contacts.length}`);
  console.log(`Источник: ${imported.sourceName}`);
  if (imported.meta.source) console.log(`Исходный набор: ${imported.meta.source}`);
  console.log(`Очередь сохранена: ${options.output}`);
  if (backupPath) console.log(`Резервная копия прежнего файла: ${backupPath}`);
  console.log('Статусы новых контактов: «Ожидает обработки». Запустите npm start.');
}

try {
  main();
} catch (error) {
  console.error(`Ошибка импорта: ${error.message}`);
  process.exitCode = 1;
}

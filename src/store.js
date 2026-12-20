import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AppError, ERROR_TEXT } from './errors.js';

export const STATUS = Object.freeze({
  PENDING: 'pending',
  CHAT_OPEN: 'chat_open',
  PREPARED: 'prepared',
  CONFIRMED: 'confirmed',
  SCHEDULED: 'scheduled',
  NOT_FOUND: 'not_found',
  ERROR: 'error',
  SKIPPED: 'skipped',
});

export const STATUS_LABELS = Object.freeze({
  [STATUS.PENDING]: 'Ожидает обработки',
  [STATUS.CHAT_OPEN]: 'Чат открыт',
  [STATUS.PREPARED]: 'Сообщение подготовлено',
  [STATUS.CONFIRMED]: 'Пользователь подтвердил обработку',
  [STATUS.SCHEDULED]: 'Запланировано в WhatsApp',
  [STATUS.NOT_FOUND]: 'Не найден в WhatsApp',
  [STATUS.ERROR]: 'Ошибка',
  [STATUS.SKIPPED]: 'Пропущен',
});

export const PHASE = Object.freeze({
  IDLE: 'idle',
  WORKING: 'working',
  WAITING: 'waiting_confirmation',
  PAUSED: 'paused',
  ERROR: 'error',
  COMPLETED: 'completed',
});

const VALID_PHASES = new Set(Object.values(PHASE));
const VALID_STATUSES = new Set(Object.values(STATUS));

export function isFinalStatus(status) {
  return (
    status === STATUS.CONFIRMED ||
    status === STATUS.SCHEDULED ||
    status === STATUS.NOT_FOUND ||
    status === STATUS.SKIPPED
  );
}

function normalizeError(value) {
  if (!value || typeof value !== 'object') return null;
  const code = typeof value.code === 'string' && value.code ? value.code : 'ERROR';
  const message =
    typeof value.message === 'string' && value.message
      ? value.message
      : ERROR_TEXT.UNEXPECTED_ERROR;
  return { code, message };
}

function normalizeLastAttempt(value, where) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new AppError('DATA_INVALID', `${where}: поле lastAttemptAt должно быть датой ISO или null.`);
  }
  return new Date(value).toISOString();
}

function normalizeScheduledAt(value, where) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new AppError('DATA_INVALID', `${where}: поле scheduledAt должно быть датой ISO или null.`);
  }
  return new Date(value).toISOString();
}

function normalizeContact(raw, index) {
  const where = `contacts[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('DATA_INVALID', `${where}: ожидался объект контакта.`);
  }
  for (const key of ['organization', 'phone', 'message']) {
    if (typeof raw[key] !== 'string') {
      throw new AppError('DATA_INVALID', `${where}: поле ${key} должно быть строкой.`);
    }
  }
  const status = raw.status === undefined ? STATUS.PENDING : raw.status;
  if (!VALID_STATUSES.has(status)) {
    throw new AppError('DATA_INVALID', `${where}: неизвестный статус «${status}».`);
  }
  const id =
    raw.id === undefined || raw.id === null || raw.id === ''
      ? `contact-${String(index + 1).padStart(3, '0')}`
      : String(raw.id);
  const aliases = Array.isArray(raw.aliases)
    ? [
        ...new Set(
          raw.aliases
            .filter((value) => typeof value === 'string')
            .map((value) => value.trim())
            .filter((value) => value && value !== raw.organization.trim()),
        ),
      ]
    : [];
  return {
    id,
    organization: raw.organization,
    phone: raw.phone,
    message: raw.message,
    aliases,
    status,
    lastAttemptAt: normalizeLastAttempt(raw.lastAttemptAt, where),
    scheduledAt: status === STATUS.SCHEDULED ? normalizeScheduledAt(raw.scheduledAt, where) : null,
    error:
      status === STATUS.ERROR || status === STATUS.NOT_FOUND ? normalizeError(raw.error) : null,
  };
}

function defaultErrorFor(contact) {
  if (contact.status === STATUS.NOT_FOUND) {
    return contact.error ?? {
      code: 'CONTACT_NOT_FOUND',
      message: 'Существующий чат не найден в WhatsApp. Контакт пропущен автоматически.',
    };
  }
  return (
    contact.error ?? {
      code: 'ERROR',
      message: 'Обработка контакта остановлена из-за ошибки. Нажмите «Начать», чтобы повторить.',
    }
  );
}

/**
 * Восстанавливает инварианты после перезапуска или ручного редактирования файла.
 * Прерванная на середине операция не продолжается сама: она становится на паузу.
 */
export function reconcileState(state, nowIso = new Date().toISOString()) {
  const contacts = state.contacts;
  // Совместимость с сохранёнными очередями предыдущей версии: раньше
  // «контакт не найден» останавливал очередь как ошибка. Теперь это
  // финальная отметка «Не найден в WhatsApp», и очередь идёт дальше.
  for (const contact of contacts) {
    if (contact.status === STATUS.ERROR && contact.error?.code === 'CONTACT_NOT_FOUND') {
      contact.status = STATUS.NOT_FOUND;
    }
  }
  const byId = new Map(contacts.map((contact) => [contact.id, contact]));
  const unfinished = contacts.filter((contact) => !isFinalStatus(contact.status));

  let phase = VALID_PHASES.has(state.phase) ? state.phase : PHASE.IDLE;
  let currentId = state.currentId && byId.has(state.currentId) ? state.currentId : null;

  if (phase === PHASE.WORKING) phase = PHASE.PAUSED;
  if (phase === PHASE.IDLE && contacts.length > 0 && unfinished.length === 0) {
    phase = PHASE.COMPLETED;
  }
  if (phase === PHASE.COMPLETED && unfinished.length > 0) {
    phase = PHASE.PAUSED;
    currentId = unfinished[0].id;
  }
  if (phase === PHASE.ERROR) {
    const current = currentId ? byId.get(currentId) : null;
    if (!current || current.status !== STATUS.ERROR) phase = PHASE.PAUSED;
  }
  if (phase === PHASE.WAITING) {
    const current = currentId ? byId.get(currentId) : null;
    if (!current || current.status !== STATUS.PREPARED) phase = PHASE.PAUSED;
  }

  // В покое тоже показываем первый незавершённый контакт, но не запускаем его.
  if (!currentId && unfinished.length > 0 && [PHASE.IDLE, PHASE.PAUSED, PHASE.WAITING, PHASE.ERROR].includes(phase)) {
    currentId = unfinished[0].id;
  }
  if (phase === PHASE.IDLE && currentId && isFinalStatus(byId.get(currentId).status)) {
    const next = unfinished[0];
    if (next) currentId = next.id;
  }
  if (!currentId && phase === PHASE.COMPLETED && contacts.length > 0) {
    const last = [...contacts].reverse().find((contact) => contact.status === STATUS.CONFIRMED) ??
      [...contacts].reverse().find((contact) => isFinalStatus(contact.status));
    currentId = last?.id ?? null;
  }
  if (
    (phase === PHASE.PAUSED || phase === PHASE.ERROR) &&
    currentId &&
    isFinalStatus(byId.get(currentId).status)
  ) {
    const next = unfinished[0];
    if (next) {
      currentId = next.id;
      phase = PHASE.PAUSED;
    } else {
      phase = PHASE.COMPLETED;
    }
  }
  if (phase === PHASE.IDLE && contacts.length === 0) phase = PHASE.COMPLETED;

  // Для статуса «Ошибка» всегда есть понятное описание.
  for (const contact of contacts) {
    if (contact.status === STATUS.ERROR || contact.status === STATUS.NOT_FOUND) {
      contact.error = defaultErrorFor(contact);
    }
    else {
      contact.error = null;
    }
  }

  return {
    version: 1,
    lookupVersion: 2,
    updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : nowIso,
    phase,
    currentId,
    runMode: state.runMode === 'auto' || state.runMode === 'manual' ? state.runMode : null,
    contacts,
  };
}

/**
 * Единственный источник истины: data/contacts.json.
 * Запись атомарная (временный файл в той же папке + rename), без cookies и паролей.
 */
export class ContactStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
  }

  load(nowIso = new Date().toISOString()) {
    let rawText;
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new AppError(
          'DATA_NOT_FOUND',
          `Файл данных не найден: ${this.filePath}. Восстановите его из резервной копии или создайте заново.`,
          { status: 500, cause: error },
        );
      }
      throw new AppError('DATA_UNREADABLE', `Не удалось прочитать файл данных: ${this.filePath}`, {
        status: 500,
        cause: error,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new AppError(
        'DATA_INVALID',
        `Файл данных повреждён: ${this.filePath}. Исправьте JSON вручную; исходный файл не изменялся.`,
        { status: 500, cause: error },
      );
    }

    const rawState = Array.isArray(parsed) ? { contacts: parsed } : parsed;
    if (!rawState || typeof rawState !== 'object' || !Array.isArray(rawState.contacts)) {
      throw new AppError(
        'DATA_INVALID',
        `Файл данных должен содержать массив contacts: ${this.filePath}`,
        { status: 500 },
      );
    }

    const contacts = rawState.contacts.map(normalizeContact);
    const ids = new Set();
    for (const contact of contacts) {
      if (!contact.id.trim()) {
        throw new AppError('DATA_INVALID', 'Идентификатор контакта не может быть пустым.');
      }
      if (ids.has(contact.id)) {
        throw new AppError('DATA_INVALID', `Повторяющийся id контакта: «${contact.id}».`);
      }
      ids.add(contact.id);
    }

    // Версия 2 поиска: сначала открывается «Новый чат» и номер вводится в его
    // поле. Старые отметки not_found, полученные обычным поиском по чатам,
    // возвращаем в очередь, чтобы повторить попытку новым способом.
    if (rawState.lookupVersion !== 2) {
      for (const contact of contacts) {
        if (contact.status === STATUS.NOT_FOUND) {
          contact.status = STATUS.PENDING;
          contact.error = null;
          contact.scheduledAt = null;
        }
      }
    }

    const state = reconcileState(
      {
        version: 1,
        lookupVersion: 2,
        updatedAt: rawState.updatedAt,
        phase: rawState.phase ?? PHASE.IDLE,
        currentId: rawState.currentId ?? null,
        runMode: rawState.runMode ?? null,
        contacts,
      },
      nowIso,
    );

    // Нормализованный файл сохраняет совместимость со структурой проекта.
    this.save(state);
    return state;
  }

  save(state) {
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    const dir = path.dirname(this.filePath);
    const tempPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    );
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tempPath, serialized, 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Исходный файл не трогаем.
      }
      throw new AppError('STORAGE_ERROR', ERROR_TEXT.STORAGE_ERROR, {
        status: 500,
        cause: error,
      });
    }
  }
}

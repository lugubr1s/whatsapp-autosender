import { AppError, CancelledError, ERROR_TEXT } from './errors.js';
import {
  PHASE,
  STATUS,
  isFinalStatus,
} from './store.js';

function userError(error, logger) {
  if (error instanceof AppError) {
    return { code: error.code || 'ERROR', message: error.message || ERROR_TEXT.UNEXPECTED_ERROR };
  }
  logger?.error?.('[queue] Непредвиденная ошибка обработки контакта:', error);
  return { code: 'UNEXPECTED_ERROR', message: ERROR_TEXT.UNEXPECTED_ERROR };
}

/**
 * Очередь с явными переходами. Любая ошибка или остановка прекращает попытку:
 * следующий контакт выбирается только по явной команде confirm/skip.
 */
export class QueueController {
  constructor({ store, worker, now = () => new Date(), logger = console }) {
    this.store = store;
    this.worker = worker;
    this.now = now;
    this.logger = logger;
    this.state = this.store.load(this.now().toISOString());
    this.attempt = null;
    this.stage = null;
    this.pendingAutoNext = null;
    this.pendingManualNext = null;
    this.sequence = 0;
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify() {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.logger?.error?.('[queue] Ошибка подписчика состояния:', error);
      }
    }
  }

  /**
   * Перечитывает активный файл очереди без остановки Chrome и без запуска
   * обработки. Используется конвейером парсера после атомарной замены файла.
   */
  reloadQueue() {
    if (this.attempt) {
      throw new AppError(
        'ALREADY_WORKING',
        'Нельзя заменить очередь во время обработки контакта. Остановите текущую обработку и повторите.',
        { status: 409 },
      );
    }
    const nextState = this.store.load(this.#nowIso());
    this.state = nextState;
    this.pendingAutoNext = null;
    this.pendingManualNext = null;
    this.stage = null;
    this.logger?.info?.(`[queue] Загружена новая очередь: ${this.store.filePath}`);
    this.notify();
    return this.getSnapshot();
  }

  effectivePhase() {
    if (this.attempt?.cancelled && this.state.phase === PHASE.PAUSED) return 'stopping';
    return this.state.phase;
  }

  getSnapshot() {
    return {
      version: this.state.version,
      updatedAt: this.state.updatedAt,
      phase: this.effectivePhase(),
      stage: this.stage,
      mode: this.state.runMode,
      currentId: this.state.currentId,
      contacts: structuredClone(this.state.contacts),
      bridge: this.worker.getBridgeStatus?.() ?? { status: 'unknown', message: null },
    };
  }

  #nowIso() {
    return this.now().toISOString();
  }

  #commit(mutator) {
    const next = structuredClone(this.state);
    mutator(next);
    next.version = 1;
    next.updatedAt = this.#nowIso();
    this.store.save(next);
    this.state = next;
  }

  #contact(state, id) {
    return state.contacts.find((contact) => contact.id === id) ?? null;
  }

  #current(state = this.state) {
    return state.currentId ? this.#contact(state, state.currentId) : null;
  }

  #isActive(attempt) {
    return (
      this.attempt === attempt &&
      !attempt.cancelled &&
      !attempt.abort.signal.aborted &&
      this.state.phase === PHASE.WORKING
    );
  }

  #assertActive(attempt) {
    if (!this.#isActive(attempt)) throw new CancelledError();
  }

  #hooks(attempt) {
    return {
      signal: attempt.abort.signal,
      runMode: attempt.runMode,
      assertActive: () => this.#assertActive(attempt),
      beginCommit: () => {
        this.#assertActive(attempt);
        attempt.commitStarted = true;
      },
      stage: (stage) => {
        if (!this.#isActive(attempt)) return;
        this.stage = typeof stage === 'string' ? stage : null;
        this.notify();
      },
      chatOpened: () => {
        this.#assertActive(attempt);
        this.#commit((next) => {
          const contact = this.#contact(next, attempt.contactId);
          contact.status = STATUS.CHAT_OPEN;
          contact.error = null;
        });
        this.notify();
      },
    };
  }

  #recordFailure(attempt, info) {
    const apply = (next) => {
      const contact = this.#contact(next, attempt.contactId);
      contact.status = STATUS.ERROR;
      contact.error = info;
      if (!contact.lastAttemptAt) contact.lastAttemptAt = this.#nowIso();
      next.phase = PHASE.ERROR;
    };
    try {
      this.#commit(apply);
    } catch (storageError) {
      // Если диск недоступен, интерфейс всё равно должен остановиться и объяснить причину.
      this.logger?.error?.('[queue] Не удалось сохранить ошибку на диск:', storageError);
      const fallback = structuredClone(this.state);
      apply(fallback);
      this.state = fallback;
    }
  }

  async #runAttempt(contactId, runMode = 'manual') {
    const attempt = {
      id: ++this.sequence,
      contactId,
      runMode,
      cancelled: false,
      commitStarted: false,
      stopAfter: false,
      abort: new AbortController(),
    };
    this.attempt = attempt;
    this.stage = 'connecting';

    try {
      this.#assertActive(attempt);
      const contact = this.#contact(this.state, contactId);
      const startedAt = this.#nowIso();
      this.#commit((next) => {
        const target = this.#contact(next, contactId);
        target.status = STATUS.PENDING;
        target.error = null;
        target.scheduledAt = null;
        target.lastAttemptAt = startedAt;
      });
      this.notify();

      this.logger?.info?.(
        runMode === 'auto'
          ? `[queue] Автоотправка: начинаем контакт ${contactId}.`
          : `[queue] Начата подготовка контакта ${contactId}.`,
      );
      await this.worker.prepare(structuredClone(contact), this.#hooks(attempt));
      this.#assertActive(attempt);

      if (runMode === 'auto') {
        this.pendingManualNext = null;
        const scheduledAt = this.#nowIso();
        let nextAutoId = null;
        this.#commit((next) => {
          const target = this.#contact(next, contactId);
          target.status = STATUS.SCHEDULED;
          target.scheduledAt = scheduledAt;
          target.error = null;
          const nextContact = next.contacts.find(
            (item) => item.id !== contactId && !isFinalStatus(item.status),
          );
          if (nextContact) {
            next.currentId = nextContact.id;
            if (attempt.stopAfter) {
              next.phase = PHASE.PAUSED;
            } else {
              next.phase = PHASE.WORKING;
              nextAutoId = nextContact.id;
            }
          } else {
            next.phase = PHASE.COMPLETED;
          }
        });
        this.pendingAutoNext = nextAutoId;
        this.stage = null;
        this.logger?.info?.(
          nextAutoId
            ? `[queue] ${contactId} запланирован в WhatsApp; следующий — ${nextAutoId}.`
            : `[queue] ${contactId} запланирован в WhatsApp; очередь завершена или остановлена после него.`,
        );
      } else {
        this.pendingAutoNext = null;
        this.pendingManualNext = null;
        this.#commit((next) => {
          const target = this.#contact(next, contactId);
          target.status = STATUS.PREPARED;
          target.scheduledAt = null;
          target.error = null;
          next.phase = PHASE.WAITING;
        });
        this.stage = null;
        this.logger?.info?.(`[queue] Текст подготовлен для ${contactId}; ожидается пользователь.`);
      }
      this.notify();
    } catch (error) {
      if (attempt.cancelled || error instanceof CancelledError || !this.#isActive(attempt)) {
        this.pendingAutoNext = null;
        this.pendingManualNext = null;
        this.logger?.info?.(`[queue] Попытка ${contactId} остановлена пользователем.`);
      } else if (error instanceof AppError && error.code === 'CONTACT_NOT_FOUND') {
        this.pendingAutoNext = null;
        this.pendingManualNext = null;
        const info = userError(error, this.logger);
        let nextId = null;
        this.#commit((next) => {
          const target = this.#contact(next, contactId);
          target.status = STATUS.NOT_FOUND;
          target.error = info;
          target.scheduledAt = null;
          if (!target.lastAttemptAt) target.lastAttemptAt = this.#nowIso();
          const nextContact = next.contacts.find(
            (item) => item.id !== contactId && !isFinalStatus(item.status),
          );
          if (nextContact) {
            next.currentId = nextContact.id;
            if (runMode === 'auto' && attempt.stopAfter) {
              next.phase = PHASE.PAUSED;
            } else {
              next.phase = PHASE.WORKING;
              nextId = nextContact.id;
            }
          } else {
            next.phase = PHASE.COMPLETED;
          }
        });
        if (runMode === 'auto') this.pendingAutoNext = nextId;
        else this.pendingManualNext = nextId;
        this.stage = null;
        this.logger?.info?.(
          nextId
            ? `[queue] Контакт ${contactId} не найден в WhatsApp и отмечен в таблице; переходим к ${nextId}.`
            : `[queue] Контакт ${contactId} не найден в WhatsApp и отмечен в таблице; очередь завершена.`,
        );
        this.notify();
      } else {
        this.pendingAutoNext = null;
        this.pendingManualNext = null;
        const info = userError(error, this.logger);
        this.logger?.warn?.(`[queue] Контакт ${contactId} остановлен с ошибкой ${info.code}.`);
        this.#recordFailure(attempt, info);
        this.notify();
      }
    } finally {
      if (this.attempt === attempt) {
        this.attempt = null;
        this.stage = null;
        if (attempt.cancelled && this.state.phase === PHASE.PAUSED) {
          this.notify();
        }
      }
    }
    return this.getSnapshot();
  }

  async #runAutoSequence(firstContactId) {
    let nextId = firstContactId;
    if (nextId) {
      await this.#runAttempt(nextId, 'auto');
    }
    while (
      this.pendingAutoNext &&
      this.state.phase === PHASE.WORKING &&
      this.state.runMode === 'auto'
    ) {
      nextId = this.pendingAutoNext;
      this.pendingAutoNext = null;
      await this.#runAttempt(nextId, 'auto');
    }
    this.pendingAutoNext = null;
    return this.getSnapshot();
  }

  async #runManualSequence(firstContactId) {
    let nextId = firstContactId;
    if (nextId) {
      await this.#runAttempt(nextId, 'manual');
    }
    while (
      this.pendingManualNext &&
      this.state.phase === PHASE.WORKING &&
      this.state.runMode === 'manual'
    ) {
      nextId = this.pendingManualNext;
      this.pendingManualNext = null;
      await this.#runAttempt(nextId, 'manual');
    }
    this.pendingManualNext = null;
    return this.getSnapshot();
  }

  async start() {
    if (this.attempt) {
      if (this.attempt.cancelled) {
        throw new AppError('STOPPING', 'Остановка ещё завершается. Дождитесь её окончания.', {
          status: 409,
        });
      }
      throw new AppError('ALREADY_WORKING', 'Обработка уже идёт.', { status: 409 });
    }
    if (this.state.phase === PHASE.WAITING) {
      throw new AppError(
        'CONFIRMATION_REQUIRED',
        'Сообщение уже подготовлено. Нажмите «Подтвердить и перейти дальше» или «Остановить».',
        { status: 409 },
      );
    }

    const unfinished = this.state.contacts.filter((contact) => !isFinalStatus(contact.status));
    if (unfinished.length === 0) {
      if (this.state.phase !== PHASE.COMPLETED) {
        this.#commit((next) => {
          next.phase = PHASE.COMPLETED;
        });
        this.notify();
      }
      return this.getSnapshot();
    }

    const current = this.#current();
    const target = current && !isFinalStatus(current.status) ? current : unfinished[0];

    // После «Остановить» уже подготовленный текст не вставляется повторно.
    if (target.status === STATUS.PREPARED) {
      this.pendingAutoNext = null;
      this.pendingManualNext = null;
      this.#commit((next) => {
        next.currentId = target.id;
        next.phase = PHASE.WAITING;
        next.runMode = 'manual';
      });
      this.notify();
      return this.getSnapshot();
    }

    this.pendingAutoNext = null;
    this.pendingManualNext = null;
    this.#commit((next) => {
      next.currentId = target.id;
      next.phase = PHASE.WORKING;
      next.runMode = 'manual';
    });
    return this.#runManualSequence(target.id);
  }

  /**
   * Полностью автоматический проход по оставшимся контактам.
   * Для каждого сообщения создаётся штатное запланированное отправление
   * WhatsApp; после успешного планирования очередь сама идёт к следующему.
   */
  async startAuto() {
    if (this.attempt) {
      if (this.attempt.cancelled) {
        throw new AppError('STOPPING', 'Остановка ещё завершается. Дождитесь её окончания.', {
          status: 409,
        });
      }
      throw new AppError('ALREADY_WORKING', 'Обработка уже идёт.', { status: 409 });
    }

    const unfinished = this.state.contacts.filter((contact) => !isFinalStatus(contact.status));
    if (unfinished.length === 0) {
      if (this.state.phase !== PHASE.COMPLETED) {
        this.#commit((next) => {
          next.phase = PHASE.COMPLETED;
        });
        this.notify();
      }
      return this.getSnapshot();
    }

    const current = this.#current();
    const target = current && !isFinalStatus(current.status) ? current : unfinished[0];
    this.pendingAutoNext = null;
    this.pendingManualNext = null;
    this.#commit((next) => {
      next.currentId = target.id;
      next.phase = PHASE.WORKING;
      next.runMode = 'auto';
    });
    this.logger?.info?.(`[queue] Включена автоотправка через планирование WhatsApp; первый — ${target.id}.`);
    return this.#runAutoSequence(target.id);
  }

  async confirm(contactId) {
    if (this.attempt) {
      throw new AppError('ALREADY_WORKING', 'Сначала дождитесь окончания текущей операции.', {
        status: 409,
      });
    }
    if (this.state.phase !== PHASE.WAITING) {
      throw new AppError('INVALID_STATE', 'Подтверждение сейчас недоступно: сообщение не ожидает подтверждения.', {
        status: 409,
      });
    }
    const current = this.#current();
    if (!current) {
      throw new AppError('INVALID_STATE', 'Текущий контакт не выбран.', { status: 409 });
    }
    if (typeof contactId !== 'string' || contactId !== current.id) {
      throw new AppError('STALE_ACTION', 'Текущий контакт уже изменился. Обновите страницу.', {
        status: 409,
      });
    }
    if (current.status !== STATUS.PREPARED) {
      throw new AppError('INVALID_STATE', 'Текущее сообщение не находится в статусе «Сообщение подготовлено».', {
        status: 409,
      });
    }

    const next = this.state.contacts.find(
      (contact) => contact.id !== current.id && !isFinalStatus(contact.status),
    );
    this.#commit((draft) => {
      const target = this.#contact(draft, current.id);
      target.status = STATUS.CONFIRMED;
      target.error = null;
      if (next) {
        draft.currentId = next.id;
        draft.phase = PHASE.WORKING;
      } else {
        draft.phase = PHASE.COMPLETED;
      }
      draft.runMode = 'manual';
    });
    this.stage = next ? 'connecting' : null;
    this.logger?.info?.(
      next
        ? `[queue] Пользователь подтвердил ${current.id}; следующий — ${next.id}.`
        : `[queue] Пользователь подтвердил ${current.id}; очередь завершена.`,
    );
    this.notify();
    if (!next) return this.getSnapshot();
    return this.#runManualSequence(next.id);
  }

  async skip(contactId) {
    if (this.attempt) {
      throw new AppError('ALREADY_WORKING', 'Нельзя пропустить контакт во время его обработки.', {
        status: 409,
      });
    }
    if (![PHASE.WAITING, PHASE.ERROR, PHASE.PAUSED].includes(this.state.phase)) {
      throw new AppError('INVALID_STATE', 'Сейчас нечего пропускать.', { status: 409 });
    }
    const current = this.#current();
    if (!current) {
      throw new AppError('INVALID_STATE', 'Текущий контакт не выбран.', { status: 409 });
    }
    if (typeof contactId !== 'string' || contactId !== current.id) {
      throw new AppError('STALE_ACTION', 'Текущий контакт уже изменился. Обновите страницу.', {
        status: 409,
      });
    }
    if (isFinalStatus(current.status)) {
      throw new AppError('INVALID_STATE', 'Этот контакт уже завершён и не будет обработан повторно.', {
        status: 409,
      });
    }

    const runMode = this.state.runMode === 'auto' ? 'auto' : 'manual';
    const next = this.state.contacts.find(
      (contact) => contact.id !== current.id && !isFinalStatus(contact.status),
    );
    this.#commit((draft) => {
      const target = this.#contact(draft, current.id);
      target.status = STATUS.SKIPPED;
      target.error = null;
      if (next) {
        draft.currentId = next.id;
        draft.phase = PHASE.WORKING;
      } else {
        draft.phase = PHASE.COMPLETED;
      }
      draft.runMode = runMode;
    });
    this.stage = next ? 'connecting' : null;
    this.logger?.info?.(
      next
        ? `[queue] Пользователь пропустил ${current.id}; следующий — ${next.id}.`
        : `[queue] Пользователь пропустил ${current.id}; очередь завершена.`,
    );
    this.notify();
    if (!next) return this.getSnapshot();
    if (runMode === 'auto') return this.#runAutoSequence(next.id);
    return this.#runManualSequence(next.id);
  }

  async stop() {
    if (this.attempt) {
      if (this.attempt.cancelled) return this.getSnapshot();
      if (this.attempt.commitStarted) {
        if (!this.attempt.stopAfter) {
          this.attempt.stopAfter = true;
          this.logger?.info?.(
            `[queue] Остановка после завершения планирования ${this.attempt.contactId}; следующий контакт не откроется.`,
          );
        }
        return this.getSnapshot();
      }
      this.attempt.cancelled = true;
      this.attempt.abort.abort();
      this.pendingAutoNext = null;
      this.pendingManualNext = null;
      this.stage = null;
      if (this.state.phase === PHASE.WORKING) {
        this.#commit((next) => {
          next.phase = PHASE.PAUSED;
        });
      }
      this.logger?.info?.(`[queue] Получена команда «Остановить» для ${this.attempt.contactId}.`);
      this.notify();
      return this.getSnapshot();
    }
    if (this.state.phase === PHASE.WAITING) {
      this.#commit((next) => {
        next.phase = PHASE.PAUSED;
      });
      this.logger?.info?.('[queue] Ожидание подтверждения приостановлено пользователем.');
      this.notify();
    }
    return this.getSnapshot();
  }
}

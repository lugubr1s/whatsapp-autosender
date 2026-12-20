import { randomBytes } from 'node:crypto';
import { AppError, CancelledError, ERROR_TEXT } from '../errors.js';
import { normalizePhone } from '../phone.js';
import {
  draftsEqual,
  isDraftEmpty,
  normalizeTitle,
  waProbe,
} from './probe.js';

const TRANSIENT_PAGE_ERROR =
  /Execution context was destroyed|Cannot find context with specified id|Frame was detached|Cannot find frame|navigat/i;
const FOREGROUND_GUARD_KEY = '__draftSenderForegroundGuard_v1';

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(1, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function seconds(ms) {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Управляет только вкладкой WhatsApp Web: ищет существующий чат, сверяет
 * заголовок и вставляет текст. Ни клавиша Enter, ни кнопка отправки здесь не используются.
 */
export class WhatsAppWorker {
  constructor({ session, timeouts, defaultCountry, logger = console }) {
    this.session = session;
    this.timeouts = timeouts;
    this.defaultCountry = defaultCountry;
    this.logger = logger;
  }

  getBridgeStatus() {
    return this.session.getBridgeStatus();
  }

  async prepare(contact, hooks) {
    const organization = contact.organization.trim();
    if (!organization) {
      throw new AppError('INVALID_ORGANIZATION', ERROR_TEXT.INVALID_ORGANIZATION);
    }
    const phone = normalizePhone(contact.phone, { defaultCountry: this.defaultCountry });
    if (contact.message.trim() === '') {
      throw new AppError('EMPTY_MESSAGE', ERROR_TEXT.EMPTY_MESSAGE);
    }

    const names = [
      ...new Set(
        [organization, ...(Array.isArray(contact.aliases) ? contact.aliases : [])]
          .map((value) => normalizeTitle(value))
          .filter(Boolean),
      ),
    ];
    const expected = {
      organization,
      names,
      phoneDigits: phone.digits,
    };
    const token = randomBytes(8).toString('hex');
    let page = null;

    try {
      hooks.assertActive();
      page = await this.session.findWhatsAppPage();
      hooks.assertActive();
      await this.#bringToFront(page, token, hooks);

      hooks.stage('waiting_whatsapp');
      await this.#waitReady(page, token, hooks);

      await this.#openNewChatAndSearch(page, phone.digits, token, hooks);
      const chosen = await this.#waitForChat(page, token, expected, hooks);

      hooks.stage('opening_chat');
      hooks.assertActive();
      await this.#ensureForeground(page, token, hooks);
      const row = page.locator(`[data-sender-probe="${chosen.marker}"]`).first();
      try {
        await row.click({ timeout: this.timeouts.chatOpenMs });
      } catch (error) {
        if (error instanceof AppError || error instanceof CancelledError) throw error;
        this.#assertTransport(page);
        if (hooks.signal.aborted) throw new CancelledError();
        throw new AppError(
          'CHAT_NOT_OPENED',
          ERROR_TEXT.CHAT_NOT_OPENED(organization, seconds(this.timeouts.chatOpenMs)),
          { cause: error },
        );
      }
      await this.#ensureForeground(page, token, hooks);

      hooks.stage('checking_chat');
      const opened = await this.#waitForChatOpen(page, token, expected, hooks);
      hooks.chatOpened({ headerTitle: opened.headerTitle });

      hooks.stage('checking_input');
      hooks.assertActive();
      await this.#ensureForeground(page, token, hooks);
      let current = await this.#readMain(page, token, expected, hooks);

      if (isDraftEmpty(current.composerText)) {
        hooks.stage('filling');
        hooks.assertActive();
        await this.#ensureForeground(page, token, hooks);
        const composer = page.locator(`[data-sender-probe="composer-${token}"]`).first();
        try {
          // fill() только вставляет текст в contenteditable. Enter и Send не используются.
          await composer.fill(contact.message, { timeout: this.timeouts.composerMs });
        } catch (error) {
          if (error instanceof AppError || error instanceof CancelledError) throw error;
          this.#assertTransport(page);
          if (hooks.signal.aborted) throw new CancelledError();
          throw new AppError('FILL_FAILED', ERROR_TEXT.FILL_FAILED, { cause: error });
        }
        await this.#ensureForeground(page, token, hooks);

        hooks.stage('verifying');
        const verified = await this.#waitForDraft(page, token, expected, contact.message, hooks);
        if (!verified) throw new AppError('FILL_FAILED', ERROR_TEXT.FILL_FAILED);
      } else if (draftsEqual(current.composerText, contact.message)) {
        // Повтор после перезапуска: наш текст уже в поле, ничего не вставляем повторно.
        this.logger.info?.('[wa] Подготовленный текст уже находится в поле ввода.');
      } else {
        throw new AppError('DRAFT_CONFLICT', ERROR_TEXT.DRAFT_CONFLICT);
      }

      hooks.assertActive();
      await this.#ensureForeground(page, token, hooks);
      current = await this.#readMain(page, token, expected, hooks);
      if (!draftsEqual(current.composerText, contact.message)) {
        throw new AppError('FILL_FAILED', ERROR_TEXT.FILL_FAILED);
      }
      if (hooks.runMode === 'auto') {
        await this.#scheduleMessage(page, token, hooks);
      }
      return {
        organization,
        headerTitle: current.headerTitle,
        scheduled: hooks.runMode === 'auto',
      };
    } catch (error) {
      if (hooks.signal.aborted || error instanceof CancelledError) {
        throw new CancelledError();
      }
      if (error instanceof AppError) throw error;
      this.#assertTransport(page);
      if (isDisconnectError(error)) {
        throw new AppError('CHROME_DISCONNECTED', ERROR_TEXT.CHROME_DISCONNECTED, { cause: error });
      }
      if (page?.isClosed()) {
        throw new AppError('WA_TAB_CLOSED', ERROR_TEXT.WA_TAB_CLOSED, { cause: error });
      }
      this.logger.warn?.(`[wa] Сбой операции во вкладке WhatsApp: ${error?.message || error}`);
      throw new AppError('WA_OPERATION_FAILED', ERROR_TEXT.WA_OPERATION_FAILED, { cause: error });
    }
  }

  #assertTransport(page) {
    if (!this.session.isConnected()) {
      throw new AppError('CHROME_DISCONNECTED', ERROR_TEXT.CHROME_DISCONNECTED);
    }
    if (page?.isClosed()) {
      throw new AppError('WA_TAB_CLOSED', ERROR_TEXT.WA_TAB_CLOSED);
    }
  }

  #tabSwitchedError() {
    return new AppError('TAB_SWITCHED', ERROR_TEXT.TAB_SWITCHED);
  }

  async #bringToFront(page, token, hooks) {
    hooks.assertActive();
    this.#assertTransport(page);
    await page.bringToFront();
    const deadline = Date.now() + Math.min(3000, Math.max(500, this.timeouts.pollMs * 20));
    let guardInstalled = false;
    for (;;) {
      hooks.assertActive();
      this.#assertTransport(page);
      try {
        const state = await page.evaluate(() => document.visibilityState);
        if (state === 'visible') {
          await page.evaluate(
            ({ key, token: guardToken }) => {
              const previous = window[key];
              if (previous && typeof previous.cleanup === 'function') previous.cleanup();
              const guard = {
                token: guardToken,
                armed: false,
                blurred: false,
                blurredAt: null,
                lastBlurAt: 0,
                cleanup: null,
              };
              const markBlur = () => {
                guard.lastBlurAt = Date.now();
                if (guard.armed && !guard.blurred) {
                  guard.blurred = true;
                  guard.blurredAt = guard.lastBlurAt;
                }
              };
              const onBlur = () => markBlur();
              const onVisibility = () => {
                if (document.visibilityState !== 'visible') markBlur();
              };
              // Только blur самого окна. Фаза захвата ловила бы перевод фокуса
              // между input и кнопками внутри страницы.
              window.addEventListener('blur', onBlur);
              document.addEventListener('visibilitychange', onVisibility);
              guard.cleanup = () => {
                window.removeEventListener('blur', onBlur);
                document.removeEventListener('visibilitychange', onVisibility);
              };
              Object.defineProperty(window, key, {
                value: guard,
                configurable: true,
                writable: true,
              });
            },
            { key: FOREGROUND_GUARD_KEY, token },
          );
          guardInstalled = true;
          break;
        }
      } catch (error) {
        this.#assertTransport(page);
        if (!isTransientPageError(error)) throw error;
      }
      if (Date.now() >= deadline) throw this.#tabSwitchedError();
      await abortableSleep(this.timeouts.pollMs, hooks.signal);
    }
    if (!guardInstalled) throw this.#tabSwitchedError();

    // Playwright может на мгновение переключить фокус при самом bringToFront.
    // Ждём короткое окно без служебных blur-событий и только потом «взводим»
    // сторож. После взведения любой уход фокуса означает переключение вкладки.
    if (this.timeouts.pollMs <= 0) return;
    let quietSince = Date.now();
    const armDeadline = Date.now() + Math.max(900, this.timeouts.pollMs * 16);
    for (;;) {
      hooks.assertActive();
      this.#assertTransport(page);
      const armed = await page.evaluate(
        ({ key, token: guardToken, since }) => {
          const guard = window[key];
          if (!guard || guard.token !== guardToken) return { installed: false, armed: false };
          if (guard.lastBlurAt > since) {
            return { installed: true, armed: false, unstable: true, lastBlurAt: guard.lastBlurAt };
          }
          guard.armed = true;
          return { installed: true, armed: true };
        },
        { key: FOREGROUND_GUARD_KEY, token, since: quietSince },
      );
      if (!armed.installed) {
        throw new AppError('WA_OPERATION_FAILED', ERROR_TEXT.WA_OPERATION_FAILED);
      }
      if (armed.armed) {
        hooks.assertActive();
        return;
      }
      if (armed.unstable) quietSince = Date.now();
      if (Date.now() >= armDeadline) {
        // Если служебные события не прекращаются, не продолжаем вслепую.
        throw this.#tabSwitchedError();
      }
      await abortableSleep(Math.min(this.timeouts.pollMs, 60), hooks.signal);
    }
  }

  async #foregroundState(page, token) {
    return page.evaluate(
      ({ key, token: guardToken }) => {
        const guard = window[key];
        return {
          installed: Boolean(guard && guard.token === guardToken),
          blurred: Boolean(guard?.blurred),
          armed: Boolean(guard?.armed),
          visibility: document.visibilityState,
        };
      },
      { key: FOREGROUND_GUARD_KEY, token },
    );
  }

  async #ensureForeground(page, token, hooks) {
    hooks.assertActive();
    this.#assertTransport(page);
    const state = await this.#foregroundState(page, token);
    if (state.blurred || state.visibility !== 'visible') throw this.#tabSwitchedError();
    if (!state.installed) {
      throw new AppError('WA_OPERATION_FAILED', ERROR_TEXT.WA_OPERATION_FAILED);
    }
    hooks.assertActive();
    this.#assertTransport(page);
  }

  async #pollUntil(page, token, hooks, timeoutMs, probe) {
    const deadline = Date.now() + timeoutMs;
    let last;
    for (;;) {
      hooks.assertActive();
      this.#assertTransport(page);
      try {
        const foreground = await this.#foregroundState(page, token);
        if (foreground.blurred || foreground.visibility !== 'visible') throw this.#tabSwitchedError();
        if (!foreground.installed) {
          throw new AppError('WA_OPERATION_FAILED', ERROR_TEXT.WA_OPERATION_FAILED);
        }
        const outcome = await probe();
        if (outcome?.last !== undefined) last = outcome.last;
        if (outcome?.done) return { done: true, value: outcome.value, last };
      } catch (error) {
        if (error instanceof AppError || error instanceof CancelledError) throw error;
        this.#assertTransport(page);
        if (!isTransientPageError(error)) throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { done: false, value: null, last };
      await abortableSleep(Math.min(this.timeouts.pollMs, remaining), hooks.signal);
    }
  }

  async #waitReady(page, token, hooks) {
    let qrSeen = 0;
    const result = await this.#pollUntil(page, token, hooks, this.timeouts.waReadyMs, async () => {
      const info = await page.evaluate(waProbe, { action: 'ready' });
      if (info.ready) return { done: true, value: info, last: info };
      qrSeen = info.qr ? qrSeen + 1 : 0;
      if (qrSeen >= 2) return { done: true, value: { unauthorized: true }, last: info };
      return { done: false, last: info };
    });

    if (!result.done) {
      this.logger.warn?.('[wa] Экран чатов не появился до истечения таймаута ожидания.');
      throw new AppError(
        'WA_NOT_READY',
        ERROR_TEXT.WA_NOT_READY(seconds(this.timeouts.waReadyMs)),
      );
    }
    if (result.value.unauthorized) {
      throw new AppError('WA_NOT_AUTHORIZED', ERROR_TEXT.WA_NOT_AUTHORIZED);
    }
  }

  async #waitNewChatDrawer(page, token, hooks) {
    const result = await this.#pollUntil(
      page,
      token,
      hooks,
      this.timeouts.newChatDrawerMs,
      async () => {
        const info = await page.evaluate(waProbe, { action: 'newChatSearch', token });
        return { done: Boolean(info.open && info.inputFound), value: info, last: info };
      },
    );
    if (!result.done) {
      throw new AppError('NEW_CHAT_NOT_FOUND', ERROR_TEXT.NEW_CHAT_NOT_FOUND);
    }
    return result.value;
  }

  /**
   * Сначала открываем штатное окно «Новый чат» (кнопка New chat / Ctrl+Alt+N),
   * и только потом вбиваем номер в его поле поиска. Это позволяет найти и
   * существующий чат, и номер, которого ещё нет в списке контактов.
   */
  async #openNewChatAndSearch(page, digits, token, hooks) {
    let drawer;
    try {
      drawer = await page.evaluate(waProbe, { action: 'newChatSearch', token });
    } catch (error) {
      this.#assertTransport(page);
      if (!isTransientPageError(error)) throw error;
      drawer = { open: false, inputFound: false };
    }

    if (!drawer?.open || !drawer?.inputFound) {
      hooks.stage('opening_new_chat');
      hooks.assertActive();
      await this.#ensureForeground(page, token, hooks);
      let triggerInfo;
      try {
        triggerInfo = await page.evaluate(waProbe, { action: 'newChatTrigger', token });
      } catch (error) {
        this.#assertTransport(page);
        if (!isTransientPageError(error)) throw error;
        triggerInfo = { found: false };
      }
      if (!triggerInfo?.found) {
        throw new AppError('NEW_CHAT_NOT_FOUND', ERROR_TEXT.NEW_CHAT_NOT_FOUND);
      }
      const trigger = page.locator(`[data-sender-probe="new-chat-trigger-${token}"]`).first();
      try {
        await trigger.click({ timeout: this.timeouts.newChatActionMs });
      } catch (error) {
        if (error instanceof AppError || error instanceof CancelledError) throw error;
        this.#assertTransport(page);
        if (hooks.signal.aborted) throw new CancelledError();
        throw new AppError('NEW_CHAT_NOT_FOUND', ERROR_TEXT.NEW_CHAT_NOT_FOUND, { cause: error });
      }
      await this.#ensureForeground(page, token, hooks);
      await this.#waitNewChatDrawer(page, token, hooks);
    }

    hooks.stage('searching');
    await this.#ensureForeground(page, token, hooks);
    const search = page.locator(`[data-sender-probe="new-chat-search-${token}"]`).first();
    try {
      await search.fill(digits, { timeout: this.timeouts.searchMs });
    } catch (error) {
      if (error instanceof AppError || error instanceof CancelledError) throw error;
      this.#assertTransport(page);
      if (hooks.signal.aborted) throw new CancelledError();
      throw new AppError('SEARCH_NOT_FOUND', ERROR_TEXT.SEARCH_NOT_FOUND, { cause: error });
    }
    await this.#ensureForeground(page, token, hooks);
  }

  async #waitForChat(page, token, expected, hooks) {
    const result = await this.#pollUntil(page, token, hooks, this.timeouts.searchMs, async () => {
      const scan = await page.evaluate(waProbe, {
        action: 'newChatMatches',
        token,
        expected: {
          organization: expected.organization,
          names: expected.names,
          phoneDigits: expected.phoneDigits,
        },
      });
      if (!scan?.ok || scan.matches.length === 0) return { done: false, last: scan };
      const phoneMatches = scan.matches.filter((match) => match.via === 'phone');
      if (phoneMatches.length === 1) {
        return { done: true, value: { chosen: phoneMatches[0], scan }, last: scan };
      }
      if (phoneMatches.length === 0 && scan.matches.length === 1) {
        return { done: true, value: { chosen: scan.matches[0], scan }, last: scan };
      }
      return { done: true, value: { ambiguous: true, scan }, last: scan };
    });

    if (!result.done) {
      throw new AppError(
        'CONTACT_NOT_FOUND',
        ERROR_TEXT.CONTACT_NOT_FOUND({
          organization: expected.organization,
          phone: expected.phoneDigits.startsWith('+') ? expected.phoneDigits : `+${expected.phoneDigits}`,
        }),
      );
    }
    if (result.value.ambiguous) {
      throw new AppError('AMBIGUOUS_CHAT', ERROR_TEXT.AMBIGUOUS_CHAT(expected.organization));
    }
    return result.value.chosen;
  }

  #matchesHeader(headerTitle, expected) {
    if (!headerTitle) return false;
    return (
      expected.names.includes(normalizeTitle(headerTitle)) ||
      headerTitle.replace(/\D/g, '') === expected.phoneDigits
    );
  }

  async #waitForChatOpen(page, token, expected, hooks) {
    const result = await this.#pollUntil(page, token, hooks, this.timeouts.chatOpenMs, async () => {
      const info = await page.evaluate(waProbe, { action: 'main', token });
      const ready =
        info.mainVisible &&
        Boolean(info.headerTitle) &&
        info.composerFound &&
        this.#matchesHeader(info.headerTitle, expected);
      return { done: ready, value: info, last: info };
    });
    if (result.done) return result.value;

    const last = result.last;
    if (last?.mainVisible && last.headerTitle && !this.#matchesHeader(last.headerTitle, expected)) {
      throw new AppError(
        'CONTACT_MISMATCH',
        ERROR_TEXT.CONTACT_MISMATCH({
          expected: expected.organization,
          actual: last.headerTitle,
        }),
      );
    }
    if (last?.mainVisible && last.headerTitle && this.#matchesHeader(last.headerTitle, expected)) {
      throw new AppError('COMPOSER_NOT_FOUND', ERROR_TEXT.COMPOSER_NOT_FOUND);
    }
    throw new AppError(
      'CHAT_NOT_OPENED',
      ERROR_TEXT.CHAT_NOT_OPENED(expected.organization, seconds(this.timeouts.chatOpenMs)),
    );
  }

  async #readMain(page, token, expected, hooks) {
    const info = await page.evaluate(waProbe, { action: 'main', token });
    if (!info.mainVisible || !info.headerTitle) {
      throw new AppError(
        'CHAT_NOT_OPENED',
        ERROR_TEXT.CHAT_NOT_OPENED(expected.organization, seconds(this.timeouts.chatOpenMs)),
      );
    }
    if (!this.#matchesHeader(info.headerTitle, expected)) {
      throw new AppError(
        'CONTACT_MISMATCH',
        ERROR_TEXT.CONTACT_MISMATCH({
          expected: expected.organization,
          actual: info.headerTitle,
        }),
      );
    }
    if (!info.composerFound) {
      throw new AppError('COMPOSER_NOT_FOUND', ERROR_TEXT.COMPOSER_NOT_FOUND);
    }
    hooks.assertActive();
    return info;
  }

  async #waitForDraft(page, token, expected, message, hooks) {
    const result = await this.#pollUntil(page, token, hooks, this.timeouts.verifyMs, async () => {
      const info = await page.evaluate(waProbe, { action: 'main', token });
      const ready =
        info.mainVisible &&
        info.composerFound &&
        Boolean(info.headerTitle) &&
        this.#matchesHeader(info.headerTitle, expected) &&
        draftsEqual(info.composerText, message);
      return { done: ready, value: info, last: info };
    });
    return result.done;
  }

  async #waitScheduleDialog(page, token, hooks) {
    const result = await this.#pollUntil(
      page,
      token,
      hooks,
      this.timeouts.scheduleDialogMs,
      async () => {
        const info = await page.evaluate(waProbe, { action: 'scheduleDialog', token });
        return {
          done: Boolean(info.open && info.submitFound && !info.submitDisabled),
          value: info,
          last: info,
        };
      },
    );
    if (result.done) return result.value;
    if (result.last?.open) {
      throw new AppError('SCHEDULE_FAILED', ERROR_TEXT.SCHEDULE_FAILED);
    }
    throw new AppError('SCHEDULE_DIALOG_NOT_OPENED', ERROR_TEXT.SCHEDULE_DIALOG_NOT_OPENED);
  }

  async #waitScheduleAccepted(page, token, hooks) {
    const result = await this.#pollUntil(
      page,
      token,
      hooks,
      this.timeouts.scheduleConfirmMs,
      async () => {
        const info = await page.evaluate(waProbe, { action: 'scheduleStatus' });
        return {
          done: Boolean(
            !info.dialogOpen && info.composerFound && isDraftEmpty(info.composerText),
          ),
          value: info,
          last: info,
        };
      },
    );
    return result.done;
  }

  /**
   * Автоматический режим: создаёт штатное запланированное сообщение WhatsApp.
   * Кнопка немедленной отправки и Enter не используются. Дату и время не меняем:
   * WhatsApp сам предлагает ближайшее доступное время (по умолчанию 09:00).
   */
  async #scheduleMessage(page, token, hooks) {
    hooks.assertActive();
    await this.#ensureForeground(page, token, hooks);
    const triggerInfo = await page.evaluate(waProbe, { action: 'scheduleTrigger', token });
    if (!triggerInfo?.found) {
      throw new AppError('SCHEDULE_NOT_AVAILABLE', ERROR_TEXT.SCHEDULE_NOT_AVAILABLE);
    }

    hooks.stage('scheduling');
    // С этого момента «Остановить» не обрывает уже начатое планирование:
    // текущее сообщение будет поставлено в план WhatsApp, а очередь встанет
    // на паузу перед следующим контактом. Это исключает дубли при повторе.
    hooks.beginCommit?.();
    hooks.assertActive();
    await this.#ensureForeground(page, token, hooks);
    const trigger = page.locator(`[data-sender-probe="schedule-trigger-${token}"]`).first();
    try {
      await trigger.click({ timeout: this.timeouts.scheduleActionMs });
    } catch (error) {
      if (error instanceof AppError || error instanceof CancelledError) throw error;
      this.#assertTransport(page);
      if (hooks.signal.aborted) throw new CancelledError();
      throw new AppError('SCHEDULE_DIALOG_NOT_OPENED', ERROR_TEXT.SCHEDULE_DIALOG_NOT_OPENED, {
        cause: error,
      });
    }
    await this.#ensureForeground(page, token, hooks);

    hooks.stage('confirming_schedule');
    await this.#waitScheduleDialog(page, token, hooks);

    hooks.stage('waiting_schedule');
    await this.#ensureForeground(page, token, hooks);
    const submit = page.locator(`[data-sender-probe="schedule-submit-${token}"]`).first();
    try {
      // Нажимаем кнопку подтверждения планирования в диалоге WhatsApp.
      // Это не кнопка немедленной отправки: сообщение должно уйти по расписанию.
      await submit.click({ timeout: this.timeouts.scheduleActionMs });
    } catch (error) {
      if (error instanceof AppError || error instanceof CancelledError) throw error;
      this.#assertTransport(page);
      if (hooks.signal.aborted) throw new CancelledError();
      throw new AppError('SCHEDULE_FAILED', ERROR_TEXT.SCHEDULE_FAILED, { cause: error });
    }

    const accepted = await this.#waitScheduleAccepted(page, token, hooks);
    if (!accepted) {
      throw new AppError('SCHEDULE_FAILED', ERROR_TEXT.SCHEDULE_FAILED);
    }
    hooks.assertActive();
    await this.#ensureForeground(page, token, hooks);
    this.logger.info?.('[wa] WhatsApp принял сообщение в план.');
  }
}

function isTransientPageError(error) {
  return TRANSIENT_PAGE_ERROR.test(String(error?.message || ''));
}

function isDisconnectError(error) {
  return /browser has been closed|browser has disconnected|WebSocket|Protocol error.*(?:closed|Session closed)|Connection closed|socket hang up|ECONNRESET/i.test(
    String(error?.message || ''),
  );
}

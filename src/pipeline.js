import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AppError, ERROR_TEXT } from './errors.js';
import { ImportError, importLeadsFile } from './importer.js';
import { ContactStore, PHASE, STATUS } from './store.js';

const STAGE_LABELS = Object.freeze({
  idle: 'Готов к запуску',
  parsing: 'Яндекс Карты: ищем отели без сайта…',
  generating: 'Формируем сообщения по messages.toml…',
  importing: 'Готовим очередь автоотправки…',
  queue_ready: 'Очередь сформирована',
  auto: 'Автоотправка: планируем сообщения в WhatsApp…',
  paused: 'Автоотправка приостановлена',
  auto_error: 'Автоотправка остановлена',
  done: 'Готово',
  cancelled: 'Отменено',
  error: 'Ошибка',
});

class PipelineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PipelineError';
    this.code = code;
  }
}

function numberInRange(value, name, min, max) {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new AppError(
      'PIPELINE_BAD_PARAMS',
      `${name} должна быть числом от ${min} до ${max}.`,
      { status: 400 },
    );
  }
  return parsed;
}

function boundedText(value, fallback, name, maxLength) {
  const text = value === undefined || value === null ? fallback : String(value).trim();
  if (!text || text.length > maxLength) {
    throw new AppError(
      'PIPELINE_BAD_PARAMS',
      `${name}: укажите непустую строку длиной до ${maxLength} символов.`,
      { status: 400 },
    );
  }
  return text;
}

export function validatePipelineParams(raw = {}) {
  return {
    lat: numberInRange(raw.lat, 'Широта', -90, 90),
    lon: numberInRange(raw.lon, 'Долгота', -180, 180),
    radius: numberInRange(raw.radius, 'Радиус', 1, 200000),
    query: boundedText(raw.query, 'отели', 'Поисковый запрос', 120),
    lang: boundedText(raw.lang, 'ru_RU', 'Язык', 20),
    categoryClass: boundedText(raw.categoryClass, 'hotels', 'Класс рубрики', 60),
    timeout: numberInRange(raw.timeout ?? 20, 'Таймаут запроса', 1, 180),
    autoStart: raw.autoStart !== false,
  };
}

function stampForFile(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function safeTail(text, maxLength = 500) {
  const joined = String(text ?? '').replace(/\s+/g, ' ').trim();
  return joined.length > maxLength ? `…${joined.slice(-maxLength + 1)}` : joined;
}

/**
 * Единый конвейер: yandex_hotels.py → whatsapp_assistant.py (тексты из
 * messages.toml) → импорт очереди → автоматическое планирование WhatsApp.
 * Python-скрипты парсера не изменяются и запускаются как отдельные процессы.
 */
export class PipelineRunner {
  constructor({ config, controller, logger = console, onUpdate = () => {}, env = process.env }) {
    this.config = config;
    this.controller = controller;
    this.logger = logger;
    this.onUpdate = onUpdate;
    this.env = env;
    this.running = false;
    this.job = null;
    this.jobPromise = null;
  }

  #apiKey() {
    return String(this.env.YANDEX_API_KEY || '').trim();
  }

  isRunning() {
    return this.running;
  }

  getStatus() {
    const base = this.job
      ? {
          status: this.job.status,
          stage: this.job.stage,
          stageLabel: this.job.stageLabel,
          message: this.job.message,
          runId: this.job.runId,
          startedAt: this.job.startedAt,
          finishedAt: this.job.finishedAt,
          params: { ...this.job.params },
          result: this.job.result ? { ...this.job.result } : null,
          logs: this.job.logs.map((entry) => ({ ...entry })),
        }
      : {
          status: 'idle',
          stage: 'idle',
          stageLabel: STAGE_LABELS.idle,
          message: '',
          runId: null,
          startedAt: null,
          finishedAt: null,
          params: null,
          result: null,
          logs: [],
        };
    return {
      ...base,
      apiKeyConfigured: Boolean(this.#apiKey()),
      running: this.running,
    };
  }

  #notify() {
    try {
      this.onUpdate(this.getStatus());
    } catch (error) {
      this.logger?.error?.('[pipeline] Ошибка обработчика состояния:', error);
    }
  }

  #update(patch) {
    Object.assign(this.job, patch);
    this.#notify();
  }

  #redact(text) {
    let value = String(text ?? '');
    const key = this.#apiKey();
    if (key) value = value.split(key).join('***');
    return value.replace(/api[_-]?key["'\s:=]+[^\s"',}]+/gi, 'api_key=***');
  }

  #log(level, text) {
    const entry = {
      at: new Date().toISOString(),
      level,
      text: this.#redact(text).slice(0, 600),
    };
    this.job.logs.push(entry);
    if (this.job.logs.length > 80) this.job.logs.splice(0, this.job.logs.length - 80);
    const log = level === 'error' ? this.logger?.warn : this.logger?.info;
    log?.call(this.logger, `[pipeline] ${entry.text}`);
    this.#notify();
  }

  start(rawParams = {}) {
    if (this.running) {
      throw new AppError('PIPELINE_BUSY', 'Конвейер уже выполняется. Дождитесь завершения или отмените его.', {
        status: 409,
      });
    }
    if (!this.#apiKey()) {
      throw new AppError(
        'YANDEX_API_KEY_MISSING',
        'Ключ API Яндекс Карт не задан. Установите переменную окружения YANDEX_API_KEY и перезапустите сервер: $env:YANDEX_API_KEY="ваш_ключ".',
        { status: 409 },
      );
    }
    const params = validatePipelineParams(rawParams);
    const phase = this.controller.effectivePhase();
    if (this.controller.attempt || phase === PHASE.WORKING || phase === 'stopping') {
      throw new AppError(
        'PIPELINE_SENDER_BUSY',
        'Сейчас идёт обработка текущей очереди. Дождитесь её остановки или нажмите «Остановить», затем запустите конвейер.',
        { status: 409 },
      );
    }
    for (const [label, file] of [
      ['parser/yandex_hotels.py', this.config.pipeline.parserScript],
      ['parser/whatsapp_assistant.py', this.config.pipeline.assistantScript],
      ['messages.toml', this.config.pipeline.messagesFile],
    ]) {
      if (!fs.existsSync(file)) {
        throw new AppError('PIPELINE_FILE_MISSING', `Не найден обязательный файл конвейера: ${label} (${file}).`, {
          status: 500,
        });
      }
    }

    const startedAt = new Date().toISOString();
    this.job = {
      status: 'running',
      stage: 'parsing',
      stageLabel: STAGE_LABELS.parsing,
      message: 'Запускаем парсер Яндекс Карт…',
      runId: null,
      startedAt,
      finishedAt: null,
      params,
      result: null,
      logs: [],
      cancelRequested: false,
      child: null,
    };
    this.running = true;
    const job = this.job;
    this.#notify();
    this.jobPromise = this.#run(job, params).finally(() => {
      job.finishedAt = new Date().toISOString();
      job.child = null;
      if (this.job === job) this.running = false;
      this.#notify();
    });
    return this.getStatus();
  }

  async wait() {
    if (this.jobPromise) await this.jobPromise;
    return this.getStatus();
  }

  async cancel() {
    if (!this.running || !this.job) return this.getStatus();
    const job = this.job;
    job.cancelRequested = true;
    if (job.stage === 'auto') {
      await this.controller.stop();
    } else if (job.child) {
      try {
        job.child.kill();
      } catch {
        // Процесс уже завершился.
      }
    }
    job.message = job.stage === 'auto' ? 'Останавливаем автоотправку…' : 'Отменяем сбор данных…';
    this.#notify();
    return this.getStatus();
  }

  #runProcess(job, label, command, args, { timeoutMs, stageLabel }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutText = '';
      let stderrText = '';
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timer = null;
      let child;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (job.child === child) job.child = null;
        fn(value);
      };
      const flushLines = (stream) => {
        const raw = stream === 'stderr' ? stderrBuffer : stdoutBuffer;
        const lines = raw.split(/\r?\n/);
        if (stream === 'stderr') stderrBuffer = lines.pop() ?? '';
        else stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const text = this.#redact(line).trim();
          if (text) this.#log(stream === 'stderr' ? 'warn' : 'info', text);
        }
      };

      try {
        child = spawn(command, args, {
          cwd: this.config.rootDir,
          env: { ...process.env, ...this.env },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(
          new PipelineError(
            'PIPELINE_SPAWN',
            `Не удалось запустить ${label}: ${error.message}`,
          ),
        );
        return;
      }
      job.child = child;
      job.stageLabel = stageLabel;
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Процесс уже завершился.
        }
        finish(
          reject,
          new PipelineError(
            'PIPELINE_TIMEOUT',
            `${label} не завершился за ${Math.ceil(timeoutMs / 1000)} с. Текущая очередь не изменена.`,
          ),
        );
      }, timeoutMs);

      child.on('error', (error) => {
        const missing = error.code === 'ENOENT';
        finish(
          reject,
          new PipelineError(
            'PIPELINE_SPAWN',
            missing
              ? `Не найден Python («${command}»). Установите Python 3.11+ или задайте переменную PYTHON_COMMAND.`
              : `Не удалось запустить ${label}: ${error.message}`,
          ),
        );
      });
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdoutText += text;
        stdoutBuffer += text;
        flushLines('stdout');
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrText += text;
        stderrBuffer += text;
        flushLines('stderr');
      });
      child.on('close', (code) => {
        if (stdoutBuffer.trim()) {
          this.#log('info', stdoutBuffer.trim());
          stdoutBuffer = '';
        }
        if (stderrBuffer.trim()) {
          this.#log('warn', stderrBuffer.trim());
          stderrBuffer = '';
        }
        if (job.cancelRequested) {
          finish(reject, new PipelineError('PIPELINE_CANCELLED', 'Операция отменена пользователем.'));
          return;
        }
        if (code === 0) {
          finish(resolve);
          return;
        }
        const detail = safeTail(stderrText || stdoutText);
        finish(
          reject,
          new PipelineError(
            'PIPELINE_STAGE_FAILED',
            `${label} завершился с ошибкой${code === null ? '' : ` (код ${code})`}${detail ? `: ${this.#redact(detail)}` : '.'}`,
          ),
        );
      });
    });
  }

  async #run(job, params) {
    const pipelineConfig = this.config.pipeline;
    const stamp = stampForFile(new Date());
    job.runId = `${stamp}-${randomBytes(2).toString('hex')}`;
    const runDir = path.join(pipelineConfig.runsDir, job.runId);
    const rawPath = path.join(runDir, 'parser-hotels.json');
    const leadsPath = path.join(runDir, 'leads.html');
    const importedPath = path.join(runDir, 'queue.json');
    let activated = false;

    try {
      fs.mkdirSync(runDir, { recursive: true });
      this.#update({ message: 'Яндекс Карты: запрашиваем организации в радиусе поиска…' });
      this.#log(
        'info',
        `Парсер: широта ${params.lat}, долгота ${params.lon}, радиус ${params.radius} м, запрос «${params.query}».`,
      );
      await this.#runProcess(
        job,
        'yandex_hotels.py',
        pipelineConfig.python,
        [
          pipelineConfig.parserScript,
          '--lat',
          String(params.lat),
          '--lon',
          String(params.lon),
          '--radius',
          String(params.radius),
          '--output',
          rawPath,
          '--query',
          params.query,
          '--lang',
          params.lang,
          '--category-class',
          params.categoryClass,
          '--timeout',
          String(params.timeout),
        ],
        { timeoutMs: pipelineConfig.parserTimeoutMs, stageLabel: STAGE_LABELS.parsing },
      );
      if (job.cancelRequested) throw new PipelineError('PIPELINE_CANCELLED', 'Операция отменена.');

      let rawHotels;
      try {
        rawHotels = JSON.parse(fs.readFileSync(rawPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        throw new PipelineError(
          'PIPELINE_BAD_PARSER_OUTPUT',
          'Парсер завершился, но файл результата не удалось прочитать как JSON. Текущая очередь не изменена.',
        );
      }
      if (!Array.isArray(rawHotels)) {
        throw new PipelineError('PIPELINE_BAD_PARSER_OUTPUT', 'Парсер вернул неожиданный формат данных.');
      }
      if (rawHotels.length === 0) {
        throw new PipelineError(
          'PIPELINE_EMPTY',
          'Яндекс Карты не вернули подходящих отелей без сайта в указанном радиусе. Текущая очередь не изменена.',
        );
      }

      this.#update({
        stage: 'generating',
        stageLabel: STAGE_LABELS.generating,
        message: `Найдено организаций: ${rawHotels.length}. Формируем персональные сообщения…`,
        result: { rawHotels: rawHotels.length },
      });
      await this.#runProcess(
        job,
        'whatsapp_assistant.py',
        pipelineConfig.python,
        [
          pipelineConfig.assistantScript,
          '--input',
          rawPath,
          '--messages',
          pipelineConfig.messagesFile,
          '--output',
          leadsPath,
          '--link-mode',
          'web',
        ],
        { timeoutMs: pipelineConfig.assistantTimeoutMs, stageLabel: STAGE_LABELS.generating },
      );
      if (job.cancelRequested) throw new PipelineError('PIPELINE_CANCELLED', 'Операция отменена.');

      let imported;
      try {
        imported = importLeadsFile(leadsPath);
      } catch (error) {
        if (error instanceof ImportError) {
          throw new PipelineError('PIPELINE_IMPORT_FAILED', `Не удалось сформировать очередь: ${error.message}`);
        }
        throw error;
      }
      if (imported.contacts.length === 0) {
        throw new PipelineError(
          'PIPELINE_EMPTY',
          'После обработки не осталось контактов с корректным телефоном. Текущая очередь не изменена.',
        );
      }
      const meta = imported.meta || {};
      const result = {
        rawHotels: rawHotels.length,
        cards: imported.contacts.length,
        contacts: imported.contacts.length,
        duplicateCards: Number(meta.duplicate_cards) || 0,
        skippedWithoutPhone: Number(meta.skipped) || 0,
      };
      this.#update({
        stage: 'importing',
        stageLabel: STAGE_LABELS.importing,
        message: `Карточек для рассылки: ${result.contacts}. Активируем новую очередь…`,
        result: { ...result },
      });

      const phase = this.controller.effectivePhase();
      if (this.controller.attempt || phase === PHASE.WORKING || phase === 'stopping') {
        throw new PipelineError(
          'PIPELINE_SENDER_BUSY',
          'Пока парсер работал, началась обработка старой очереди. Новая очередь сохранена в артефактах запуска, но не активирована. Остановите обработку и повторите.',
        );
      }

      const nowIso = new Date().toISOString();
      const newState = {
        version: 1,
        lookupVersion: 2,
        updatedAt: nowIso,
        phase: params.autoStart ? PHASE.PAUSED : PHASE.IDLE,
        runMode: params.autoStart ? 'auto' : null,
        currentId: imported.contacts[0].id,
        contacts: imported.contacts.map((contact) => ({ ...contact, scheduledAt: null })),
      };
      new ContactStore(importedPath).save(newState);

      const activeFile = this.controller.store.filePath;
      let backupPath = null;
      if (fs.existsSync(activeFile)) {
        fs.mkdirSync(pipelineConfig.backupsDir, { recursive: true });
        backupPath = path.join(
          pipelineConfig.backupsDir,
          `before-pipeline-${stamp}-${randomBytes(2).toString('hex')}.json`,
        );
        fs.copyFileSync(activeFile, backupPath);
      }
      new ContactStore(activeFile).save(newState);
      this.controller.reloadQueue();
      activated = true;
      job.result = {
        ...result,
        backupFile: backupPath ? path.basename(backupPath) : null,
        artifacts: {
          raw: `parser-hotels.json`,
          leads: `leads.html`,
          queue: `queue.json`,
        },
      };
      const skippedText = result.skippedWithoutPhone > 0
        ? ` Без корректного телефона пропущено объектов: ${result.skippedWithoutPhone}.`
        : '';
      this.#log(
        'info',
        `Очередь сформирована: ${result.contacts} контактов.${skippedText}${backupPath ? ` Прежняя очередь сохранена: ${path.basename(backupPath)}.` : ''}`,
      );
      this.#update({
        stage: 'queue_ready',
        stageLabel: STAGE_LABELS.queue_ready,
        message: `Новая очередь готова: ${result.contacts} контактов.${skippedText}`,
        result: { ...job.result },
      });

      if (!params.autoStart) {
        this.#update({
          status: 'success',
          stage: 'done',
          stageLabel: 'Очередь готова',
          message: `Парсер и сообщения готовы: ${result.contacts} контактов загружено в очередь. Нажмите «Автоотправка на 09:00» для запуска.${skippedText}`,
        });
        return;
      }

      this.#update({
        stage: 'auto',
        stageLabel: STAGE_LABELS.auto,
        message: 'Очередь загружена. Авторежим планирует сообщения в WhatsApp…',
      });
      const snapshot = await this.controller.startAuto();
      const scheduled = snapshot.contacts.filter((contact) => contact.status === STATUS.SCHEDULED).length;
      const notFound = snapshot.contacts.filter((contact) => contact.status === STATUS.NOT_FOUND).length;
      const errors = snapshot.contacts.filter((contact) => contact.status === STATUS.ERROR).length;
      const finalResult = {
        ...job.result,
        scheduled,
        notFound,
        errors,
        processed: scheduled + notFound + snapshot.contacts.filter((c) => c.status === STATUS.SKIPPED || c.status === STATUS.CONFIRMED).length,
      };
      if (snapshot.phase === PHASE.ERROR) {
        const current = snapshot.contacts.find((contact) => contact.id === snapshot.currentId);
        const reason = current?.error?.message || 'неизвестная ошибка';
        this.#update({
          status: 'error',
          stage: 'auto_error',
          stageLabel: STAGE_LABELS.auto_error,
          message: `Очередь сформирована (${result.contacts} конт.), но автоотправка остановилась: ${reason}`,
          result: { ...finalResult },
        });
        return;
      }
      if (job.cancelRequested && snapshot.phase !== PHASE.COMPLETED) {
        this.#update({
          status: 'paused',
          stage: 'paused',
          stageLabel: STAGE_LABELS.paused,
          message: `Очередь сформирована (${result.contacts} конт.). Автоотправка приостановлена — продолжите её кнопкой на странице.`,
          result: { ...finalResult },
        });
        return;
      }
      const notFoundText = notFound > 0 ? ` Не найдено в WhatsApp: ${notFound}.` : '';
      this.#update({
        status: 'success',
        stage: 'done',
        stageLabel: STAGE_LABELS.done,
        message: `Готово: обработано ${finalResult.processed} из ${result.contacts}, запланировано ${scheduled}.${notFoundText}`,
        result: { ...finalResult },
      });
    } catch (error) {
      if (job.cancelRequested || error instanceof PipelineError && error.code === 'PIPELINE_CANCELLED') {
        this.#update({
          status: 'cancelled',
          stage: 'cancelled',
          stageLabel: STAGE_LABELS.cancelled,
          message: activated
            ? 'Операция отменена. Новая очередь уже сформирована; автоотправка не запускалась.'
            : 'Сбор отменён. Текущая очередь не изменена.',
        });
        return;
      }
      const friendly =
        error instanceof PipelineError || error instanceof AppError || error instanceof ImportError
          ? error.message
          : ERROR_TEXT.UNEXPECTED_ERROR;
      if (!(error instanceof PipelineError) && !(error instanceof AppError) && !(error instanceof ImportError)) {
        this.logger?.error?.('[pipeline] Непредвиденная ошибка:', error);
      }
      this.#log('error', friendly);
      this.#update({
        status: 'error',
        stage: 'error',
        stageLabel: STAGE_LABELS.error,
        message: friendly,
      });
    }
  }
}

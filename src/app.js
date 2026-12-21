import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, ERROR_TEXT } from './errors.js';
import { ContactStore, PHASE, STATUS, STATUS_LABELS, isFinalStatus } from './store.js';
import { QueueController } from './queue-controller.js';
import { ChromeSession } from './whatsapp/chrome-session.js';
import { WhatsAppWorker } from './whatsapp/worker.js';
import { PipelineRunner } from './pipeline.js';

const STAGE_LABELS = Object.freeze({
  connecting: 'Подключаемся к Chrome…',
  waiting_whatsapp: 'Ожидаем загрузку WhatsApp Web…',
  opening_new_chat: 'Нажимаем «Новый чат»…',
  searching: 'Вбиваем номер в «Новый чат» и ищем совпадение…',
  opening_chat: 'Открываем чат…',
  checking_chat: 'Проверяем, что открыт нужный контакт…',
  checking_input: 'Проверяем поле ввода…',
  filling: 'Вставляем текст без отправки…',
  verifying: 'Проверяем вставленный текст…',
  scheduling: 'Создаём запланированное сообщение…',
  confirming_schedule: 'Открываем планирование WhatsApp…',
  waiting_schedule: 'Подтверждаем план в WhatsApp…',
});

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
});

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

export function serializeState(snapshot) {
  const contacts = snapshot.contacts.map((contact) => ({
    ...contact,
    statusLabel: STATUS_LABELS[contact.status] ?? contact.status,
  }));
  const current = contacts.find((contact) => contact.id === snapshot.currentId) ?? null;
  const counts = {
    total: contacts.length,
    pending: contacts.filter((contact) => contact.status === STATUS.PENDING).length,
    chatOpen: contacts.filter((contact) => contact.status === STATUS.CHAT_OPEN).length,
    prepared: contacts.filter((contact) => contact.status === STATUS.PREPARED).length,
    confirmed: contacts.filter((contact) => contact.status === STATUS.CONFIRMED).length,
    scheduled: contacts.filter((contact) => contact.status === STATUS.SCHEDULED).length,
    notFound: contacts.filter((contact) => contact.status === STATUS.NOT_FOUND).length,
    skipped: contacts.filter((contact) => contact.status === STATUS.SKIPPED).length,
    error: contacts.filter((contact) => contact.status === STATUS.ERROR).length,
  };
  counts.processed = counts.confirmed + counts.scheduled + counts.notFound + counts.skipped;
  counts.remaining = contacts.length - counts.processed;
  const percent = counts.total === 0 ? 100 : Math.round((counts.processed / counts.total) * 100);
  const phase = snapshot.phase;
  const busy = phase === 'working' || phase === 'stopping';
  const activeCurrent = current && !isFinalStatus(current.status) ? current : null;

  return {
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    phase,
    stage: snapshot.stage,
    stageLabel: snapshot.stage ? STAGE_LABELS[snapshot.stage] ?? null : null,
    mode: snapshot.mode,
    currentId: snapshot.currentId,
    current,
    contacts,
    counts,
    progress: {
      processed: counts.processed,
      total: counts.total,
      percent,
    },
    bridge: snapshot.bridge,
    actions: {
      canStart:
        !busy &&
        phase !== PHASE.WAITING &&
        phase !== PHASE.COMPLETED &&
        counts.remaining > 0,
      canConfirm:
        !busy && phase === PHASE.WAITING && current?.status === STATUS.PREPARED,
      canSkip: Boolean(
        !busy &&
          activeCurrent &&
          [PHASE.WAITING, PHASE.ERROR, PHASE.PAUSED].includes(phase),
      ),
      canStop: phase === PHASE.WORKING || phase === PHASE.WAITING,
      canAuto: !busy && counts.remaining > 0,
    },
  };
}

function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) return false;
    if (port && Number(parsed.port || 80) !== port) return false;
    return true;
  } catch {
    return false;
  }
}

function sameOrigin(originHeader, hostHeader) {
  if (!originHeader) return true;
  try {
    const origin = new URL(originHeader);
    return origin.host === hostHeader && origin.protocol === 'http:';
  } catch {
    return false;
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (req.headers['x-sender-request'] !== '1') {
    throw new AppError('FORBIDDEN', 'Запрос отклонён: отсутствует локальный заголовок приложения.', {
      status: 403,
    });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024) {
      throw new AppError('PAYLOAD_TOO_LARGE', 'Слишком большой запрос.', { status: 413 });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'Ожидался JSON.', { status: 415 });
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new AppError('BAD_JSON', 'Некорректный JSON в запросе.', { status: 400 });
  }
}

export function createApplication(
  config,
  { logger = console, autoConnect = true, pipelineEnv = process.env } = {},
) {
  const store = new ContactStore(config.dataFile);
  let controller = null;
  let pipeline = null;
  const sseClients = new Set();
  let heartbeat = null;
  let actualPort = null;

  const session = new ChromeSession({
    cdpUrl: config.cdpUrl,
    whatsappUrl: config.whatsappUrl,
    timeouts: config.timeouts,
    logger,
    onBridgeChange: () => controller?.notify(),
  });
  const worker = new WhatsAppWorker({
    session,
    timeouts: config.timeouts,
    defaultCountry: config.defaultCountry,
    logger,
  });
  controller = new QueueController({ store, worker, logger });

  const publicState = () => ({
    ...serializeState(controller.getSnapshot()),
    pipeline: pipeline.getStatus(),
  });

  const broadcast = () => {
    if (sseClients.size === 0) return;
    const payload = `event: state\ndata: ${JSON.stringify(publicState())}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  pipeline = new PipelineRunner({
    config,
    controller,
    logger,
    env: pipelineEnv,
    onUpdate: () => broadcast(),
  });
  controller.subscribe(() => broadcast());

  function serveStatic(req, res, pathname) {
    if (!['GET', 'HEAD'].includes(req.method)) {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Метод не поддерживается.' } }, { Allow: 'GET, HEAD' });
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'BAD_PATH', message: 'Некорректный путь.' } });
      return;
    }
    if (decoded.includes('\0')) {
      sendJson(res, 400, { ok: false, error: { code: 'BAD_PATH', message: 'Некорректный путь.' } });
      return;
    }
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const filePath = path.resolve(config.publicDir, relative);
    const rootWithSep = `${path.resolve(config.publicDir)}${path.sep}`;
    if (!filePath.startsWith(rootWithSep)) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Доступ запрещён.' } });
      return;
    }
    let data;
    let stat;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) throw new Error('not a file');
      data = fs.readFileSync(filePath);
    } catch {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Файл не найден.' } });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const isFont = ext === '.woff2';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': isFont ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  function openEventStream(req, res) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host;
      if (!isAllowedHost(hostHeader, actualPort)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'HOST_FORBIDDEN', message: 'Доступ разрешён только с этого компьютера.' },
        });
        return;
      }
      const url = new URL(req.url, `http://${hostHeader}`);
      const pathname = url.pathname;

      if (pathname === '/api/events' && req.method === 'GET') {
        openEventStream(req, res);
        return;
      }
      if (pathname === '/api/state' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, state: publicState() });
        return;
      }
      if (pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname.startsWith('/api/') && req.method === 'POST') {
        if (!sameOrigin(req.headers.origin, hostHeader)) {
          throw new AppError('ORIGIN_FORBIDDEN', 'Запрос с другого источника отклонён.', {
            status: 403,
          });
        }
        const body = await readJsonBody(req);
        if (pathname === '/api/pipeline/start') {
          const status = pipeline.start(body);
          sendJson(res, 202, { ok: true, pipeline: status, state: publicState() });
          return;
        }
        if (pathname === '/api/pipeline/cancel') {
          await pipeline.cancel();
          sendJson(res, 200, { ok: true, state: publicState() });
          return;
        }
        if (
          pipeline.isRunning() &&
          ['/api/start', '/api/auto', '/api/confirm', '/api/skip'].includes(pathname)
        ) {
          throw new AppError(
            'PIPELINE_BUSY',
            'Идёт сбор и подготовка новой очереди. Дождитесь завершения конвейера или отмените его.',
            { status: 409 },
          );
        }
        let snapshot;
        if (pathname === '/api/start') {
          snapshot = await controller.start();
        } else if (pathname === '/api/auto') {
          snapshot = await controller.startAuto();
        } else if (pathname === '/api/confirm') {
          snapshot = await controller.confirm(body.contactId);
        } else if (pathname === '/api/skip') {
          snapshot = await controller.skip(body.contactId);
        } else if (pathname === '/api/stop') {
          snapshot = await controller.stop();
        } else {
          sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Метод API не найден.' } });
          return;
        }
        sendJson(res, 200, { ok: true, state: publicState() });
        return;
      }
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Метод API не найден.' } });
        return;
      }
      serveStatic(req, res, pathname);
    } catch (error) {
      if (error instanceof AppError) {
        sendJson(res, error.status || 500, {
          ok: false,
          error: { code: error.code || 'ERROR', message: error.message || ERROR_TEXT.UNEXPECTED_ERROR },
        });
        return;
      }
      logger.error?.('[server] Непредвиденная ошибка HTTP:', error);
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: { code: 'UNEXPECTED_ERROR', message: 'Внутренняя ошибка локального сервера.' },
        });
      } else {
        res.end();
      }
    }
  });

  async function listen(port = config.port) {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once('error', onError);
      server.listen(port, config.host, () => {
        server.off('error', onError);
        resolve();
      });
    });
    actualPort = server.address().port;
    heartbeat = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(': heartbeat\n\n');
        } catch {
          sseClients.delete(client);
        }
      }
    }, 15000);
    heartbeat.unref?.();
    if (autoConnect) {
      session.connect().catch(() => {
        // Ошибка уже отражена в bridge.status и будет показана при попытке обработки.
      });
    }
    return `http://${config.host}:${actualPort}/`;
  }

  async function close() {
    if (pipeline?.isRunning()) {
      await pipeline.cancel();
      await pipeline.wait();
    }
    if (heartbeat) clearInterval(heartbeat);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Соединение уже закрыто.
      }
    }
    sseClients.clear();
    if (!server.listening) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }

  return {
    listen,
    close,
    server,
    controller,
    session,
    worker,
    pipeline,
    store,
    get url() {
      return actualPort ? `http://${config.host}:${actualPort}/` : null;
    },
  };
}

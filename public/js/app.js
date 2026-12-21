import { parseCoordinateText } from './coordinates.js';

const $ = (id) => document.getElementById(id);

const els = {
  bridge: $('bridge'),
  bridgeLabel: $('bridgeLabel'),
  offlineAlert: $('offlineAlert'),
  processedCount: $('processedCount'),
  totalCount: $('totalCount'),
  scheduledMeta: $('scheduledMeta'),
  notFoundMeta: $('notFoundMeta'),
  progressTrack: $('progressTrack'),
  progressFill: $('progressFill'),
  confirmedMeta: $('confirmedMeta'),
  skippedMeta: $('skippedMeta'),
  contactPosition: $('contactPosition'),
  lastAttempt: $('lastAttempt'),
  currentOrg: $('currentOrg'),
  currentPhone: $('currentPhone'),
  statusLine: $('statusLine'),
  currentStatus: $('currentStatus'),
  currentStatusLabel: $('currentStatusLabel'),
  stageRow: $('stageRow'),
  stageSpinner: $('stageSpinner'),
  currentHint: $('currentHint'),
  errorBox: $('errorBox'),
  errorMessage: $('errorMessage'),
  actionError: $('actionError'),
  autoBtn: $('autoBtn'),
  autoBtnTitle: $('autoBtnTitle'),
  autoBtnSub: $('autoBtnSub'),
  startBtn: $('startBtn'),
  confirmBtn: $('confirmBtn'),
  skipBtn: $('skipBtn'),
  stopBtn: $('stopBtn'),
  actionNote: $('actionNote'),
  draftBadge: $('draftBadge'),
  messageBubble: $('messageBubble'),
  messageText: $('messageText'),
  messageCaption: $('messageCaption'),
  queueBody: $('queueBody'),
  pipelineForm: $('pipelineForm'),
  pipelineLat: $('pipelineLat'),
  pipelineLon: $('pipelineLon'),
  pipelineRadius: $('pipelineRadius'),
  pipelineQuery: $('pipelineQuery'),
  pipelinePasteBtn: $('pipelinePasteBtn'),
  pipelinePasteNote: $('pipelinePasteNote'),
  pipelineBtn: $('pipelineBtn'),
  pipelineCancelBtn: $('pipelineCancelBtn'),
  pipelineBadge: $('pipelineBadge'),
  pipelineStatus: $('pipelineStatus'),
  pipelineMessage: $('pipelineMessage'),
  pipelineLogsWrap: $('pipelineLogsWrap'),
  pipelineLogs: $('pipelineLogs'),
};

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const FINAL_STATUSES = new Set(['confirmed', 'scheduled', 'not_found', 'skipped']);

let state = null;
let online = false;
let actionError = null;
let lastQueueSignature = '';
let lastBubbleSignature = '';
let pipelineError = null;
const inFlight = new Set();

function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return dateFormatter.format(date);
}

function pad(value, width) {
  return String(value).padStart(width, '0');
}

function setText(element, value) {
  element.textContent = value == null ? '' : String(value);
}

function showActionError() {
  els.actionError.hidden = !actionError;
  setText(els.actionError, actionError || '');
}

function updateBridge(bridge) {
  const status = bridge?.status || 'unknown';
  els.bridge.dataset.status = status;
  const labels = {
    connected: 'Chrome подключён',
    disconnected: 'Chrome не подключён',
    unknown: 'Проверяем Chrome…',
  };
  setText(els.bridgeLabel, labels[status] || labels.unknown);
  els.bridge.title = bridge?.message || '';
}

function draftCopy(contact, phase, mode) {
  if (!contact) {
    return {
      badge: 'Нет текста',
      caption: 'Добавьте контакты в файл данных и перезапустите приложение.',
      text: 'В очереди пока нет контактов.',
      previewState: 'skipped',
    };
  }
  const status = contact.status;
  const working = phase === 'working' || phase === 'stopping';
  const autoWorking = working && mode === 'auto';
  const text = contact.message.trim() ? contact.message : 'Текст сообщения не заполнен.';
  if (status === 'prepared') {
    return {
      badge: 'В поле ввода · не отправлено',
      caption:
        'Вставлено в поле ввода WhatsApp Web. Сообщение ещё не отправлено — отправьте его вручную.',
      text,
      previewState: 'prepared',
    };
  }
  if (status === 'confirmed') {
    return {
      badge: 'Подтверждено пользователем',
      caption: 'Вы подтвердили обработку. Отправку выполняете только вы вручную в WhatsApp.',
      text,
      previewState: 'confirmed',
    };
  }
  if (status === 'scheduled') {
    return {
      badge: 'Запланировано в WhatsApp',
      caption:
        'Сообщение принято WhatsApp в план. Отправку в назначенное время выполнит сам WhatsApp — вручную ничего нажимать не нужно.',
      text,
      previewState: 'scheduled',
    };
  }
  if (status === 'not_found') {
    return {
      badge: 'Не найден в WhatsApp',
      caption:
        'Существующий чат с этим номером не найден. Контакт автоматически отмечен в таблице, очередь переходит к следующему номеру.',
      text,
      previewState: 'not_found',
    };
  }
  if (status === 'chat_open') {
    return {
      badge: 'Чат открыт',
      caption: 'Чат открыт, но текст ещё не вставлен. Дождитесь окончания подготовки.',
      text,
      previewState: 'chat_open',
    };
  }
  if (status === 'error') {
    return {
      badge: 'Требует внимания',
      caption:
        mode === 'auto'
          ? 'Автоотправка остановлена. Проверьте чат и запланированные сообщения в WhatsApp вручную перед повтором.'
          : 'Автоматизация остановлена. Проверьте поле ввода вручную; сообщение не отправлялось автоматически.',
      text,
      previewState: 'error',
    };
  }
  if (status === 'skipped') {
    return {
      badge: 'Пропущен',
      caption: 'Контакт пропущен. Если текст остался в WhatsApp Web, он не отправлен автоматически.',
      text,
      previewState: 'skipped',
    };
  }
  if (working) {
    return {
      badge: autoWorking ? 'Автоотправка идёт…' : 'Подготавливается…',
      caption: autoWorking
        ? 'Авторежим: готовим текст и создаём запланированное сообщение через WhatsApp. Не переключайте вкладку.'
        : 'Подготавливаем текст. Не переключайте вкладку WhatsApp Web во время работы.',
      text,
      previewState: 'pending',
    };
  }
  return {
    badge: 'Ожидает вставки',
    caption:
      'Текст будет вставлен в поле ввода WhatsApp Web. В ручном режиме сообщение отправляете вы; в авторежиме оно будет запланировано.',
    text,
    previewState: 'pending',
  };
}

function hintFor(next, current) {
  const auto = next.mode === 'auto';
  switch (next.phase) {
    case 'working':
      return {
        text: `${auto ? 'Автоотправка: ' : ''}${next.stageLabel || 'Готовим сообщение…'}`,
        mode: 'working',
        spin: true,
      };
    case 'stopping':
      return { text: 'Останавливаем текущую попытку… Новый контакт не откроется.', mode: 'working', spin: true };
    case 'waiting_confirmation':
      return {
        text: 'Текст уже в поле ввода WhatsApp Web и не отправлен. Отправьте его вручную, затем подтвердите обработку.',
        mode: 'waiting',
        spin: false,
      };
    case 'error':
      return {
        text: auto
          ? 'Автоотправка остановлена на этом контакте. Следующий не откроется. Исправьте причину и повторите автоотправку или пропустите контакт вручную.'
          : 'Обработка остановлена на этом контакте. Исправьте причину и нажмите «Начать», чтобы повторить.',
        mode: 'error',
        spin: false,
      };
    case 'paused':
      if (auto && current?.status === 'prepared') {
        return {
          text: 'Автоотправка остановлена: текст подготовлен, но ещё не запланирован. Нажмите «Продолжить автоотправку на 09:00», чтобы запланировать его, или подтвердите вручную.',
          mode: 'static',
          spin: false,
        };
      }
      if (auto) {
        return {
          text: 'Автоотправка остановлена. Нажмите «Продолжить автоотправку на 09:00», чтобы продолжить с этого же контакта.',
          mode: 'static',
          spin: false,
        };
      }
      if (current?.status === 'prepared') {
        return {
          text: 'Остановлено. Текст остался в поле ввода WhatsApp Web. Нажмите «Начать», чтобы вернуться к подтверждению.',
          mode: 'static',
          spin: false,
        };
      }
      return {
        text: 'Остановлено. Нажмите «Начать», чтобы продолжить с этого же контакта.',
        mode: 'static',
        spin: false,
      };
    case 'completed':
      return {
        text: auto
          ? next.counts.notFound > 0
            ? 'Автоотправка завершена: сообщения запланированы в WhatsApp, контакты без существующего чата отмечены в таблице как «Не найден в WhatsApp».'
            : 'Автоотправка завершена: все оставшиеся сообщения запланированы в WhatsApp. Он отправит их в назначенное время.'
          : next.counts.notFound > 0
            ? 'Очередь завершена. Контакты, для которых не нашлось существующего чата, отмечены в таблице как «Не найден в WhatsApp».'
            : 'Все контакты обработаны. Подтверждённые, запланированные и пропущенные больше не открываются.',
        mode: 'static',
        spin: false,
      };
    case 'idle':
      return {
        text: '«Начать» — подготовить вручную. «Автоотправка на 09:00» — автоматически запланировать все оставшиеся сообщения через WhatsApp.',
        mode: 'static',
        spin: false,
      };
    default:
      return { text: 'Ожидаем состояние очереди…', mode: 'static', spin: false };
  }
}

function actionNoteFor(phase, current, mode) {
  const auto = mode === 'auto';
  switch (phase) {
    case 'working':
      return auto
        ? 'Автоотправка идёт по списку. «Остановить» завершит планирование текущего сообщения и остановит очередь перед следующим контактом.'
        : 'Идёт подготовка. «Остановить» прервёт её на этом же контакте.';
    case 'stopping':
      return 'Завершаем безопасную остановку. Вкладки и сообщения не закрываются.';
    case 'waiting_confirmation':
      return 'Сначала отправьте сообщение вручную в WhatsApp. Подтверждение только фиксирует результат и запускает следующий контакт.';
    case 'error':
      return auto
        ? 'Следующий контакт сам не откроется. Повторите автоотправку или пропустите контакт вручную.'
        : 'Следующий контакт сам не откроется. Повторите попытку или пропустите контакт вручную.';
    case 'paused':
      if (auto) {
        return 'Продолжение автоотправки — по кнопке «Продолжить автоотправку на 09:00». Уже запланированные и не найденные контакты не повторяются.';
      }
      return current?.status === 'prepared'
        ? 'Продолжение — только по кнопке «Начать». Затем можно подтвердить обработку.'
        : 'Продолжение — только по кнопке «Начать».';
    case 'completed':
      return auto
        ? 'Готово. Запланированные сообщения отправит WhatsApp; контакты без чата отмечены в таблице, прогресс сохранён.'
        : 'Готово. Контакты без существующего чата отмечены в таблице; прогресс сохранён.';
    case 'idle':
      return 'Авторежим сам пройдёт по оставшимся контактам и создаст запланированные сообщения в WhatsApp. Во время работы не переключайте вкладку.';
    default:
      return 'Подготовка начнётся только после нажатия «Начать».';
  }
}

function renderProgress(next) {
  const { processed, total, percent } = next.progress;
  setText(els.processedCount, processed);
  setText(els.totalCount, total);
  els.progressFill.style.width = `${percent}%`;
  els.progressTrack.setAttribute('aria-valuenow', String(percent));
  els.progressTrack.setAttribute('aria-valuetext', `Обработано ${processed} из ${total}`);
  setText(els.confirmedMeta, `Подтверждено: ${next.counts.confirmed}`);
  setText(els.scheduledMeta, `Запланировано: ${next.counts.scheduled}`);
  setText(els.notFoundMeta, `Не найдено: ${next.counts.notFound}`);
  setText(els.skippedMeta, `Пропущено: ${next.counts.skipped}`);
}

function renderContact(next, previous) {
  const current = next.current;
  const wasCurrentId = previous?.current?.id;
  if (!current) {
    setText(els.contactPosition, 'Текущий контакт');
    setText(
      els.currentOrg,
      next.counts.total === 0
        ? 'Очередь пуста'
        : next.counts.remaining === 0
          ? 'Все контакты обработаны'
          : 'Контакт не выбран',
    );
    els.currentPhone.hidden = true;
    els.statusLine.hidden = true;
    setText(els.lastAttempt, 'Попыток ещё не было');
    els.errorBox.hidden = true;
    return;
  }

  const index = next.contacts.findIndex((contact) => contact.id === current.id);
  const width = Math.max(2, String(next.contacts.length).length);
  setText(
    els.contactPosition,
    `Текущий контакт · ${pad(index + 1, width)} / ${pad(next.contacts.length, width)}`,
  );
  setText(els.currentOrg, current.organization.trim() || 'Без названия');
  els.currentPhone.hidden = false;
  setText(els.currentPhone, current.phone || 'Номер не указан');
  els.currentPhone.title = current.phone || '';

  els.statusLine.hidden = false;
  els.currentStatus.dataset.status = current.status;
  setText(els.currentStatusLabel, current.statusLabel);

  if (current.lastAttemptAt) {
    setText(els.lastAttempt, `Последняя попытка: ${formatDate(current.lastAttemptAt)}`);
    els.lastAttempt.title = current.lastAttemptAt;
  } else {
    setText(els.lastAttempt, 'Попыток ещё не было');
    els.lastAttempt.removeAttribute('title');
  }

  const hasError = current.status === 'error' && current.error;
  els.errorBox.hidden = !hasError;
  setText(els.errorMessage, hasError ? current.error.message : '');

  if (wasCurrentId !== current.id) els.messageText.scrollTop = 0;
}

function renderMessage(next, previous) {
  const current = next.current;
  const copy = draftCopy(current, next.phase, next.mode);
  setText(els.draftBadge, copy.badge);
  els.draftBadge.dataset.state = copy.previewState;
  els.messageBubble.dataset.state = copy.previewState;
  setText(els.messageText, copy.text);
  els.messageCaption.dataset.state = copy.previewState;
  setText(els.messageCaption, copy.caption);

  const signature = `${current?.id || 'none'}:${current?.status || 'none'}:${next.phase === 'working' || next.phase === 'stopping' ? 'working' : 'settled'}`;
  if (previous && signature !== lastBubbleSignature) {
    els.messageBubble.classList.remove('is-fresh');
    void els.messageBubble.offsetWidth;
    els.messageBubble.classList.add('is-fresh');
  }
  lastBubbleSignature = signature;
}

function renderQueue(next) {
  const signature = `${next.currentId}|${next.contacts
    .map((contact) => `${contact.id}:${contact.status}:${contact.lastAttemptAt || ''}`)
    .join('|')}`;
  if (signature === lastQueueSignature) return;
  lastQueueSignature = signature;

  if (next.contacts.length === 0) {
    const row = document.createElement('tr');
    row.className = 'queue-empty';
    const cell = document.createElement('td');
    cell.colSpan = 4;
    cell.textContent = 'В очереди нет контактов. Импортируйте подготовленный список.';
    row.appendChild(cell);
    els.queueBody.replaceChildren(row);
    return;
  }

  const width = Math.max(2, String(next.contacts.length).length);
  const fragment = document.createDocumentFragment();
  next.contacts.forEach((contact, index) => {
    const row = document.createElement('tr');
    const isCurrent = contact.id === next.currentId;
    if (isCurrent) row.className = 'is-current';
    if (FINAL_STATUSES.has(contact.status)) row.classList.add('is-final');

    const indexCell = document.createElement('td');
    indexCell.className = 'cell-index';
    indexCell.textContent = pad(index + 1, width);
    row.appendChild(indexCell);

    const contactCell = document.createElement('td');
    contactCell.className = 'cell-contact';
    const contactWrap = document.createElement('div');
    contactWrap.className = 'contact-cell';
    const name = document.createElement('span');
    name.className = 'contact-name';
    name.textContent = contact.organization.trim() || 'Без названия';
    contactWrap.appendChild(name);
    const phoneLine = document.createElement('span');
    phoneLine.className = 'contact-phone-line';
    const phone = document.createElement('span');
    phone.textContent = contact.phone || 'Номер не указан';
    phoneLine.appendChild(phone);
    if (isCurrent) {
      const flag = document.createElement('span');
      flag.className = 'current-flag';
      flag.textContent = 'текущий';
      phoneLine.appendChild(flag);
    }
    contactWrap.appendChild(phoneLine);
    contactCell.appendChild(contactWrap);
    row.appendChild(contactCell);

    const statusCell = document.createElement('td');
    statusCell.className = 'cell-status';
    const badge = document.createElement('span');
    badge.className = 'queue-status';
    badge.dataset.status = contact.status;
    const label = document.createElement('span');
    label.textContent = contact.statusLabel;
    badge.appendChild(label);
    statusCell.appendChild(badge);
    row.appendChild(statusCell);

    const attemptCell = document.createElement('td');
    attemptCell.className = 'cell-attempt';
    if (contact.lastAttemptAt) {
      attemptCell.textContent = formatDate(contact.lastAttemptAt);
      attemptCell.title = contact.lastAttemptAt;
    } else {
      attemptCell.textContent = '—';
      attemptCell.setAttribute('aria-label', 'Попыток ещё не было');
    }
    row.appendChild(attemptCell);

    fragment.appendChild(row);
  });
  els.queueBody.replaceChildren(fragment);
}

function showPasteNote(status, message) {
  els.pipelinePasteNote.hidden = !message;
  if (status) els.pipelinePasteNote.dataset.status = status;
  else delete els.pipelinePasteNote.dataset.status;
  setText(els.pipelinePasteNote, message || '');
}

function renderPipeline(pipeline) {
  if (!pipeline) return;
  const liveStatus = pipeline.status || 'idle';
  if (['running', 'success', 'error', 'paused', 'cancelled'].includes(liveStatus)) {
    pipelineError = null;
  }
  const status = pipelineError ? 'error' : liveStatus;
  const running = Boolean(pipeline.running) || liveStatus === 'running';
  const labels = {
    idle: 'Готов',
    running: 'Выполняется',
    success: 'Готово',
    error: 'Ошибка',
    paused: 'Пауза',
    cancelled: 'Отменено',
  };
  els.pipelineBadge.dataset.status = status;
  setText(els.pipelineBadge, labels[status] || status);
  els.pipelineStatus.dataset.status = status;

  for (const input of [els.pipelineLat, els.pipelineLon, els.pipelineRadius, els.pipelineQuery]) {
    input.disabled = running;
  }
  els.pipelineBtn.disabled =
    running ||
    !online ||
    !pipeline.apiKeyConfigured ||
    inFlight.has('pipeline') ||
    inFlight.has('pipelinePaste');
  els.pipelinePasteBtn.disabled = running || !online || inFlight.has('pipelinePaste');
  els.pipelineCancelBtn.hidden = !running;
  els.pipelineCancelBtn.disabled = !online || inFlight.has('pipelineCancel');

  let message;
  if (pipelineError) {
    message = pipelineError;
  } else if (liveStatus === 'idle') {
    message = pipeline.apiKeyConfigured
      ? 'Конвейер готов. Укажите координаты и радиус — парсер запустится первым, затем сообщения автоматически поступят в текущую очередь.'
      : 'Ключ API Яндекс Карт не задан. Задайте $env:YANDEX_API_KEY="ваш_ключ" в терминале и перезапустите сервер — ключ не сохраняется в файлах проекта.';
  } else if (running) {
    message = `${pipeline.stageLabel || 'Выполняется…'} ${pipeline.message || ''}`.trim();
  } else {
    message = pipeline.message || pipeline.stageLabel || '';
  }
  setText(els.pipelineMessage, message);

  const logs = Array.isArray(pipeline.logs) ? pipeline.logs : [];
  els.pipelineLogsWrap.hidden = logs.length === 0;
  if (logs.length > 0) {
    setText(
      els.pipelineLogs,
      logs.map((entry) => `${entry.level === 'warn' || entry.level === 'error' ? '! ' : '· '}${entry.text}`).join('\n'),
    );
    els.pipelineLogs.scrollTop = els.pipelineLogs.scrollHeight;
  }
}

function renderButtons(next) {
  const actions = next?.actions;
  if (!actions) {
    for (const button of [els.autoBtn, els.startBtn, els.confirmBtn, els.skipBtn, els.stopBtn]) button.disabled = true;
    return;
  }
  const available = online;
  const pipelineRunning =
    Boolean(next?.pipeline?.running) || inFlight.has('pipeline') || inFlight.has('pipelineCancel');
  const advancing =
    inFlight.has('start') ||
    inFlight.has('confirm') ||
    inFlight.has('skip') ||
    inFlight.has('auto');

  els.autoBtn.disabled = !available || !actions.canAuto || advancing || pipelineRunning;
  els.startBtn.disabled = !available || !actions.canStart || advancing || pipelineRunning;
  els.confirmBtn.disabled = !available || !actions.canConfirm || advancing || pipelineRunning;
  els.skipBtn.disabled = !available || !actions.canSkip || advancing || pipelineRunning;
  els.stopBtn.disabled = !available || !actions.canStop || inFlight.has('stop') || pipelineRunning;

  els.startBtn.classList.toggle('btn-primary', Boolean(actions.canStart));
  els.startBtn.classList.toggle('btn-outline', !actions.canStart);
  els.confirmBtn.classList.toggle('btn-primary', Boolean(actions.canConfirm));
  els.confirmBtn.classList.toggle('btn-outline', !actions.canConfirm);
  els.stopBtn.setAttribute('aria-busy', String(inFlight.has('stop') || next.phase === 'stopping'));

  const autoRunning = next.phase === 'working' && next.mode === 'auto';
  els.autoBtn.classList.toggle('is-running', autoRunning || inFlight.has('auto'));
  if (!actions.canAuto && next.counts.remaining === 0) {
    setText(els.autoBtnTitle, next.mode === 'auto' ? 'Автоотправка завершена' : 'Все контакты обработаны');
    setText(
      els.autoBtnSub,
      next.mode === 'auto'
        ? 'Оставшиеся сообщения запланированы в WhatsApp'
        : 'Оставшихся для автоотправки контактов нет',
    );
  } else if (autoRunning || inFlight.has('auto')) {
    setText(els.autoBtnTitle, 'Автоотправка идёт…');
    setText(els.autoBtnSub, 'Текущее сообщение планируется; «Остановить» завершит его и встанет перед следующим');
  } else if (next.mode === 'auto' && (next.phase === 'paused' || next.phase === 'error')) {
    setText(els.autoBtnTitle, 'Продолжить автоотправку на 09:00');
    setText(els.autoBtnSub, 'Продолжить с текущего контакта и запланировать оставшиеся сообщения');
  } else {
    setText(els.autoBtnTitle, 'Автоотправка на 09:00');
    setText(els.autoBtnSub, 'Автоматически запланировать оставшиеся сообщения через WhatsApp');
  }
}

function render(next, previous) {
  state = next;
  els.offlineAlert.hidden = true;
  updateBridge(next.bridge);
  renderProgress(next);
  renderContact(next, previous);
  renderMessage(next, previous);
  renderQueue(next);
  const hint = hintFor(next, next.current);
  els.stageRow.dataset.mode = hint.mode;
  els.stageSpinner.hidden = !hint.spin;
  setText(els.currentHint, hint.text);
  setText(els.actionNote, actionNoteFor(next.phase, next.current, next.mode));
  showActionError();
  renderButtons(next);
  renderPipeline(next.pipeline);
}

function renderOffline() {
  els.offlineAlert.hidden = false;
  renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: false, logs: [] });
  if (state) {
    renderButtons(state);
  } else {
    setText(
      els.currentHint,
      'Нет связи с локальным сервером. Запустите его командой npm start и дождитесь переподключения.',
    );
    els.stageSpinner.hidden = true;
    els.stageRow.dataset.mode = 'error';
  }
}

async function act(kind, body = {}) {
  if (inFlight.has(kind)) return;
  if (!online) {
    actionError = 'Нет связи с локальным сервером. Дождитесь переподключения и повторите действие.';
    showActionError();
    return;
  }
  const previous = state;
  inFlight.add(kind);
  actionError = null;
  showActionError();
  if (state) renderButtons(state);
  try {
    const response = await fetch(`/api/${kind}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sender-Request': '1',
      },
      body: JSON.stringify(body),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || !payload?.ok) {
      actionError = payload?.error?.message || `Не удалось выполнить действие (HTTP ${response.status}).`;
    } else if (payload.state) {
      online = true;
      render(payload.state, previous);
    }
  } catch {
    actionError = 'Нет связи с локальным сервером. Проверьте, что приложение запущено, и повторите действие.';
  } finally {
    inFlight.delete(kind);
    showActionError();
    if (state) renderButtons(state);
  }
}

els.startBtn.addEventListener('click', () => {
  void act('start');
});

els.autoBtn.addEventListener('click', () => {
  const remaining = state?.counts?.remaining ?? 0;
  const ok = window.confirm(
    `Включить автоотправку по оставшимся контактам (${remaining})? Система автоматически откроет каждый чат, вставит текст и создаст запланированные сообщения в WhatsApp. Сейчас сообщения не отправляются: WhatsApp отправит их в назначенное им время (по умолчанию 09:00). Продолжить?`,
  );
  if (ok) void act('auto');
});

els.confirmBtn.addEventListener('click', () => {
  if (!state?.current || state.current.status !== 'prepared') return;
  void act('confirm', { contactId: state.current.id });
});

els.skipBtn.addEventListener('click', () => {
  const current = state?.current;
  if (!current) return;
  const preparedNote =
    current.status === 'prepared'
      ? ' Текст останется в поле ввода WhatsApp и не будет отправлен автоматически.'
      : '';
  const ok = window.confirm(
    `Пропустить контакт «${current.organization}»?${preparedNote} Он будет отмечен как пропущенный, и откроется следующий контакт.`,
  );
  if (ok) void act('skip', { contactId: current.id });
});

els.stopBtn.addEventListener('click', () => {
  void act('stop');
});

for (const input of [els.pipelineLat, els.pipelineLon]) {
  input.addEventListener('input', () => {
    if (!els.pipelinePasteNote.hidden) showPasteNote(null, '');
  });
}

els.pipelinePasteBtn.addEventListener('click', async () => {
  if (!online || inFlight.has('pipelinePaste') || state?.pipeline?.running) return;
  inFlight.add('pipelinePaste');
  renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: true, logs: [] });
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      showPasteNote(
        'error',
        'Браузер не предоставляет доступ к буферу обмена. Скопируйте координаты и вставьте числа в поля вручную.',
      );
      return;
    }
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch (error) {
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      showPasteNote(
        'error',
        denied
          ? 'Браузер не разрешил прочитать буфер обмена. Разрешите доступ к буферу для этой страницы и повторите.'
          : 'Не удалось прочитать буфер обмена. Скопируйте координаты ещё раз и повторите.',
      );
      return;
    }
    if (state?.pipeline?.running) return;
    const parsed = parseCoordinateText(text);
    if (!parsed.ok) {
      showPasteNote('error', parsed.message);
      return;
    }
    els.pipelineLat.value = parsed.latText;
    els.pipelineLon.value = parsed.lonText;
    showPasteNote(
      'success',
      `Координаты вставлены из буфера: ${parsed.latText}, ${parsed.lonText}. Проверьте поля и запускайте конвейер.`,
    );
  } finally {
    inFlight.delete('pipelinePaste');
    renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: true, logs: [] });
  }
});

els.pipelineForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!online || inFlight.has('pipeline') || state?.pipeline?.running) return;
  if (!els.pipelineForm.reportValidity()) return;
  const payload = {
    lat: Number(els.pipelineLat.value),
    lon: Number(els.pipelineLon.value),
    radius: Number(els.pipelineRadius.value),
    query: els.pipelineQuery.value.trim() || 'отели',
    autoStart: true,
  };
  const ok = window.confirm(
    'Запустить yandex_hotels.py, затем сформировать сообщения по messages.toml и сразу включить автоотправку? Текущая очередь будет заменена новой; её сохранённая копия останется в папке data/backups.',
  );
  if (!ok) return;
  pipelineError = null;
  showPasteNote(null, '');
  inFlight.add('pipeline');
  renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: true, logs: [] });
  if (state) renderButtons(state);
  try {
    const response = await fetch('/api/pipeline/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sender-Request': '1' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data?.ok) {
      pipelineError = data?.error?.message || `Не удалось запустить конвейер (HTTP ${response.status}).`;
    } else {
      online = true;
      if (data.state) render(data.state, state);
    }
  } catch {
    pipelineError = 'Нет связи с локальным сервером. Проверьте, что приложение запущено, и повторите запуск.';
  } finally {
    inFlight.delete('pipeline');
    renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: true, logs: [] });
    if (state) renderButtons(state);
  }
});

els.pipelineCancelBtn.addEventListener('click', async () => {
  if (!online || inFlight.has('pipelineCancel')) return;
  inFlight.add('pipelineCancel');
  pipelineError = null;
  renderPipeline(state?.pipeline || { status: 'running', apiKeyConfigured: true, logs: [] });
  if (state) renderButtons(state);
  try {
    const response = await fetch('/api/pipeline/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sender-Request': '1' },
      body: '{}',
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data?.ok) {
      pipelineError = data?.error?.message || `Не удалось отменить конвейер (HTTP ${response.status}).`;
    } else if (data.state) {
      online = true;
      render(data.state, state);
    }
  } catch {
    pipelineError = 'Нет связи с локальным сервером. Не удалось отправить команду отмены.';
  } finally {
    inFlight.delete('pipelineCancel');
    renderPipeline(state?.pipeline || { status: 'idle', apiKeyConfigured: true, logs: [] });
    if (state) renderButtons(state);
  }
});

const source = new EventSource('/api/events');

source.addEventListener('state', (event) => {
  try {
    const next = JSON.parse(event.data);
    const wasOnline = online;
    online = true;
    els.offlineAlert.hidden = true;
    render(next, state);
    if (!wasOnline) renderButtons(next);
  } catch {
    // Повреждённое событие не должно ломать интерфейс; следующее состояние придёт по SSE.
  }
});

source.onopen = () => {
  const wasOnline = online;
  online = true;
  els.offlineAlert.hidden = true;
  if (state) renderPipeline(state.pipeline);
  if (!wasOnline && state) renderButtons(state);
};

source.onerror = () => {
  online = false;
  renderOffline();
};

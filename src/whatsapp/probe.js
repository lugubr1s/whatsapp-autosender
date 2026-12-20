/**
 * Эта функция целиком выполняется внутри вкладки WhatsApp Web.
 * Она не хранит внешних ссылок и не использует сгенерированные CSS-классы:
 * только устойчивые id-ориентиры, ARIA-роли, contenteditable и title/текст.
 */
export function waProbe(payload) {
  const { action, token = '', expected = {} } = payload || {};
  const MARK = 'data-sender-probe';

  const visible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    return true;
  };

  const clearMarks = () => {
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
  };

  const normTitle = (value) =>
    String(value ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();

  const findSearchBox = () => {
    const side = document.querySelector('#side');
    const scope = side && visible(side) ? side : document;
    const out = [];
    const add = (el) => {
      if (el && !out.includes(el)) out.push(el);
    };
    for (const el of scope.querySelectorAll(
      'input[type="search"], input[role="searchbox"], input[role="textbox"], input[data-tab="3"], [contenteditable="true"][role="textbox"], [contenteditable="true"][data-tab="3"]',
    )) {
      add(el);
    }
    for (const el of scope.querySelectorAll('[contenteditable="true"][aria-label], input[aria-label]')) {
      const label = el.getAttribute('aria-label') || '';
      if (/search|поиск|buscar|recherch|such|pesquis|tìm kiếm|بحث|検索|검색|cari/i.test(label)) add(el);
    }
    if (scope === document) {
      for (const el of document.querySelectorAll('input[type="search"], input[role="searchbox"]')) add(el);
    }
    return (
      out.find(
        (el) =>
          visible(el) &&
          !el.closest('#main, footer, #pane-side') &&
          !el.disabled &&
          el.getAttribute('aria-disabled') !== 'true' &&
          el.getAttribute('contenteditable') !== 'false',
      ) || null
    );
  };

  const findPane = () => {
    const pane = document.querySelector('#pane-side');
    if (pane && visible(pane)) return pane;
    for (const el of document.querySelectorAll('[role="grid"], [role="list"], [aria-label]')) {
      if (el.closest('#main')) continue;
      const label = el.getAttribute('aria-label') || '';
      if (/chat list|список чатов|список чатів|lista de chats|chatliste/i.test(label) && visible(el)) return el;
    }
    return null;
  };

  const looksLikeQr = () => {
    for (const el of document.querySelectorAll(
      '[data-testid="qrcode"], [data-ref] canvas, canvas[aria-label*="qr" i], canvas[aria-label*="qr-код" i], [aria-label*="scan this qr" i], [aria-label*="отсканир" i]',
    )) {
      if (visible(el)) return true;
    }
    const text = String(document.body?.innerText || '').slice(0, 6000);
    return /scan (the |this )?qr|отсканир\w*|используйте whatsapp на телефоне|use whatsapp on your phone|link with a phone|привяжите телефон/i.test(
      text,
    );
  };

  const readyInfo = () => {
    const search = findSearchBox();
    const pane = findPane();
    const ready = Boolean(search && pane);
    return {
      ready,
      qr: ready ? false : looksLikeQr(),
      hasSearch: Boolean(search),
      hasPane: Boolean(pane),
      title: document.title,
    };
  };

  const markSearch = () => {
    const search = findSearchBox();
    if (!search) return false;
    search.setAttribute(MARK, `search-${token}`);
    return true;
  };

  const rowTitle = (row) => {
    const primary = row.querySelector('[data-testid="cell-frame-title"]');
    if (primary) {
      const value =
        primary.getAttribute('title') ||
        primary.querySelector('[title]')?.getAttribute('title') ||
        primary.innerText.split('\n').map((line) => line.trim()).find(Boolean);
      if (value) return String(value).trim().slice(0, 300);
    }
    for (const el of row.querySelectorAll('span[title]')) {
      if (!visible(el)) continue;
      const value = el.getAttribute('title');
      if (value && value.trim()) return value.trim().slice(0, 300);
    }
    for (const el of row.querySelectorAll('[title]')) {
      if (!visible(el)) continue;
      const value = el.getAttribute('title');
      if (value && value.trim()) return value.trim().slice(0, 300);
    }
    for (const el of row.querySelectorAll('span[dir="auto"]')) {
      if (!visible(el)) continue;
      const value = el.innerText.trim();
      if (value) return value.slice(0, 300);
    }
    return (
      String(row.innerText || '')
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean) || ''
    ).slice(0, 300);
  };

  const scanChats = () => {
    const pane = findPane();
    if (!pane) return { ok: false, rows: [], matches: [] };
    const semantic = Array.from(
      pane.querySelectorAll(
        '[role="listitem"], [role="row"], [role="gridcell"], [role="option"], [role="button"], [data-testid="cell-frame-container"]',
      ),
    ).filter(visible);
    // Оставляем внешние контейнеры строк, чтобы вложенные роли не давали дублей.
    const candidates = semantic.filter(
      (el) => !semantic.some((other) => other !== el && other.contains(el)),
    );
    const rows = candidates.map((el) => ({ el, title: rowTitle(el) }));
    const names = Array.isArray(expected.names) && expected.names.length > 0
      ? expected.names
      : [expected.orgNorm || normTitle(expected.organization || '')].filter(Boolean);
    const phoneDigits = expected.phoneDigits || '';
    const matches = [];
    for (const { el, title } of rows) {
      if (!title) continue;
      const nameMatch = names.includes(normTitle(title));
      const phoneMatch =
        Boolean(phoneDigits) && title.replace(/\D/g, '') === phoneDigits;
      if (!nameMatch && !phoneMatch) continue;
      const marker = `${token}-${matches.length}`;
      el.setAttribute(MARK, marker);
      matches.push({
        title,
        marker,
        via: phoneMatch ? 'phone' : 'name',
        alsoName: Boolean(nameMatch),
      });
    }
    return {
      ok: true,
      rows: rows.map((row) => row.title).filter(Boolean).slice(0, 30),
      matches,
    };
  };

  const headerTitle = (main) => {
    const header = main?.querySelector('header');
    if (!header || !visible(header)) return '';
    const preferred = header.querySelector('[data-testid="conversation-info-header-chat-title"]');
    if (preferred && visible(preferred)) {
      const value = preferred.getAttribute('title') || preferred.innerText.trim();
      if (value) return value.trim().slice(0, 300);
    }
    for (const el of header.querySelectorAll('span[title]')) {
      if (!visible(el)) continue;
      const value = el.getAttribute('title');
      if (value && value.trim()) return value.trim().slice(0, 300);
    }
    for (const el of header.querySelectorAll('[title]')) {
      if (!visible(el)) continue;
      const value = el.getAttribute('title');
      if (value && value.trim()) return value.trim().slice(0, 300);
    }
    for (const el of header.querySelectorAll('span[dir="auto"]')) {
      if (!visible(el)) continue;
      const value = el.innerText.trim();
      if (value) return value.slice(0, 300);
    }
    return '';
  };

  const findComposer = (main) => {
    if (!main || !visible(main)) return null;
    const usable = (el) =>
      visible(el) &&
      el.getAttribute('contenteditable') !== 'false' &&
      el.getAttribute('aria-disabled') !== 'true' &&
      !el.closest('[inert], [aria-disabled="true"]');
    const all = Array.from(
      main.querySelectorAll('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]'),
    ).filter(usable);
    return (
      all.find((el) => el.closest('footer')) ||
      all.find((el) =>
        el.matches(
          '[role="textbox"], [data-lexical-editor="true"], [data-testid="conversation-compose-box-input"]',
        ),
      ) ||
      null
    );
  };

  const textWithBreaks = (node) => {
    let out = '';
    for (const child of node.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue;
      else if (child.nodeType === 1) {
        if (child.tagName === 'BR') out += '\n';
        else out += textWithBreaks(child);
      }
    }
    return out;
  };

  // Lexical в WhatsApp хранит строки как <p>, а после перезагрузки innerText
  // добавляет лишние пустые строки между абзацами. Собираем канонический текст
  // из абзацев: один <p> — одна строка, пустой <p><br></p> — пустая строка.
  const composerValue = (composer) => {
    if (!composer) return '';
    const elements = Array.from(composer.children);
    const hasLooseText = Array.from(composer.childNodes).some(
      (node) => node.nodeType === 3 && node.nodeValue.trim() !== '',
    );
    if (
      !hasLooseText &&
      elements.length > 0 &&
      elements.every((child) => child.tagName === 'P' || child.tagName === 'DIV')
    ) {
      return elements
        .map((paragraph) => {
          const onlyPlaceholders =
            paragraph.children.length > 0 &&
            Array.from(paragraph.childNodes).every(
              (node) =>
                (node.nodeType === 3 && node.nodeValue === '') ||
                (node.nodeType === 1 && node.tagName === 'BR'),
            );
          if (onlyPlaceholders) return '';
          return textWithBreaks(paragraph).replace(/\n$/, '');
        })
        .join('\n');
    }
    return String(composer.innerText ?? composer.textContent ?? '');
  };

  const mainInfo = () => {
    const main = document.querySelector('#main');
    if (!main || !visible(main)) {
      return {
        mainVisible: false,
        headerTitle: '',
        composerFound: false,
        composerText: '',
      };
    }
    const title = headerTitle(main);
    const composer = findComposer(main);
    if (composer) composer.setAttribute(MARK, `composer-${token}`);
    return {
      mainVisible: true,
      headerTitle: title,
      composerFound: Boolean(composer),
      composerText: composerValue(composer),
    };
  };

  const footerButtons = () => {
    const footer = document.querySelector('#main footer');
    if (!footer || !visible(footer)) return [];
    return Array.from(footer.querySelectorAll('button, [role="button"]')).filter(
      (el) =>
        visible(el) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        !el.closest('[inert], [aria-disabled="true"]'),
    );
  };

  const labelOf = (el) =>
    String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || '').trim();
  const SEND_ONLY_LABEL =
    /^(send|отправить|отправка|envoyer|senden|enviar|inviare|wyslij|wyślij|gönder)$/i;
  const SCHEDULE_LABEL =
    /schedule|заплан|позже|planif|program|programar|agendar|planifier|计划|جدول/i;

  const findScheduleTrigger = () => {
    const buttons = footerButtons();
    const tab11 = buttons.filter((el) => el.getAttribute('data-tab') === '11');
    // В WhatsApp рядом с немедленной отправкой стоят две кнопки data-tab="11":
    // первая — планирование, вторая — отправка. Вторую мы не нажимаем никогда.
    if (tab11.length >= 2 && !SEND_ONLY_LABEL.test(labelOf(tab11[0]))) return tab11[0];
    const explicit = buttons.find((el) => SCHEDULE_LABEL.test(labelOf(el)));
    if (explicit && !SEND_ONLY_LABEL.test(labelOf(explicit))) return explicit;
    return null;
  };

  const findScheduleDialog = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(visible);
    return (
      dialogs.find((dialog) =>
        dialog.querySelector(
          '[data-testid="schedule_time_picker_modal"], [data-testid="schedule_time_picker_submit_container"]',
        ),
      ) ||
      dialogs.find((dialog) => SCHEDULE_LABEL.test(dialog.getAttribute('aria-label') || '')) ||
      null
    );
  };

  const findScheduleSubmit = (dialog) => {
    if (!dialog) return null;
    const container = dialog.querySelector('[data-testid="schedule_time_picker_submit_container"]');
    const preferred = container?.querySelector('button, [role="button"]');
    if (preferred && visible(preferred)) return preferred;
    const buttons = Array.from(dialog.querySelectorAll('button, [role="button"]')).filter(visible);
    return (
      buttons
        .reverse()
        .find(
          (button) =>
            !/^(close|закрыть|select date|select time|выбрать дату|выбрать время)/i.test(labelOf(button)),
        ) || null
    );
  };

  const findNewChatDrawer = () => {
    const drawer = document.querySelector('[data-testid="new-chat-drawer"]');
    return drawer && visible(drawer) ? drawer : null;
  };

  const findNewChatDrawerInput = () => {
    const drawer = findNewChatDrawer();
    if (!drawer) return null;
    return (
      Array.from(
        drawer.querySelectorAll(
          'input[role="textbox"], input[type="text"], input[type="search"], [contenteditable="true"][role="textbox"]',
        ),
      ).find((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') || null
    );
  };

  const findNewChatTrigger = () => {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
      (el) =>
        visible(el) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        !el.closest('[data-testid="new-chat-drawer"]'),
    );
    const explicit = buttons.find((el) =>
      /new chat|новый чат|новое сообщение|new conversation|nuevo chat|nouvelle discussion|neuer chat|nowy czat|yeni sohbet|新聊天|محادثة جديدة/i.test(
        labelOf(el),
      ),
    );
    if (explicit) return explicit;
    // Структурный запасной вариант для другой локали: кнопка создания чата
    // в шапке боковой панели имеет data-tab="2" и SVG-иконку.
    return (
      buttons.find(
        (el) =>
          el.closest('#side') &&
          el.getAttribute('data-tab') === '2' &&
          Boolean(el.querySelector('svg')),
      ) || null
    );
  };

  const newChatRowTitle = (row) => {
    const direct = row.getAttribute('title');
    if (direct && direct.trim()) return direct.trim().slice(0, 300);
    for (const child of row.querySelectorAll('[title]')) {
      if (!visible(child)) continue;
      const value = child.getAttribute('title');
      if (value && value.trim()) return value.trim().slice(0, 300);
    }
    return rowTitle(row);
  };

  const scanNewChat = (expected = {}) => {
    const drawer = findNewChatDrawer();
    if (!drawer) return { ok: false, rows: [], matches: [] };
    const semantic = Array.from(
      drawer.querySelectorAll(
        '[role="listitem"], [role="row"], [role="button"], [data-testid="cell-frame-container"]',
      ),
    ).filter(visible);
    const candidates = semantic.filter(
      (el) => !semantic.some((other) => other !== el && other.contains(el)),
    );
    const rows = candidates.map((el) => ({ el, title: newChatRowTitle(el) }));
    const names = Array.isArray(expected.names) && expected.names.length > 0
      ? expected.names
      : [expected.orgNorm || normTitle(expected.organization || '')].filter(Boolean);
    const phoneDigits = expected.phoneDigits || '';
    const matches = [];
    for (const { el, title } of rows) {
      if (!title) continue;
      const nameMatch = names.includes(normTitle(title));
      const phoneMatch = Boolean(phoneDigits) && title.replace(/\D/g, '') === phoneDigits;
      if (!nameMatch && !phoneMatch) continue;
      const marker = `newchat-${token}-${matches.length}`;
      el.setAttribute(MARK, marker);
      matches.push({ title, marker, via: phoneMatch ? 'phone' : 'name' });
    }
    return {
      ok: true,
      rows: rows.map((row) => row.title).filter(Boolean).slice(0, 30),
      matches,
    };
  };

  if (action === 'ready') return readyInfo();
  if (action === 'search') {
    clearMarks();
    return markSearch();
  }
  if (action === 'chats') {
    clearMarks();
    return scanChats();
  }
  if (action === 'main') {
    clearMarks();
    return mainInfo();
  }
  if (action === 'scheduleTrigger') {
    clearMarks();
    const trigger = findScheduleTrigger();
    if (trigger) trigger.setAttribute(MARK, `schedule-trigger-${token}`);
    return { found: Boolean(trigger), label: trigger ? labelOf(trigger) : '' };
  }
  if (action === 'scheduleDialog') {
    clearMarks();
    const dialog = findScheduleDialog();
    const submit = findScheduleSubmit(dialog);
    if (submit) submit.setAttribute(MARK, `schedule-submit-${token}`);
    return {
      open: Boolean(dialog),
      submitFound: Boolean(submit),
      submitDisabled: submit
        ? Boolean(submit.disabled) ||
          submit.getAttribute('aria-disabled') === 'true' ||
          Boolean(submit.closest('[aria-disabled="true"]'))
        : true,
      label: dialog ? dialog.getAttribute('aria-label') || '' : '',
    };
  }
  if (action === 'scheduleStatus') {
    const main = document.querySelector('#main');
    const composer = findComposer(main);
    return {
      dialogOpen: Boolean(findScheduleDialog()),
      composerFound: Boolean(composer),
      composerText: composerValue(composer),
    };
  }
  if (action === 'newChatTrigger') {
    clearMarks();
    const trigger = findNewChatTrigger();
    if (trigger) trigger.setAttribute(MARK, `new-chat-trigger-${token}`);
    return { found: Boolean(trigger), label: trigger ? labelOf(trigger) : '' };
  }
  if (action === 'newChatSearch') {
    clearMarks();
    const drawer = findNewChatDrawer();
    const input = findNewChatDrawerInput();
    if (input) input.setAttribute(MARK, `new-chat-search-${token}`);
    return {
      open: Boolean(drawer),
      inputFound: Boolean(input),
      value: input ? String(input.value ?? input.innerText ?? '') : '',
    };
  }
  if (action === 'newChatMatches') {
    clearMarks();
    return scanNewChat(expected);
  }
  return { error: 'unknown-action' };
}

export function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function normalizeDraftText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\u2060]/g, '')
    .replace(/\u00a0/g, ' ');
}

export function isDraftEmpty(value) {
  return normalizeDraftText(value).trim() === '';
}

export function draftsEqual(actual, expected) {
  const a = normalizeDraftText(actual).replace(/\n+$/g, '');
  const b = normalizeDraftText(expected).replace(/\n+$/g, '');
  return a === b;
}

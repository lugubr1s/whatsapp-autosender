import fs from 'node:fs';
import path from 'node:path';

export class ImportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
  }
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Извлекает встроенный JSON из страницы, созданной прежним генератором
 * (whatsapp_leads_template.html → <script id="leads-data">).
 */
export function extractLeadsPayload(html) {
  if (typeof html !== 'string' || !html.trim()) {
    throw new ImportError('IMPORT_EMPTY', 'Файл пуст.');
  }
  const match = html.match(
    /<script\b[^>]*\bid\s*=\s*["']leads-data["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!match) {
    throw new ImportError(
      'IMPORT_NO_DATA',
      'В HTML не найден блок <script id="leads-data">. Нужна готовая страница со списком контактов, созданная по шаблону WhatsApp-помощника.',
    );
  }
  const raw = match[1].trim();
  if (!raw || raw === '__LEADS_JSON__') {
    throw new ImportError(
      'IMPORT_UNFILLED_TEMPLATE',
      'Это незаполненный шаблон: вместо данных в нём стоит __LEADS_JSON__. Укажите готовую страницу, например hotels_gudauta_leads.html.',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ImportError(
      'IMPORT_BAD_JSON',
      'Блок leads-data повреждён: JSON не разбирается. Файл не изменялся.',
    );
  }
  return parsed;
}

/**
 * Универсальное преобразование карточек прежнего WhatsApp-помощника в очередь.
 * Использует только данные, встроенные в страницу: название, основной телефон
 * и уже подготовленный персональный текст. Ничего не отправляет и не меняет
 * исходный HTML.
 */
export function contactsFromLeadsData(data, { sourceName = '' } = {}) {
  const leads = Array.isArray(data) ? data : data?.leads;
  if (!Array.isArray(leads)) {
    throw new ImportError(
      'IMPORT_BAD_SHAPE',
      'В данных страницы нет массива leads. Ожидался формат, который создаёт прежний WhatsApp-помощник.',
    );
  }
  if (leads.length === 0) {
    throw new ImportError('IMPORT_NO_LEADS', 'В странице нет ни одного контакта для очереди.');
  }

  const ids = new Set();
  const contacts = leads.map((lead, index) => {
    if (!lead || typeof lead !== 'object' || Array.isArray(lead)) {
      throw new ImportError('IMPORT_BAD_LEAD', `Карточка №${index + 1} повреждена: ожидался объект.`);
    }
    const objects = Array.isArray(lead.objects) ? lead.objects : [];
    const primaryObject = objects.find((item) => item && typeof item === 'object');
    const organizationRaw =
      typeof lead.name === 'string'
        ? lead.name
        : typeof lead.organization === 'string'
          ? lead.organization
          : typeof primaryObject?.name === 'string'
            ? primaryObject.name
            : '';
    const organization = organizationRaw.trim();

    const aliases = [];
    for (const value of [lead.name, ...objects.map((item) => item?.name)]) {
      const alias = cleanText(value);
      if (alias && alias !== organization && !aliases.includes(alias)) aliases.push(alias);
    }

    let phone = '';
    if (Array.isArray(lead.phones) && lead.phones.length > 0) {
      const primaryPhone = lead.phones.find((item) => item && typeof item === 'object') ?? {};
      const original = cleanText(primaryPhone.original);
      const digits = String(primaryPhone.digits ?? '').replace(/\D/g, '');
      phone = original || (digits ? `+${digits}` : '');
    } else if (typeof lead.phone === 'string') {
      phone = lead.phone;
    }
    if (!phone && Array.isArray(lead.invalid_phones) && lead.invalid_phones.length > 0) {
      phone = cleanText(lead.invalid_phones[0]?.original) || String(lead.invalid_phones[0]?.original ?? '');
    }

    const rawId = cleanText(lead.key) || cleanText(lead.id) || `contact-${String(index + 1).padStart(3, '0')}`;
    if (ids.has(rawId)) {
      throw new ImportError('IMPORT_DUPLICATE_ID', `В списке повторяется идентификатор карточки «${rawId}».`);
    }
    ids.add(rawId);

    return {
      id: rawId,
      organization,
      phone,
      message: typeof lead.message === 'string' ? lead.message : '',
      aliases,
      status: 'pending',
      lastAttemptAt: null,
      error: null,
    };
  });

  return {
    sourceName: sourceName ? path.basename(sourceName) : '',
    contacts,
    meta: data && !Array.isArray(data) && data.meta && typeof data.meta === 'object' ? data.meta : {},
  };
}

export function importLeadsHtml(html, options = {}) {
  const payload = extractLeadsPayload(html);
  return contactsFromLeadsData(payload, options);
}

export function importLeadsFile(filePath) {
  let html;
  try {
    html = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new ImportError('IMPORT_IO', `Не удалось прочитать файл ${filePath}: ${error.message}`);
  }
  return importLeadsHtml(html, { sourceName: filePath });
}

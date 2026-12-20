import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { AppError, ERROR_TEXT } from './errors.js';

/**
 * Приводит номер к E.164 и отдельно возвращает цифры для поиска в WhatsApp.
 * Буквы, несколько «+», расширения и слишком короткие номера отклоняются.
 */
export function normalizePhone(raw, { defaultCountry = 'RU' } = {}) {
  if (typeof raw !== 'string') {
    throw new AppError('INVALID_PHONE', ERROR_TEXT.INVALID_PHONE(String(raw ?? '')));
  }
  const input = raw.replace(/[\u00a0\u202f]/g, ' ').trim();
  const plusCount = (input.match(/\+/g) || []).length;
  if (
    !input ||
    !/^\+?[\d\s().-]+$/.test(input) ||
    plusCount > 1 ||
    (plusCount === 1 && !input.startsWith('+'))
  ) {
    throw new AppError('INVALID_PHONE', ERROR_TEXT.INVALID_PHONE(raw));
  }

  let parsed;
  try {
    parsed = parsePhoneNumberFromString(input, defaultCountry);
  } catch {
    parsed = undefined;
  }
  if (!parsed || !parsed.isValid()) {
    throw new AppError('INVALID_PHONE', ERROR_TEXT.INVALID_PHONE(raw));
  }
  return {
    e164: parsed.number,
    digits: parsed.number.replace(/^\+/, ''),
    country: parsed.country,
  };
}


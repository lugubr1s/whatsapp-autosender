const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function normalizeNumberText(raw) {
  let text = String(raw).trim().replace(',', '.');
  if (text.startsWith('+')) text = text.slice(1);
  return text;
}

function toCoordinate(raw) {
  const text = normalizeNumberText(raw);
  if (!NUMBER_RE.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? { value, text } : null;
}

/**
 * Разбирает координаты, скопированные обычно из Яндекс Карт или другого
 * геосервиса: «61.713501, 30.670850». Первое число — широта, второе — долгота.
 *
 * Поддерживаются разделители «,», «;», пробелы и переносы строк, десятичная
 * запятая, отрицательные значения, целые числа и внешние кавычки/скобки.
 * Возвращает либо { ok: true, lat, lon, latText, lonText }, либо
 * { ok: false, code, message }. Поля ввода не изменяются при ошибке.
 */
export function parseCoordinateText(input) {
  let text = String(input ?? '').trim();
  if (!text) {
    return {
      ok: false,
      code: 'EMPTY',
      message: 'Буфер обмена пуст. Скопируйте координаты в формате 61.713501, 30.670850.',
    };
  }

  text = text.replace(/^[\s"'`«»]+|[\s"'`«»]+$/g, '');
  if (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1).trim();

  let latRaw = null;
  let lonRaw = null;

  // Десятичная запятая: «61,713501, 30,670850» или «61,713501; 30,670850».
  const decimalComma = text.match(
    /^([+-]?\d{1,3}),(\d+)\s*(?:[,;]\s*|\s+)([+-]?\d{1,3}),(\d+)$/,
  );
  if (decimalComma) {
    latRaw = `${decimalComma[1]}.${decimalComma[2]}`;
    lonRaw = `${decimalComma[3]}.${decimalComma[4]}`;
  } else {
    const tokens = text.split(/[;,\s]+/).filter(Boolean);
    if (tokens.length !== 2) {
      return {
        ok: false,
        code: 'INVALID_FORMAT',
        message:
          'Не удалось распознать координаты. Нужны два числа — широта и долгота, например: 61.713501, 30.670850.',
      };
    }
    [latRaw, lonRaw] = tokens;
  }

  const lat = toCoordinate(latRaw);
  const lon = toCoordinate(lonRaw);
  if (!lat || !lon) {
    return {
      ok: false,
      code: 'INVALID_FORMAT',
      message:
        'Не удалось распознать координаты. Нужны два числа — широта и долгота, например: 61.713501, 30.670850.',
    };
  }
  if (lat.value < -90 || lat.value > 90 || lon.value < -180 || lon.value > 180) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE',
      message:
        'Координаты вне диапазона. Широта должна быть от −90 до 90, долгота — от −180 до 180.',
    };
  }

  return {
    ok: true,
    lat: lat.value,
    lon: lon.value,
    latText: lat.text,
    lonText: lon.text,
  };
}

import { chromium } from 'playwright';
import { AppError, ERROR_TEXT } from '../errors.js';

export function urlMatchesTarget(pageUrl, targetUrl) {
  let page;
  let target;
  try {
    page = new URL(pageUrl);
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (page.origin !== target.origin) return false;
  const targetPath = target.pathname.replace(/\/+$/, '') || '/';
  const pagePath = page.pathname.replace(/\/+$/, '') || '/';
  if (targetPath === '/') return true;
  return pagePath === targetPath || pagePath.startsWith(`${targetPath}/`);
}

/**
 * Тонкая обёртка над уже работающим Chrome через CDP.
 * Сессия никогда не запускает браузер, не создаёт контексты и не вызывает browser.close().
 */
export class ChromeSession {
  constructor({ cdpUrl, whatsappUrl, timeouts, logger = console, onBridgeChange = () => {} }) {
    this.cdpUrl = cdpUrl;
    this.whatsappUrl = whatsappUrl;
    this.timeouts = timeouts;
    this.logger = logger;
    this.browser = null;
    this.connecting = null;
    this.onBridgeChange = onBridgeChange;
    this.bridge = {
      status: 'unknown',
      message: null,
      checkedAt: null,
    };
  }

  getBridgeStatus() {
    return { ...this.bridge };
  }

  #setBridge(status, message = null) {
    this.bridge = {
      status,
      message,
      checkedAt: new Date().toISOString(),
    };
    try {
      this.onBridgeChange(this.getBridgeStatus());
    } catch (error) {
      this.logger?.error?.('[chrome] Ошибка обработчика состояния подключения:', error);
    }
  }

  isConnected() {
    return Boolean(this.browser && this.browser.isConnected());
  }

  async connect() {
    if (this.isConnected()) return this.browser;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      let browser;
      try {
        browser = await chromium.connectOverCDP(this.cdpUrl, {
          timeout: this.timeouts.cdpConnectMs,
        });
      } catch (error) {
        this.browser = null;
        this.#setBridge('disconnected', ERROR_TEXT.CHROME_UNAVAILABLE(this.cdpUrl));
        this.logger?.warn?.(
          `[chrome] Не удалось подключиться к ${this.cdpUrl}: ${error?.message || error}`,
        );
        throw new AppError('CHROME_UNAVAILABLE', ERROR_TEXT.CHROME_UNAVAILABLE(this.cdpUrl), {
          cause: error,
        });
      }

      this.browser = browser;
      browser.on('disconnected', () => {
        if (this.browser === browser) {
          this.browser = null;
          this.#setBridge('disconnected', ERROR_TEXT.CHROME_DISCONNECTED);
          this.logger?.warn?.('[chrome] Соединение с Chrome потеряно.');
        }
      });
      this.#setBridge('connected', null);
      this.logger?.info?.('[chrome] Подключено к уже запущенному Chrome.');
      return browser;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async context() {
    const browser = await this.connect();
    const contexts = browser.contexts();
    if (contexts.length === 0) {
      this.#setBridge('disconnected', ERROR_TEXT.CHROME_DISCONNECTED);
      throw new AppError('CHROME_DISCONNECTED', ERROR_TEXT.CHROME_DISCONNECTED);
    }
    return contexts[0];
  }

  async findWhatsAppPage() {
    const context = await this.context();
    const pages = context.pages().filter((page) => !page.isClosed());
    const page = pages.find((candidate) => urlMatchesTarget(candidate.url(), this.whatsappUrl));
    if (!page) {
      throw new AppError('WA_TAB_NOT_FOUND', ERROR_TEXT.WA_TAB_NOT_FOUND);
    }
    return page;
  }
}

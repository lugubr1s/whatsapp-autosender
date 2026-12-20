import { loadConfig } from './config.js';
import { createApplication } from './app.js';

async function main() {
  const config = loadConfig();
  const app = createApplication(config);
  let url;
  try {
    url = await app.listen();
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(
        `Порт ${config.port} уже занят. Возможно, приложение уже запущено: откройте http://${config.host}:${config.port}/`,
      );
      process.exit(1);
    }
    throw error;
  }

  console.log('');
  console.log('  WhatsApp-помощник — локальный сервер запущен');
  console.log(`  Интерфейс:   ${url}`);
  console.log(`  Chrome CDP:  ${config.cdpUrl}`);
  console.log(`  Данные:      ${config.dataFile}`);
  console.log('  Ручной режим не отправляет. Авторежим планирует отправку через WhatsApp.');
  console.log('  Остановить сервер: Ctrl+C в этом окне.');
  console.log('');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nОстанавливаем локальный сервер. Вкладки Chrome не закрываются.');
    try {
      await app.close();
    } finally {
      // Не вызываем browser.close(): соединение с Chrome просто завершается вместе с процессом.
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  console.error(`Не удалось запустить приложение: ${error.message}`);
  process.exit(1);
});

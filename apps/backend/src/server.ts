import { buildApp } from './api/app.js';

async function main(): Promise<void> {
  const built = await buildApp();
  const { HOST, PORT } = built.services.env;

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ level: 'info', msg: `Received ${signal}; shutting down gracefully` }));
    try {
      await built.close();
      process.exit(0);
    } catch (err) {
      console.error(err);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await built.app.listen({ host: HOST, port: PORT });
  console.log(
    JSON.stringify({
      level: 'info',
      service: 'byjoyce-backend',
      msg: `Byjoyce Cadastro backend listening on http://${HOST}:${PORT}`,
      sqlitePath: built.services.sqlite.dbPath,
      redisMode: built.services.operationalStore.isInMemory ? 'in-memory' : 'redis',
    }),
  );
}

void main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

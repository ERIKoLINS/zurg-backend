import Fastify from 'fastify';
import cors from '@fastify/cors';
import { env } from './config/env.js';
import assistantRoutes from './routes/assistant.js';
import openFinanceRoutes from './routes/openfinance.js';

/**
 * Zurg Finance Backend — servidor HTTP (Fastify 5, ESM).
 *
 * Rotas (contrato Retrofit do app Android, Gson camelCase):
 *   POST /v1/assistant/chat
 *   POST /v1/openfinance/connect-token
 *   GET  /v1/openfinance/accounts
 *   GET  /v1/openfinance/transactions?since=<epochMillis>
 *
 * Todas as credenciais vem de variaveis de ambiente (.env) — ver env.ts.
 */

const app = Fastify({ logger: true });

// O app e nativo (sem uso de CORS por padrao), mas registramos o plugin
// para permitir chamadas de exploracao via navegador/Postman sem bloqueios.
await app.register(cors, { origin: true });

await app.register(assistantRoutes, { prefix: '/v1/assistant' });
await app.register(openFinanceRoutes, { prefix: '/v1/openfinance' });

// Liveness simples (Render/monitoramento). Nao faz parte do contrato do app.
app.get('/health', async () => ({ status: 'ok' }));

async function shutdown(signal: string): Promise<void> {
  app.log.info(`Recebido ${signal}; encerrando servidor...`);
  await app.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: env.port, host: env.host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

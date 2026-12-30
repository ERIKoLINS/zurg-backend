import type { FastifyPluginAsync } from 'fastify';
import {
  createConnectToken,
  fetchAccounts,
  fetchTransactions,
} from '../services/pluggy.js';

/**
 * Rotas Open Finance consumidas pelo app Android (contrato Retrofit):
 * montadas sob o prefixo /v1/openfinance em server.ts.
 *
 *   POST /v1/openfinance/connect-token        -> { accessToken: string | null }
 *   GET  /v1/openfinance/accounts             -> [ RemoteAccountDto ]   (array na raiz)
 *   GET  /v1/openfinance/transactions?since=  -> [ RemoteTransactionDto ] (array na raiz)
 *
 * Sem credenciais da Pluggy no .env: token null e listas vazias (HTTP 200) —
 * comportamento esperado pelo app quando o backend nao configurou Open Finance.
 */

function parseSince(raw: unknown): number | undefined | null {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'string' ? Number(raw) : Number.NaN;
  return Number.isInteger(value) ? value : null; // null = invalido (400)
}

const openFinanceRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/connect-token', async () => {
    const accessToken = await createConnectToken();
    return { accessToken };
  });

  fastify.get('/accounts', async (request, reply) => {
    try {
      return await fetchAccounts();
    } catch (error) {
      request.log.error({ err: error }, 'Falha ao buscar contas na Pluggy');
      return reply
        .code(502)
        .send({ error: 'pluggy_unavailable', message: 'Falha ao consultar a Pluggy' });
    }
  });

  fastify.get('/transactions', async (request, reply) => {
    const query = request.query as { since?: unknown };
    const since = parseSince(query.since);
    if (since === null) {
      return reply
        .code(400)
        .send({ error: 'invalid_since', message: 'Parametro since deve ser um inteiro (epoch millis)' });
    }
    try {
      return await fetchTransactions(since);
    } catch (error) {
      request.log.error({ err: error }, 'Falha ao buscar transacoes na Pluggy');
      return reply
        .code(502)
        .send({ error: 'pluggy_unavailable', message: 'Falha ao consultar a Pluggy' });
    }
  });
};

export default openFinanceRoutes;

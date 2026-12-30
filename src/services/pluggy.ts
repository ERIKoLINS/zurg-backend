import { env, isPluggyConfigured } from '../config/env.js';

/**
 * Cliente da Pluggy (Open Finance) — proxy seguro para o app Android.
 *
 * As credenciais (CLIENT_ID/CLIENT_SECRET) vivem SOMENTE no servidor: o app
 * nunca fala com a Pluggy/instituicao diretamente e nunca recebe segredos —
 * ele consome apenas os DTOs mapeados abaixo (contrato Retrofit do app:
 * Gson camelCase, centavos inteiros, epoch millis UTC, array na raiz).
 */

const PLUGGY_BASE_URL = 'https://api.pluggy.ai';
const REQUEST_TIMEOUT_MS = 15_000;

export type ZurgAccountType =
  | 'CHECKING'
  | 'SAVINGS'
  | 'CREDIT_CARD'
  | 'WALLET'
  | 'INVESTMENT';

export type ZurgTransactionType = 'INCOME' | 'EXPENSE' | 'TRANSFER';

export type ZurgPaymentMethod =
  | 'PIX'
  | 'DEBIT'
  | 'CREDIT'
  | 'CASH'
  | 'TRANSFER'
  | 'BOLETO'
  | 'OTHER';

/** Contrato exato de GET /v1/openfinance/accounts (item do array). */
export interface RemoteAccountDto {
  externalAccountId: string;
  name: string;
  institutionName: string | null;
  type: ZurgAccountType;
  initialBalanceCents: number;
}

/** Contrato exato de GET /v1/openfinance/transactions (item do array). */
export interface RemoteTransactionDto {
  externalTransactionId: string;
  externalAccountId: string;
  description: string;
  amountCents: number;
  type: ZurgTransactionType;
  paymentMethod: ZurgPaymentMethod;
  dateMillis: number;
  notes: string | null;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null
    ? (value as JsonRecord)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Extrai a lista de resultados dos payloads da Pluggy ({ results: [...] }). */
function extractResults(payload: unknown): JsonRecord[] {
  if (Array.isArray(payload)) {
    return payload.map(asRecord);
  }
  const results = asRecord(payload).results;
  return Array.isArray(results) ? results.map(asRecord) : [];
}

// ---------------------------------------------------------------------------
// Autenticacao via X-API-KEY da Pluggy (POST /auth -> POST /connect_token)
// ---------------------------------------------------------------------------

let cachedToken: { value: string; expiresAt: number } | undefined;

async function getAccessToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 60_000) {
    return cachedToken.value;
  }

  const response = await fetch(`${PLUGGY_BASE_URL}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: env.pluggyClientId,
      clientSecret: env.pluggyClientSecret,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Pluggy /auth failed (${response.status})`);
  }

  const data = asRecord(await response.json());
  // A Pluggy retorna a chave no campo "apiKey" (POST /auth -> { apiKey });
  // accessToken/token ficam como fallback defensivo.
  const token =
    asString(data.apiKey) ?? asString(data.accessToken) ?? asString(data.token);
  if (!token) {
    throw new Error('Pluggy /auth: token ausente na resposta');
  }

  // TTL conservador (~50 min) se a API nao informar expiresIn.
  const expiresInSeconds = asNumber(data.expiresIn) ?? 3000;
  cachedToken = {
    value: token,
    expiresAt: now + Math.max(60, expiresInSeconds) * 1000,
  };
  return token;
}

async function pluggyFetch(
  path: string,
  init?: { method?: string; body?: string },
): Promise<unknown> {
  const token = await getAccessToken();
  const response = await fetch(`${PLUGGY_BASE_URL}${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      'X-API-KEY': token,
      'Content-Type': 'application/json',
    },
    body: init?.body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Pluggy ${path} failed (${response.status})`);
  }
  return response.json();
}

// ---------------------------------------------------------------------------
// Mapeamentos (Pluggy -> contrato do app)
// ---------------------------------------------------------------------------

function mapAccountType(raw: unknown): ZurgAccountType {
  const value = (asString(raw) ?? '').toUpperCase();
  if (value.includes('CREDIT')) return 'CREDIT_CARD';
  if (value.includes('SAVINGS') || value.includes('POUPAN')) return 'SAVINGS';
  if (value.includes('WALLET')) return 'WALLET';
  if (value.includes('INVEST')) return 'INVESTMENT';
  return 'CHECKING';
}

function mapPaymentMethod(
  raw: unknown,
  description: string,
): ZurgPaymentMethod {
  const value = (asString(raw) ?? '').toUpperCase();
  const haystack = `${value} ${description.toUpperCase()}`;

  if (
    value === 'PIX' ||
    value === 'DEBIT' ||
    value === 'CREDIT' ||
    value === 'CASH' ||
    value === 'TRANSFER' ||
    value === 'BOLETO' ||
    value === 'OTHER'
  ) {
    return value;
  }
  if (haystack.includes('PIX')) return 'PIX';
  if (haystack.includes('BOLETO')) return 'BOLETO';
  if (value.includes('CREDIT')) return 'CREDIT';
  if (value.includes('DEBIT')) return 'DEBIT';
  if (value.includes('CASH')) return 'CASH';
  if (value.includes('TRANSFER') || value.includes('TED') || value.includes('DOC')) {
    return 'TRANSFER';
  }
  return 'OTHER';
}

function mapAccount(record: JsonRecord): RemoteAccountDto | undefined {
  const externalAccountId = asString(record.id) ?? asString(record.externalId);
  if (!externalAccountId) return undefined;

  return {
    externalAccountId,
    name: asString(record.name) ?? 'Conta',
    institutionName: asString(record.institutionName) ?? null,
    type: mapAccountType(record.type ?? record.subtype),
    // Pluggy usa saldo em reais (decimal) -> centavos inteiros.
    initialBalanceCents: Math.round((asNumber(record.balance) ?? 0) * 100),
  };
}

function mapTransaction(record: JsonRecord): RemoteTransactionDto | undefined {
  const externalTransactionId = asString(record.id);
  const externalAccountId = asString(record.accountId);
  if (!externalTransactionId || !externalAccountId) return undefined;

  const amount = asNumber(record.amount) ?? 0;
  const description = asString(record.description) ?? '';
  const rawDateMillis =
    asNumber(record.dateMillis) ??
    (asString(record.date) ? Date.parse(asString(record.date) as string) : Number.NaN);

  return {
    externalTransactionId,
    externalAccountId,
    description,
    // O app aplica abs(): envie sempre positivo; o sinal vem do type.
    amountCents: Math.round(Math.abs(amount) * 100),
    type: amount > 0 ? 'INCOME' : amount < 0 ? 'EXPENSE' : 'TRANSFER',
    paymentMethod: mapPaymentMethod(record.paymentMethod, description),
    dateMillis: Number.isFinite(rawDateMillis) ? rawDateMillis : 0,
    notes: asString(record.notes) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Operacoes consumidas pelas rotas (degradam para vazio/null sem credenciais)
// ---------------------------------------------------------------------------

/**
 * Token efemero do widget de conexao (POST /connect_token da Pluggy).
 * Sem credenciais (ou em qualquer falha da Pluggy) retorna null — a rota
 * responde 200 { accessToken: null }, contrato esperado pelo app.
 */
export async function createConnectToken(): Promise<string | null> {
  if (!isPluggyConfigured) return null;
  try {
    const data = asRecord(
      await pluggyFetch('/connect_token', {
        method: 'POST',
        body: JSON.stringify({ itemId: env.pluggyItemId }),
      }),
    );
    return asString(data.accessToken) ?? null;
  } catch {
    return null;
  }
}

/**
 * Contas da instituicao conectada. Sem credenciais -> [].
 * Com credenciais, falhas da Pluggy propagam (rota -> 502) para o app NAO
 * gravar timestamp de sync como se tivesse dado certo.
 */
export async function fetchAccounts(
  itemId: string = env.pluggyItemId as string,
): Promise<RemoteAccountDto[]> {
  if (!isPluggyConfigured) return [];
  const payload = await pluggyFetch(
    `/accounts?itemId=${encodeURIComponent(itemId)}`,
  );
  return extractResults(payload)
    .map(mapAccount)
    .filter((account): account is RemoteAccountDto => account !== undefined);
}

/** HTTP status embutido nas mensagens do `pluggyFetch` ("... failed (410)"). */
function pluggyHttpStatus(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : '';
  const match = /\((\d{3})\)$/.exec(message);
  return match ? Number(match[1]) : undefined;
}

/**
 * Movimentacoes (opcionalmente filtradas por `since` em epoch millis).
 * Sem credenciais -> [].
 *
 * A API da Pluggy exige `accountId` (nao `itemId`) em GET /transactions —
 * passar itemId retorna HTTP 400. Por isso buscamos as contas do item e
 * consultamos as transacoes conta a conta, juntando todos os resultados.
 * Nao havia filtros from/to na Pluggy aqui; o `since` continua como filtro
 * local por dateMillis (otimizacao — o app deduplica por
 * externalTransactionId de qualquer forma).
 *
 * Tolerancia por conta: HTTP 410 (Gone) e 404 numa conta sao ignorados
 * (ex.: conta de Sandbox expirada) e as transacoes das demais contas sao
 * mantidas. Se TODAS falharem exclusivamente com 404/410, retorna [] (com
 * warn) em vez de derrubar a rota com 502. Erros diferentes (401/403/500,
 * rede/timeout) continuam propagando imediatamente.
 */
export async function fetchTransactions(
  sinceMillis?: number,
): Promise<RemoteTransactionDto[]> {
  if (!isPluggyConfigured) return [];

  const accounts = await fetchAccounts(env.pluggyItemId as string);

  const results = await Promise.allSettled(
    accounts.map(async (account) => {
      const payload = await pluggyFetch(
        `/transactions?accountId=${encodeURIComponent(account.externalAccountId)}`,
      );
      return extractResults(payload)
        .map(mapTransaction)
        .filter(
          (transaction): transaction is RemoteTransactionDto =>
            transaction !== undefined,
        );
    }),
  );

  const transactions: RemoteTransactionDto[] = [];
  let succeededAccounts = 0;

  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      succeededAccounts += 1;
      transactions.push(...result.value);
      return;
    }
    const status = pluggyHttpStatus(result.reason);
    if (status === 404 || status === 410) {
      console.warn(
        `Pluggy /transactions accountId=${accounts[index]?.externalAccountId} ignorada (HTTP ${status})`,
      );
      return;
    }
    throw result.reason;
  });

  if (accounts.length > 0 && succeededAccounts === 0) {
    // Todas as contas falharam, exclusivamente com 404/410 (erros diferentes
    // ja teriam propagado no loop acima). Retorna lista vazia em vez de 502.
    console.warn(
      'Pluggy /transactions: todas as contas retornaram 404/410; retornando []',
    );
    return [];
  }

  if (sinceMillis === undefined) return transactions;
  return transactions.filter((t) => t.dateMillis >= sinceMillis);
}

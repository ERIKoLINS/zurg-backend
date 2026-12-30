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
  /**
   * Categoria normalizada em portugues (ex.: "Alimentação") quando a Pluggy
   * informa `category`; ausente quando vazia/desconhecida. O app atual ignora
   * campos extras — clientes futuros podem resolver a categoria local por nome.
   */
  category?: string;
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
    // Inclui o corpo do erro (truncado, uma linha) na mensagem para os warns
    // de diagnostico (ex.: por que uma conta do MeuPluggy retorna 410).
    const body = (await response.text().catch(() => ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
    throw new Error(
      `Pluggy ${path} failed (${response.status})${body ? `: ${body}` : ''}`,
    );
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

/**
 * Grupos de categoria em portugues: [nome PT, fragmentos (lowercase) que
 * casam por substring]. A ordem importa (ex.: "Salary" via PIX deve cair em
 * Salário, nao em Transferência; "doctor" em Saúde antes do "doc" de TED/DOC).
 */
const CATEGORY_GROUPS: Array<[string, string[]]> = [
  ['Salário', ['salary', 'payroll', 'income', 'salário', 'salario']],
  ['Alimentação', ['food', 'grocer', 'restaurant', 'dining', 'supermarket', 'meal', 'bakery', 'fast food', 'aliment']],
  ['Transporte', ['transport', 'transporte', 'fuel', 'gas station', 'gasolina', 'ride', 'uber', 'taxi', 'táxi', 'transit', 'parking', 'toll', 'combustível', 'combustivel']],
  ['Moradia', ['housing', 'rent', 'utilities', 'utility', 'bills', 'bill', 'electricity', 'energy', 'water', 'moradia', 'condominium', 'condomínio', 'mortgage', 'internet']],
  ['Saúde', ['health', 'pharmacy', 'drugstore', 'medical', 'hospital', 'clinic', 'dental', 'doctor', 'dentist', 'saúde', 'saude', 'farmácia', 'farmacia']],
  ['Lazer', ['entertainment', 'streaming', 'stream', 'leisure', 'cinema', 'movie', 'game', 'music', 'lazer', 'subscription', 'assinatura']],
  ['Compras', ['shopping', 'retail', 'store', 'ecommerce', 'e-commerce', 'compra']],
  ['Transferência', ['transfer', 'transferência', 'transferencia', 'pix']],
];

/**
 * Traduz/agrupa a categoria (em ingles/padrao) retornada pela Pluggy para os
 * nomes em portugues usados no app (ex.: Food/Groceries -> Alimentação).
 * Sem casamento, mantem o valor original limpo; vazio/nulo -> undefined.
 */
export function normalizePluggyCategory(
  raw?: string | null,
): string | undefined {
  const cleaned = raw?.trim().replace(/\s+/g, ' ');
  if (!cleaned) return undefined;

  const lower = cleaned.toLowerCase();
  for (const [ptName, needles] of CATEGORY_GROUPS) {
    if (needles.some((needle) => lower.includes(needle))) {
      return ptName;
    }
  }
  return cleaned;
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
    category: normalizePluggyCategory(asString(record.category)),
  };
}

// ---------------------------------------------------------------------------
// Operacoes consumidas pelas rotas (degradam para vazio/null sem credenciais)
// ---------------------------------------------------------------------------

/**
 * IDs de item configurados: PLUGGY_ITEM_ID aceita UM ou VARIOS ids separados
 * por virgula (um por banco conectado no MeuPluggy), ex.: "id1,id2,id3".
 * Divide por virgula, faz trim, ignora vazios e duplicados (ordem preservada).
 */
export function getPluggyItemIds(): string[] {
  const raw = env.pluggyItemId ?? '';
  return [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))];
}

/**
 * Token efemero do widget de conexao (POST /connect_token da Pluggy).
 * Sem credenciais (ou em qualquer falha da Pluggy) retorna null — a rota
 * responde 200 { accessToken: null }, contrato esperado pelo app.
 */
export async function createConnectToken(): Promise<string | null> {
  const itemIds = getPluggyItemIds();
  if (!isPluggyConfigured || itemIds.length === 0) return null;
  try {
    const data = asRecord(
      await pluggyFetch('/connect_token', {
        method: 'POST',
        // Com varios itens, o token e emitido para o primeiro item configurado.
        body: JSON.stringify({ itemId: itemIds[0] }),
      }),
    );
    return asString(data.accessToken) ?? null;
  } catch {
    return null;
  }
}

/**
 * Contas de TODOS os itens configurados (PLUGGY_ITEM_ID pode listar varios
 * bancos separados por virgula — ver getPluggyItemIds). Sem credenciais -> [].
 *
 * Busca item a item com Promise.allSettled: item com 404/410 e ignorado (com
 * warn) se ao menos um item responder; erro inesperado (401/403/500, rede)
 * propaga na hora, assim como TODOS os itens falhando — a rota responde 502
 * para o app NAO gravar timestamp de sync como se tivesse dado certo. Com um
 * unico ID, o comportamento e identico ao de uma chamada simples.
 * `itemId` explicito busca somente aquele item.
 */
export async function fetchAccounts(
  itemId?: string,
): Promise<RemoteAccountDto[]> {
  if (!isPluggyConfigured) return [];

  const explicitId = itemId?.trim();
  const itemIds = explicitId ? [explicitId] : getPluggyItemIds();
  if (itemIds.length === 0) return [];

  const results = await Promise.allSettled(
    itemIds.map(async (id) => {
      const payload = await pluggyFetch(
        `/accounts?itemId=${encodeURIComponent(id)}`,
      );
      return extractResults(payload)
        .map(mapAccount)
        .filter(
          (account): account is RemoteAccountDto => account !== undefined,
        );
    }),
  );

  const accounts: RemoteAccountDto[] = [];
  let succeededItems = 0;

  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      succeededItems += 1;
      accounts.push(...result.value);
      return;
    }
    const status = pluggyHttpStatus(result.reason);
    if (status === 404 || status === 410) {
      console.warn(
        `Pluggy /accounts itemId=${itemIds[index]} ignorada (HTTP ${status}): ${errorDetail(result.reason)}`,
      );
      return;
    }
    throw result.reason;
  });

  if (succeededItems === 0) {
    const firstRejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    throw firstRejected?.reason ?? new Error('Pluggy /accounts: nenhum item respondeu');
  }

  return accounts;
}

/** HTTP status embutido nas mensagens do `pluggyFetch` ("... failed (410): ..."). */
function pluggyHttpStatus(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : '';
  const match = /\((\d{3})\)/.exec(message);
  return match ? Number(match[1]) : undefined;
}

/** Mensagem completa do erro (inclui o corpo truncado da resposta da Pluggy). */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Modo mock de testes: ativo somente com PLUGGY_MOCK_TRANSACTIONS=true.
 * NUNCA ativar em producao — existe para testar o app enquanto o Sandbox
 * da Pluggy retorna 410 em /transactions.
 */
function isPluggyMockEnabled(): boolean {
  return process.env.PLUGGY_MOCK_TRANSACTIONS === 'true';
}

/**
 * Transacoes ficticias realistas de dezembro/2026, no exato formato de
 * `mapTransaction` (RemoteTransactionDto), com IDs externos FIXOS
 * (mock-tx-001...) para o app exercitar a deduplicacao ao re-sincronizar.
 * Distribuidas entre as contas retornadas por fetchAccounts (round-robin);
 * sem contas -> [].
 */
function buildMockTransactions(
  accounts: RemoteAccountDto[],
): RemoteTransactionDto[] {
  if (accounts.length === 0) return [];

  const dec2026 = (day: number): number => Date.UTC(2026, 11, day, 12, 0, 0);

  const seed: Array<Omit<RemoteTransactionDto, 'externalAccountId'>> = [
    { externalTransactionId: 'mock-tx-001', description: 'Salário mensal', amountCents: 500000, type: 'INCOME', paymentMethod: 'PIX', dateMillis: dec2026(5), notes: null, category: 'Salário' },
    { externalTransactionId: 'mock-tx-002', description: 'Supermercado', amountCents: 42380, type: 'EXPENSE', paymentMethod: 'CREDIT', dateMillis: dec2026(7), notes: null, category: 'Alimentação' },
    { externalTransactionId: 'mock-tx-003', description: 'Combustível', amountCents: 25000, type: 'EXPENSE', paymentMethod: 'DEBIT', dateMillis: dec2026(9), notes: null, category: 'Transporte' },
    { externalTransactionId: 'mock-tx-004', description: 'Restaurante', amountCents: 13250, type: 'EXPENSE', paymentMethod: 'CREDIT', dateMillis: dec2026(12), notes: null, category: 'Alimentação' },
    { externalTransactionId: 'mock-tx-005', description: 'Assinatura de streaming', amountCents: 5590, type: 'EXPENSE', paymentMethod: 'CREDIT', dateMillis: dec2026(15), notes: null, category: 'Assinaturas' },
    { externalTransactionId: 'mock-tx-006', description: 'Energia elétrica', amountCents: 18734, type: 'EXPENSE', paymentMethod: 'BOLETO', dateMillis: dec2026(18), notes: null, category: 'Moradia' },
    { externalTransactionId: 'mock-tx-007', description: 'Lazer — cinema', amountCents: 8990, type: 'EXPENSE', paymentMethod: 'CREDIT', dateMillis: dec2026(20), notes: null, category: 'Lazer' },
    { externalTransactionId: 'mock-tx-008', description: 'Pix recebido', amountCents: 30000, type: 'INCOME', paymentMethod: 'PIX', dateMillis: dec2026(3), notes: null, category: 'Transferência' },
    { externalTransactionId: 'mock-tx-009', description: 'Farmácia', amountCents: 9675, type: 'EXPENSE', paymentMethod: 'DEBIT', dateMillis: dec2026(22), notes: null, category: 'Saúde' },
    { externalTransactionId: 'mock-tx-010', description: 'Transporte por aplicativo', amountCents: 4860, type: 'EXPENSE', paymentMethod: 'DEBIT', dateMillis: dec2026(24), notes: null, category: 'Transporte' },
    { externalTransactionId: 'mock-tx-011', description: 'Internet', amountCents: 11990, type: 'EXPENSE', paymentMethod: 'BOLETO', dateMillis: dec2026(10), notes: null, category: 'Moradia' },
    { externalTransactionId: 'mock-tx-012', description: 'Compra online — eletrônicos', amountCents: 34990, type: 'EXPENSE', paymentMethod: 'CREDIT', dateMillis: dec2026(26), notes: 'Compra parcelada 1/3', category: 'Compras' },
  ];

  return seed.map((transaction, index) => ({
    ...transaction,
    externalAccountId:
      accounts[index % accounts.length].externalAccountId,
  }));
}

/** Limite de seguranca da paginacao por cursor da v2 (paginas por conta). */
const TRANSACTION_PAGE_LIMIT = 20;

/** Cursor da proxima pagina a partir de `nextCursor`/`cursor`/`next` da v2. */
function extractNextCursor(record: JsonRecord): string | undefined {
  const direct = asString(record.nextCursor) ?? asString(record.cursor);
  if (direct) return direct;

  const next = asString(record.next);
  if (!next) return undefined;
  try {
    const url = new URL(next, PLUGGY_BASE_URL);
    return url.searchParams.get('cursor') ?? url.searchParams.get('nextCursor') ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Transacoes de UMA conta na v2 (GET /v2/transactions?accountId=...), com
 * loop de paginacao por cursor enquanto a resposta trouxer
 * `nextCursor`/`next` (max. TRANSACTION_PAGE_LIMIT paginas; cursor repetido
 * encerra o loop). Erros HTTP propagam para o allSettled do chamador.
 */
async function fetchAccountTransactions(
  accountId: string,
): Promise<RemoteTransactionDto[]> {
  const transactions: RemoteTransactionDto[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < TRANSACTION_PAGE_LIMIT; page++) {
    const query = new URLSearchParams({ accountId });
    if (cursor) query.set('cursor', cursor);
    const payload = await pluggyFetch(`/v2/transactions?${query.toString()}`);

    transactions.push(
      ...extractResults(payload)
        .map(mapTransaction)
        .filter(
          (transaction): transaction is RemoteTransactionDto =>
            transaction !== undefined,
        ),
    );

    const nextCursor = extractNextCursor(asRecord(payload));
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return transactions;
}

/**
 * Movimentacoes (opcionalmente filtradas por `since` em epoch millis).
 * Sem credenciais -> [].
 *
 * A v1 (GET /transactions) foi descontinuada pela Pluggy (410
 * ENDPOINT_DEPRECATED) e a v2 exige `accountId` + paginacao por cursor.
 * Buscamos as contas de TODOS os itens configurados (fetchAccounts agrega
 * os IDs) e consultamos as transacoes conta a conta (fetchAccountTransactions,
 * com loop de cursor), juntando todos os resultados. O `since` continua como
 * filtro local por dateMillis apos coletar (otimizacao — o app deduplica por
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

  const accounts = await fetchAccounts();

  const results = await Promise.allSettled(
    accounts.map(async (account) =>
      fetchAccountTransactions(account.externalAccountId),
    ),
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
        `Pluggy /v2/transactions accountId=${accounts[index]?.externalAccountId} ignorada (HTTP ${status}): ${errorDetail(result.reason)}`,
      );
      return;
    }
    throw result.reason;
  });

  if (accounts.length > 0 && succeededAccounts === 0) {
    // Todas as contas falharam, exclusivamente com 404/410 (erros diferentes
    // ja teriam propagado no loop acima). Lista vazia em vez de 502 — a menos
    // que o mock de testes esteja ativo (tratado logo abaixo).
    console.warn(
      'Pluggy /v2/transactions: todas as contas retornaram 404/410; retornando []',
    );
  }

  // Modo mock de testes (PLUGGY_MOCK_TRANSACTIONS=true): se o retorno real
  // veio vazio (ex.: Sandbox 410 em todas as contas), devolve as transacoes
  // ficticias com IDs fixos, ignorando o `since` de proposito — assim a
  // re-sincronizacao exercita a deduplicacao no app. Sem a variavel ativa,
  // o comportamento padrao permanece 100% intacto.
  if (isPluggyMockEnabled() && transactions.length === 0) {
    return buildMockTransactions(accounts);
  }

  if (sinceMillis === undefined) return transactions;
  return transactions.filter((t) => t.dateMillis >= sinceMillis);
}

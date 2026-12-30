# Zurg Backend

Backend próprio do **Zurg Finance** (app Android): responde ao assistente com IA e faz proxy seguro do Open Finance via Pluggy. As credenciais vivem **somente aqui** (variáveis de ambiente) — o app nunca fala diretamente com OpenAI/Pluggy.

## Endpoints (contrato Retrofit do app)

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/v1/assistant/chat` | `{ question, context }` → `{ answer, model? }`. Com `OPENAI_API_KEY`, chama `gpt-4o-mini` (timeout 15s); sem chave, devolve resumo local (`model: "zurg-local-summary"`) |
| `POST` | `/v1/openfinance/connect-token` | `{ accessToken: string \| null }` (token do widget Pluggy; `null` sem credenciais) |
| `GET` | `/v1/openfinance/accounts` | Array de contas (`[]` sem credenciais Pluggy) |
| `GET` | `/v1/openfinance/transactions?since=<epochMillis>` | Array de transações (`[]` sem credenciais; `since` opcional) |

Convenções do contrato: JSON camelCase, valores em **centavos inteiros**, datas em **epoch millis UTC**, arrays na raiz (Open Finance), **sem autenticação** (o app não envia token). O relógio limite do app é o read timeout de 20s do OkHttp — por isso o timeout da OpenAI é 15s.

## Rodar local

Pré-requisito: Node.js 20+.

```bash
cp .env.example .env   # preencher OPENAI_API_KEY e/ou credenciais Pluggy (opcionais)
npm install
npm run dev            # desenvolvimento (tsx watch, hot reload)
# ou:
npm run build && npm start
```

Sem nenhuma chave no `.env`, os 4 endpoints respondem em modo degradado (resumo local / listas vazias / token `null`) — ideal para testar a integração antes de configurar credenciais.

Teste rápido:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/v1/openfinance/accounts
curl -X POST http://localhost:3000/v1/openfinance/connect-token
curl -X POST http://localhost:3000/v1/assistant/chat \
  -H 'Content-Type: application/json' \
  -d '{"question":"Como estão meus gastos?","context":{"period":"2026-12","totalBalanceCents":125000,"monthIncomeCents":500000,"monthExpenseCents":246000,"monthBalanceCents":254000,"topExpenseCategories":[{"name":"Alimentação","totalCents":120000}],"budgetsSummary":[{"name":"Mercado","limitCents":300000,"spentCents":120000,"status":"NORMAL"}]}}'
```

## Subir no Render

1. Crie um **Web Service** apontando para este repositório/pasta.
2. **Build Command:** `npm install && npm run build`
3. **Start Command:** `npm start`
4. Em **Environment**, cadastre as variáveis do `.env.example` (`OPENAI_API_KEY`, `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, `PLUGGY_ITEM_ID`). A variável `PORT` é injetada automaticamente pelo Render — não precisa cadastrar.
5. O Render fornece HTTPS com certificado válido (necessário: o app em release bloqueia cleartext/HTTP).
6. No app Zurg Finance → Ajustes, salve a URL pública do serviço (ex.: `https://zurg-backend.onrender.com`) como URL do backend. Os endpoints são relativos a essa base (`<base>/v1/...`).

## Estrutura

```
src/
├─ server.ts              # bootstrap Fastify + rotas + healthcheck
├─ config/env.ts          # .env (dotenv) — unica fonte de credenciais
├─ routes/assistant.ts    # POST /v1/assistant/chat (+ fallback resumo local)
├─ routes/openfinance.ts  # POST connect-token, GET accounts/transactions
└─ services/pluggy.ts     # cliente Pluggy: auth bearer, mapeamento p/ contrato do app
```

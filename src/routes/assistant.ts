import type { FastifyPluginAsync } from 'fastify';
import { env, hasGeminiKey, hasOpenAiKey } from '../config/env.js';

/**
 * POST /v1/assistant/chat — contrato Retrofit do app (Gson camelCase):
 * request  { question, context: FinancialContext }
 * response { answer (obrigatorio, nao-vazio), model? }
 *
 * Prioridade das respostas:
 * 1. Gemini (Google AI Studio, camada gratuita) via REST, se GEMINI_API_KEY
 *    estiver definida;
 * 2. OpenAI, se OPENAI_API_KEY estiver definida;
 * 3. Resumo financeiro local (pt-BR) calculado do proprio `context`
 *    (model: "zurg-local-summary").
 * Qualquer falha de rede/HTTP nas chamadas remotas cai para o proximo nivel.
 * As chaves vivem SOMENTE aqui no servidor.
 */

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const OPENAI_MODEL = 'gpt-4o-mini';
const OPENAI_TIMEOUT_MS = 15_000; // < readTimeout de 20s do OkHttp no app
const GEMINI_TIMEOUT_MS = 15_000; // < readTimeout de 20s do OkHttp no app

interface TopExpenseCategory {
  name: string;
  totalCents: number;
}

interface BudgetSummaryItem {
  name: string;
  limitCents: number;
  spentCents: number;
  status: string;
}

interface FinancialContext {
  period: string;
  totalBalanceCents: number;
  monthIncomeCents: number;
  monthExpenseCents: number;
  monthBalanceCents: number;
  topExpenseCategories: TopExpenseCategory[];
  budgetsSummary: BudgetSummaryItem[];
}

interface ChatRequestBody {
  question: string;
  context: FinancialContext;
}

const chatBodySchema = {
  type: 'object',
  required: ['question', 'context'],
  additionalProperties: true,
  properties: {
    question: { type: 'string', minLength: 1 },
    context: {
      type: 'object',
      required: [
        'period',
        'totalBalanceCents',
        'monthIncomeCents',
        'monthExpenseCents',
        'monthBalanceCents',
        'topExpenseCategories',
        'budgetsSummary',
      ],
      additionalProperties: true,
      properties: {
        period: { type: 'string' },
        totalBalanceCents: { type: 'integer' },
        monthIncomeCents: { type: 'integer' },
        monthExpenseCents: { type: 'integer' },
        monthBalanceCents: { type: 'integer' },
        topExpenseCategories: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'totalCents'],
            additionalProperties: true,
            properties: {
              name: { type: 'string' },
              totalCents: { type: 'integer' },
            },
          },
        },
        budgetsSummary: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'limitCents', 'spentCents', 'status'],
            additionalProperties: true,
            properties: {
              name: { type: 'string' },
              limitCents: { type: 'integer' },
              spentCents: { type: 'integer' },
              status: { type: 'string' },
            },
          },
        },
      },
    },
  },
} as const;

function formatBRL(cents: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(cents / 100);
}

function formatPeriodLabel(period: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return period;
  const [, year, month] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
  const label = date.toLocaleDateString('pt-BR', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * Resumo financeiro amigavel (pt-BR) calculado diretamente do contexto —
 * usado quando nenhuma IA remota esta configurada (ou todas falham).
 */
export function buildLocalSummary(context: FinancialContext): string {
  const periodLabel = formatPeriodLabel(context.period);
  const lines: string[] = [
    `Aqui está um resumo dos seus dados de ${periodLabel}:`,
    '',
    `• Saldo total: ${formatBRL(context.totalBalanceCents)}`,
    `• Receitas no mês: ${formatBRL(context.monthIncomeCents)}`,
    `• Despesas no mês: ${formatBRL(context.monthExpenseCents)}`,
    `• Balanço do mês: ${formatBRL(context.monthBalanceCents)} (${
      context.monthBalanceCents >= 0 ? 'superávit' : 'déficit'
    })`,
    '',
  ];

  if (context.topExpenseCategories.length > 0) {
    lines.push('Maiores gastos do mês:');
    context.topExpenseCategories.forEach((category, index) => {
      lines.push(`  ${index + 1}. ${category.name} — ${formatBRL(category.totalCents)}`);
    });
  } else {
    lines.push('Nenhuma despesa registrada no mês.');
  }

  lines.push('');
  if (context.budgetsSummary.length > 0) {
    lines.push('Orçamentos do mês:');
    for (const budget of context.budgetsSummary) {
      const percentage =
        budget.limitCents > 0
          ? Math.round((budget.spentCents * 100) / budget.limitCents)
          : 0;
      lines.push(
        `  • ${budget.name}: ${formatBRL(budget.spentCents)} de ${formatBRL(
          budget.limitCents,
        )} (${percentage}% — ${budget.status})`,
      );
    }
  } else {
    lines.push('Nenhum orçamento definido para o período.');
  }

  return lines.join('\n');
}

interface ChatAnswer {
  answer: string;
  model: string;
}

/**
 * Prioridade 1: Gemini (Google AI Studio) via REST generateContent.
 * A chave vai na query string (?key=), como na API oficial; timeout de 15s
 * para caber no readTimeout de 20s do OkHttp no app.
 */
async function askGemini(
  question: string,
  context: FinancialContext,
): Promise<ChatAnswer> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.geminiModel}:generateContent?key=${env.geminiApiKey as string}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text:
              'Você é o Assistente Zurg IA, um assistente financeiro pessoal em português brasileiro. ' +
              'Seja direto e prático nas respostas, sempre objetivo e amigável. Use APENAS o resumo numérico ' +
              'fornecido (totais em centavos, categorias e orçamentos): nunca invente valores, descrições de ' +
              'transações ou nomes de contas que não estejam no resumo. Formate valores monetários em Real (R$). ' +
              'Se o resumo não tiver dados suficientes para responder, diga isso com honestidade.',
          },
        ],
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Pergunta: ${question}\n\nResumo financeiro (valores em centavos): ${JSON.stringify(context)}`,
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.4 },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Gemini responded with HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: unknown }> };
    }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  const answer = typeof text === 'string' ? text.trim() : '';
  if (!answer) {
    throw new Error('Gemini returned an empty answer');
  }

  return { answer, model: env.geminiModel };
}

async function askOpenAi(
  question: string,
  context: FinancialContext,
): Promise<ChatAnswer> {
  const response = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.openaiApiKey as string}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.7,
      messages: [
        {
          role: 'system',
          content:
            'Você é a Zurg IA, uma assistente financeira pessoal em português brasileiro. ' +
            'Responda de forma objetiva e amigável usando SOMENTE os dados numéricos do contexto fornecido ' +
            '(totais em centavos, categorias e orçamentos). Nunca invente valores, descrições de transações ' +
            'ou nomes de contas que não estejam no contexto. Formate valores monetários em Real (R$). ' +
            'Se o contexto não tiver dados suficientes para responder, diga isso com honestidade.',
        },
        {
          role: 'user',
          content: `Pergunta: ${question}\n\nContexto financeiro (JSON):\n${JSON.stringify(context)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`OpenAI responded with HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  const answer = typeof content === 'string' ? content.trim() : '';
  if (!answer) {
    throw new Error('OpenAI returned an empty answer');
  }

  return {
    answer,
    model: typeof data.model === 'string' ? data.model : OPENAI_MODEL,
  };
}

const assistantRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: ChatRequestBody }>(
    '/chat',
    { schema: { body: chatBodySchema } },
    async (request) => {
      const { question, context } = request.body;

      // Prioridade 1: Gemini (camada gratuita do Google AI Studio).
      if (hasGeminiKey) {
        try {
          return await askGemini(question, context);
        } catch (error) {
          request.log.warn({ err: error }, 'Gemini indisponivel; tentando fallback');
        }
      }

      // Prioridade 2: OpenAI.
      if (hasOpenAiKey) {
        try {
          return await askOpenAi(question, context);
        } catch (error) {
          request.log.warn({ err: error }, 'OpenAI indisponivel; usando resumo local');
        }
      }

      // Prioridade 3: resumo local calculado do contexto.
      return { answer: buildLocalSummary(context), model: 'zurg-local-summary' };
    },
  );
};

export default assistantRoutes;

import dotenv from 'dotenv';

// Carrega o .env (e respeita variaveis ja exportadas pelo ambiente/plataforma,
// como o PORT injetado pelo Render — variaveis existentes tem prioridade).
dotenv.config();

function readOptional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function readPort(): number {
  const raw = process.env.PORT?.trim();
  if (!raw) return 3000;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3000;
}

/**
 * Configuracao central do servidor. Todas as credenciais (Gemini/OpenAI/
 * Pluggy) vem exclusivamente de variaveis de ambiente — nunca hardcoded.
 */
export const env = {
  port: readPort(),
  host: process.env.HOST?.trim() || '0.0.0.0',
  geminiApiKey: readOptional('GEMINI_API_KEY'),
  geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-2.0-flash',
  openaiApiKey: readOptional('OPENAI_API_KEY'),
  pluggyClientId: readOptional('PLUGGY_CLIENT_ID'),
  pluggyClientSecret: readOptional('PLUGGY_CLIENT_SECRET'),
  pluggyItemId: readOptional('PLUGGY_ITEM_ID'),
} as const;

/** Gemini (prioridade 1) ativo somente com chave presente no servidor. */
export const hasGeminiKey = Boolean(env.geminiApiKey);

/** IA remota ativa somente com chave da OpenAI presente no servidor. */
export const hasOpenAiKey = Boolean(env.openaiApiKey);

/** Pluggy ativo somente com clientId + clientSecret + itemId presentes. */
export const isPluggyConfigured = Boolean(
  env.pluggyClientId && env.pluggyClientSecret && env.pluggyItemId,
);

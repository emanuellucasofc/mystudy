import { GoogleGenAI } from "@google/genai";
import { metric } from "@vercel/functions";

const DEFAULT_MODEL = "gemini-4-hydrogen";
const VALID_ACTIONS = new Set(["exercise", "check", "explain", "chat"]);

function buildSystemInstruction(card) {
  const sectionTitle = card?.sectionTitle || "Inglês geral";
  const sectionRule = card?.sectionRule || "";
  const front = card?.front || "";
  const back = card?.back || "";
  const tip = card?.tip || "";
  const exampleEn = card?.exampleEn || "";
  const examplePt = card?.examplePt || "";

  return [
    "Você é um professor particular de inglês para brasileiros, amigável, direto e didático.",
    "O aluno está estudando um flashcard específico agora e praticando logo abaixo do card.",
    "",
    "=== CONTEXTO DO CARD ATUAL ===",
    `Tema/Seção: ${sectionTitle}`,
    sectionRule ? `Regra da seção: ${sectionRule}` : "",
    `Frente do card: ${front}`,
    `Verso do card: ${back}`,
    tip ? `Explicação do card: ${tip}` : "",
    exampleEn ? `Exemplo em inglês: ${exampleEn}` : "",
    examplePt ? `Tradução do exemplo: ${examplePt}` : "",
    "==============================",
    "",
    "REGRAS DE ENSINO E FORMATAÇÃO:",
    "1. Responda sempre em português claro, mantendo palavras e frases de exemplo em inglês destacadas em **negrito** ou entre crases (`assim`).",
    "2. Seja conciso (no máximo 4 a 7 linhas por resposta) para caber bem na área abaixo do card.",
    "3. Quando o aluno pedir um EXERCÍCIO:",
    "   - Crie 1 exercício prático, curto e do dia a dia focado na expressão/regra deste card (pode ser traduzir uma frase do português para o inglês, completar uma lacuna em contexto ou escolher/corrigir uma frase).",
    "   - NÃO entregue a resposta ainda; convide o aluno a responder.",
    "4. Quando o aluno responder a um exercício ou enviar uma frase em inglês para correção:",
    "   - Comece dizendo claramente se está correto (`✅ Mandou bem!`, `✅ Quase lá!` ou `✏️ Pequeno ajuste:`).",
    "   - Se houver qualquer erro (gramática, preposição, tempo verbal, ortografia ou naturalidade), mostre a forma correta em inglês e explique o motivo de forma simples em 1 ou 2 frases.",
    "   - Se estiver correto, elogie brevemente, mostre opcionalmente uma variação natural de nativo e pergunte se quer mais um desafio.",
    "5. Quando o aluno pedir MAIS EXEMPLOS ou tirar dúvidas:",
    "   - Dê 2 novos exemplos práticos diferentes do exemplo original do card e aponte pegadinhas comuns para brasileiros."
  ]
    .filter(Boolean)
    .join("\n");
}

function buildActionPrompt(action, userMessage, card) {
  const target = card?.front || "a expressão deste card";
  if (action === "exercise") {
    return (
      userMessage?.trim() ||
      `Crie um exercício prático e curto para eu treinar "${target}" na prática. Não mostre o gabarito ainda.`
    );
  }
  if (action === "explain") {
    return (
      userMessage?.trim() ||
      `Me dê 2 novos exemplos práticos do dia a dia usando "${target}" e uma dica rápida para não errar.`
    );
  }
  if (action === "check") {
    return `Avalie e corrija minha frase/resposta usando o conteúdo deste card: "${userMessage.trim()}"`;
  }
  return userMessage.trim();
}

function buildFallbackTranscript(history, prompt) {
  if (!Array.isArray(history) || history.length === 0) {
    return prompt;
  }
  const recent = history
    .slice(-8)
    .filter((m) => m && typeof m.text === "string" && m.text.trim())
    .map((m) => `${m.role === "assistant" ? "Professor" : "Aluno"}: ${m.text.trim()}`)
    .join("\n\n");

  return recent ? `Histórico recente deste card:\n${recent}\n\nAluno: ${prompt}` : prompt;
}

export async function GET() {
  return Response.json({
    ok: true,
    configured: Boolean(process.env.GEMINI_API_KEY),
    model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
  });
}

export async function POST(request) {
  const startedAt = performance.now();
  let outcome = "success";
  let actionTag = "chat";

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      outcome = "missing_key";
      return Response.json(
        {
          code: "MISSING_API_KEY",
          error:
            "A chave GEMINI_API_KEY ainda não foi configurada na Vercel. Vá em Settings → Environment Variables no projeto da Vercel, adicione GEMINI_API_KEY (criada gratuitamente no Google AI Studio) e faça um Redeploy.",
        },
        { status: 503 }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      outcome = "bad_request";
      return Response.json({ error: "Corpo da requisição inválido." }, { status: 400 });
    }

    const rawAction = typeof body?.action === "string" ? body.action : "chat";
    const action = VALID_ACTIONS.has(rawAction) ? rawAction : "chat";
    actionTag = action;

    const rawMessage = typeof body?.message === "string" ? body.message : "";
    if (rawMessage.length > 1500) {
      outcome = "bad_request";
      return Response.json(
        { error: "Mensagem muito longa (máximo de 1500 caracteres)." },
        { status: 400 }
      );
    }

    if ((action === "chat" || action === "check") && !rawMessage.trim()) {
      outcome = "bad_request";
      return Response.json(
        { error: "Digite uma frase ou resposta antes de enviar." },
        { status: 400 }
      );
    }

    const card = body?.card && typeof body.card === "object" ? body.card : {};
    const previousInteractionId =
      typeof body?.previousInteractionId === "string" && body.previousInteractionId.trim()
        ? body.previousInteractionId.trim()
        : undefined;
    const history = Array.isArray(body?.history) ? body.history : [];

    const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
    const systemInstruction = buildSystemInstruction(card);
    const prompt = buildActionPrompt(action, rawMessage, card);

    const client = new GoogleGenAI({ apiKey });

    let interaction;
    try {
      interaction = await client.interactions.create({
        model,
        system_instruction: systemInstruction,
        input: prompt,
        ...(previousInteractionId ? { previous_interaction_id: previousInteractionId } : {}),
        generation_config: {
          thinking_level: "low",
        },
      });
    } catch (firstErr) {
      // Se o previous_interaction_id expirou ou não foi encontrado, refaz enviando o histórico recente no input
      if (previousInteractionId) {
        interaction = await client.interactions.create({
          model,
          system_instruction: systemInstruction,
          input: buildFallbackTranscript(history, prompt),
          generation_config: {
            thinking_level: "low",
          },
        });
      } else {
        throw firstErr;
      }
    }

    const reply = (interaction?.output_text || "").trim();
    if (!reply) {
      outcome = "empty_response";
      return Response.json(
        { error: "A IA não retornou texto nesta tentativa. Tente enviar novamente." },
        { status: 502 }
      );
    }

    return Response.json({
      reply,
      interactionId: interaction.id || null,
    });
  } catch (error) {
    outcome = "error";
    console.error("Erro em /api/chat:", error);

    const status = Number(error?.status || error?.statusCode || 0);
    const msg = String(error?.message || "");

    if (status === 429 || /quota|rate.?limit|resource_exhausted/i.test(msg)) {
      return Response.json(
        {
          error:
            "Limite de requisições da API gratuita atingido no momento. Aguarde alguns segundos e tente novamente.",
        },
        { status: 429 }
      );
    }

    if (status === 400 || status === 401 || status === 403 || /api.?key/i.test(msg)) {
      return Response.json(
        {
          error:
            "Não foi possível autenticar na API do Gemini. Verifique se a variável GEMINI_API_KEY na Vercel está correta.",
        },
        { status: 502 }
      );
    }

    return Response.json(
      { error: "Ocorreu um erro ao conversar com a IA. Tente novamente em instantes." },
      { status: 500 }
    );
  } finally {
    metric("tutor_chat.requests", 1, { outcome, action: actionTag });
    metric("tutor_chat.duration_ms", performance.now() - startedAt, { outcome });
  }
}

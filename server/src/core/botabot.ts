import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { EventLogger } from './eventlog.js';

/**
 * Bot-a-Bot: dois LLMs conversam por N turnos mantendo tema e persona.
 *
 * Reaproveita o pipeline inteiro: cada turno é um `challenge` comum enviado SÓ
 * ao participante da vez (com o histórico no prompt). Os clientes (CLI, /client)
 * não sabem que estão num duelo. O duelo é uma Round normal: no fim, as falas de
 * cada bot viram o `generatedContent` dele e a votação abre como sempre.
 */

/** Hub mínimo (estrutural, evita import circular com hub.ts). */
export interface BotabotHub {
  sendToParticipant(participantId: string, message: unknown): boolean;
  broadcastToTelao(message: unknown): void;
}

/** RoundManager mínimo. */
export interface BotabotRounds {
  createRound(params: { sessionId: string; prompt: string; maxTokens?: number; temperature?: number; deadlineMs?: number }): Promise<{ id: string; index: number }>;
  startRound(roundId: string, opts?: { silent?: boolean }): Promise<unknown>;
  stopRound(roundId: string): Promise<unknown>;
}

export interface BotabotStartParams {
  sessionId: string;
  topic: string;
  participantA: string;
  participantB: string;
  personaA: string;
  personaB: string;
  turns?: number;
  maxTokens?: number;
  temperature?: number;
  deadlineMs?: number;
}

interface Side {
  id: string;
  nickname: string;
  persona: string;
}

interface Line {
  speaker: 'a' | 'b';
  text: string;
  tokens: number;
  durationMs: number;
}

const DEFAULT_CONFIG = {
  turns: 10,
  maxTokens: 200,
  temperature: 0.8,
  deadlineMs: 60000,
};

// shortcut: histórico cortado pelo fim em ~8k caracteres para caber no contexto de modelos pequenos; trocar por resumo se os duelos ficarem longos
const HISTORY_MAX_CHARS = 8000;

export class BotabotEngine {
  private running = false;
  private sessionId?: string;
  private roundId: string | null = null;
  private topic = '';
  private config = { ...DEFAULT_CONFIG };
  private a: Side | null = null;
  private b: Side | null = null;
  private lines: Line[] = [];
  private current: { speaker: 'a' | 'b'; round: number; sentAt: number } | null = null;
  private timer: NodeJS.Timeout | null = null;
  // Rodadas sintéticas por turno: acima de qualquer índice real e únicas entre restarts (cabe em int32 até 2038)
  private readonly roundBase = Math.floor(Date.now() / 1000);
  private nextRound = this.roundBase;

  constructor(
    private prisma: PrismaClient,
    private hub: BotabotHub,
    private rounds: BotabotRounds,
    private logger: FastifyBaseLogger,
    private eventLogger?: EventLogger
  ) {}

  isRunning() {
    return this.running;
  }

  /** Toda rodada sintética é nossa, inclusive turnos antigos que chegam atrasados (são ignorados). */
  ownsRound(round: number) {
    return round >= this.roundBase;
  }

  async start(params: BotabotStartParams) {
    if (this.running) throw new Error('Já há um duelo Bot-a-Bot em andamento');
    if (params.participantA === params.participantB) throw new Error('Escolha dois participantes diferentes');

    const found = await this.prisma.participant.findMany({
      where: { id: { in: [params.participantA, params.participantB] }, sessionId: params.sessionId },
      select: { id: true, nickname: true },
    });
    const nick = (id: string) => found.find((p) => p.id === id)?.nickname;
    const nickA = nick(params.participantA);
    const nickB = nick(params.participantB);
    if (!nickA || !nickB) throw new Error('Participante não encontrado na sessão ativa');

    this.config = {
      turns: params.turns ?? DEFAULT_CONFIG.turns,
      maxTokens: params.maxTokens ?? DEFAULT_CONFIG.maxTokens,
      temperature: params.temperature ?? DEFAULT_CONFIG.temperature,
      deadlineMs: params.deadlineMs ?? DEFAULT_CONFIG.deadlineMs,
    };
    this.sessionId = params.sessionId;
    this.topic = params.topic;
    this.a = { id: params.participantA, nickname: nickA, persona: params.personaA };
    this.b = { id: params.participantB, nickname: nickB, persona: params.personaB };
    this.lines = [];

    const round = await this.rounds.createRound({
      sessionId: params.sessionId,
      prompt: `🤖 Bot-a-Bot: ${params.topic}\n${nickA} (${params.personaA}) × ${nickB} (${params.personaB})`,
      maxTokens: this.config.maxTokens,
      temperature: this.config.temperature,
      deadlineMs: this.config.deadlineMs,
    });
    await this.rounds.startRound(round.id, { silent: true });
    this.roundId = round.id;
    this.running = true;

    this.logger.info({ roundId: round.id, a: nickA, b: nickB, turns: this.config.turns }, 'BOTABOT_START: duel started');
    this.eventLogger?.log({
      sessionId: this.sessionId,
      eventType: 'botabot_started',
      actorType: 'admin',
      targetType: 'round',
      targetId: round.id,
      metadata: { topic: this.topic, a: this.a, b: this.b, ...this.config },
    });

    this.nextTurn();
    return this.snapshot();
  }

  /** Encerra antes do fim (admin). Grava o que já foi dito e abre a votação. */
  async stop() {
    if (!this.running) return this.snapshot();
    await this.finish('admin');
    return this.snapshot();
  }

  /** Chamado pelo hub quando o participante manda `complete` (text) ou `error` (null) de um turno. */
  handleTurnDone(participantId: string, round: number, text: string | null, tokens: number) {
    const cur = this.current;
    if (!this.running || !cur || cur.round !== round) return;
    const side = cur.speaker === 'a' ? this.a! : this.b!;
    if (side.id !== participantId) return;

    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const other = cur.speaker === 'a' ? this.b! : this.a!;
    const clean = text === null ? '' : cleanLine(text, side.nickname, other.nickname);
    const line: Line = {
      speaker: cur.speaker,
      text: clean || '(sem resposta)',
      tokens: clean ? tokens : 0,
      durationMs: Date.now() - cur.sentAt,
    };
    this.lines.push(line);
    this.current = null;

    this.eventLogger?.log({
      sessionId: this.sessionId,
      eventType: 'botabot_turn',
      actorType: 'participant',
      actorId: side.id,
      targetType: 'round',
      targetId: this.roundId ?? undefined,
      metadata: { turn: this.lines.length, ...line, raw: text },
    });

    this.nextTurn();
  }

  snapshot() {
    return {
      type: 'botabot_state',
      running: this.running,
      roundId: this.roundId,
      topic: this.topic,
      turns: this.config.turns,
      a: this.a,
      b: this.b,
      lines: this.lines,
      current: this.current ? { speaker: this.current.speaker, round: this.current.round } : null,
    };
  }

  cleanup() {
    if (this.timer) clearTimeout(this.timer);
    this.running = false;
  }

  private nextTurn() {
    if (!this.running) return;
    if (this.lines.length >= this.config.turns) {
      void this.finish('turns');
      return;
    }

    const speaker: 'a' | 'b' = this.lines.length % 2 === 0 ? 'a' : 'b';
    const me = speaker === 'a' ? this.a! : this.b!;
    const round = this.nextRound++;
    this.current = { speaker, round, sentAt: Date.now() };

    const sent = this.hub.sendToParticipant(me.id, {
      type: 'challenge',
      session_id: this.sessionId,
      round,
      prompt: buildPrompt(this.topic, speaker, this.a!, this.b!, this.lines),
      max_tokens: this.config.maxTokens,
      temperature: this.config.temperature,
      deadline_ms: this.config.deadlineMs,
    });
    this.broadcast();

    if (!sent) {
      this.logger.warn({ participantId: me.id }, 'BOTABOT_TURN: participant offline, turn skipped');
      // setImmediate: não recursar dentro do próprio nextTurn
      setImmediate(() => this.handleTurnDone(me.id, round, null, 0));
      return;
    }
    // Folga sobre o deadline do cliente para o `complete` chegar
    this.timer = setTimeout(() => this.handleTurnDone(me.id, round, null, 0), this.config.deadlineMs + 5000);
  }

  private async finish(reason: 'turns' | 'admin') {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.current = null;
    const roundId = this.roundId!;

    for (const key of ['a', 'b'] as const) {
      const side = this[key]!;
      const mine = this.lines.filter((l) => l.speaker === key);
      const tokens = mine.reduce((s, l) => s + l.tokens, 0);
      const durationMs = mine.reduce((s, l) => s + l.durationMs, 0);
      const generatedContent =
        `🎭 ${side.persona}\n\n` + (mine.map((l) => l.text).join('\n\n') || '(não falou)');
      const data = {
        tokens,
        durationMs,
        tpsAvg: durationMs > 0 ? (tokens / durationMs) * 1000 : null,
        generatedContent,
      };
      await this.prisma.metrics.upsert({
        where: { roundId_participantId: { roundId, participantId: side.id } },
        create: { roundId, participantId: side.id, ...data },
        update: data,
      });
    }

    try {
      await this.rounds.stopRound(roundId);
    } catch (error) {
      this.logger.error({ error, roundId }, 'BOTABOT_STOP: failed to open voting');
    }

    this.logger.info({ roundId, reason, lines: this.lines.length }, 'BOTABOT_STOP: duel finished, voting opened');
    this.eventLogger?.log({
      sessionId: this.sessionId,
      eventType: 'botabot_stopped',
      actorType: reason === 'admin' ? 'admin' : 'system',
      targetType: 'round',
      targetId: roundId,
      metadata: { reason, topic: this.topic, a: this.a, b: this.b, lines: this.lines },
    });
    this.broadcast();
  }

  private broadcast() {
    this.hub.broadcastToTelao(this.snapshot());
  }
}

export function buildPrompt(topic: string, speaker: 'a' | 'b', a: Side, b: Side, lines: Line[]): string {
  const me = speaker === 'a' ? a : b;
  const other = speaker === 'a' ? b : a;
  let history = lines.map((l) => `${l.speaker === 'a' ? a.nickname : b.nickname}: ${l.text}`).join('\n\n');
  if (history.length > HISTORY_MAX_CHARS) history = '…' + history.slice(-HISTORY_MAX_CHARS);

  return [
    'Bot-a-Bot: uma conversa entre duas IAs.',
    `Tema: ${topic}`,
    `Você é ${me.nickname}. Sua identidade: ${me.persona}`,
    `Você conversa com ${other.nickname}, cuja identidade é: ${other.persona}`,
    '',
    `Regras: fique no personagem o tempo todo; seja coerente com tudo o que já foi dito; responda só com a SUA próxima fala (2 a 4 frases), em português, sem narração e sem escrever a fala de ${other.nickname}.`,
    '',
    'Conversa até agora:',
    history || `(ninguém falou ainda — você abre a conversa)`,
    '',
    `${me.nickname}:`,
  ].join('\n');
}

/** Modelos pequenos repetem o próprio rótulo e continuam escrevendo pelo outro: corta os dois. */
export function cleanLine(text: string, myNick: string, otherNick: string): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let t = text.replace(new RegExp(`^\\s*\\**${esc(myNick)}\\**\\s*:\\**\\s*`, 'i'), '');
  const cut = t.search(new RegExp(`(^|\\n)\\s*\\**${esc(otherNick)}\\**\\s*:`, 'i'));
  if (cut >= 0) t = t.slice(0, cut);
  return t.trim();
}

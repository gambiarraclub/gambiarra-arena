import { describe, it, expect, vi } from 'vitest';
import { BotabotEngine, cleanLine, buildPrompt } from './botabot.js';

function setup() {
  const sent: any[] = [];
  const upserts: any[] = [];
  const hub = {
    sendToParticipant: vi.fn((pid: string, msg: any) => (sent.push({ pid, msg }), true)),
    broadcastToTelao: vi.fn(),
  };
  const rounds = {
    createRound: vi.fn(async () => ({ id: 'r1', index: 3 })),
    startRound: vi.fn(async () => ({})),
    stopRound: vi.fn(async () => ({})),
  };
  const prisma = {
    participant: {
      findMany: vi.fn(async () => [
        { id: 'pa', nickname: 'Ana' },
        { id: 'pb', nickname: 'Beto' },
      ]),
    },
    metrics: { upsert: vi.fn(async (args: any) => upserts.push(args)) },
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const engine = new BotabotEngine(prisma as any, hub, rounds, logger as any);
  return { engine, sent, upserts, rounds };
}

describe('BotabotEngine', () => {
  it('alterna turnos, ignora quem não é da vez e abre votação no fim', async () => {
    const { engine, sent, upserts, rounds } = setup();
    await engine.start({
      sessionId: 's', topic: 'pizza', participantA: 'pa', participantB: 'pb',
      personaA: 'pirata', personaB: 'coach', turns: 3,
    });
    expect(rounds.startRound).toHaveBeenCalledWith('r1', { silent: true });

    expect(sent[0].pid).toBe('pa');
    const r0 = sent[0].msg.round;
    expect(engine.ownsRound(r0)).toBe(true);
    engine.handleTurnDone('pb', r0, 'intrometido', 5); // fora da vez: ignorado
    engine.handleTurnDone('pa', r0, 'Ana: Arr, pizza!\nBeto: eu falo por ele', 4);

    expect(sent[1].pid).toBe('pb');
    expect(sent[1].msg.prompt).toContain('Ana: Arr, pizza!');
    expect(sent[1].msg.prompt).not.toContain('eu falo por ele');
    engine.handleTurnDone('pb', sent[1].msg.round, 'Foco no carboidrato!', 4);
    engine.handleTurnDone('pa', sent[2].msg.round, '', 0);
    await vi.waitFor(() => expect(rounds.stopRound).toHaveBeenCalledWith('r1'));

    expect(engine.isRunning()).toBe(false);
    const byPid = Object.fromEntries(upserts.map((u) => [u.create.participantId, u.create]));
    expect(byPid.pa.generatedContent).toBe('🎭 pirata\n\nArr, pizza!\n\n(sem resposta)');
    expect(byPid.pb.generatedContent).toBe('🎭 coach\n\nFoco no carboidrato!');
    expect(byPid.pa.tokens).toBe(4);
  });

  it('recusa o mesmo participante dos dois lados', async () => {
    const { engine } = setup();
    await expect(engine.start({
      sessionId: 's', topic: 't', participantA: 'pa', participantB: 'pa', personaA: 'x', personaB: 'y',
    })).rejects.toThrow();
  });
});

describe('cleanLine / buildPrompt', () => {
  it('tira o próprio rótulo e corta a fala do outro', () => {
    expect(cleanLine('**Ana:** oi\nBeto: tchau', 'Ana', 'Beto')).toBe('oi');
    expect(cleanLine('Beto: só o outro', 'Ana', 'Beto')).toBe('');
  });

  it('termina com o rótulo de quem fala', () => {
    const p = buildPrompt('t', 'b', { id: 'a', nickname: 'Ana', persona: 'x' }, { id: 'b', nickname: 'Beto', persona: 'y' }, []);
    expect(p.endsWith('Beto:')).toBe(true);
  });
});

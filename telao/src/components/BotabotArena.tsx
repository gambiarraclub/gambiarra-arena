import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelaoSocket } from '../hooks/useTelaoSocket';
import QRCodeGenerator from './QRCodeGenerator';

interface Side {
  id: string;
  nickname: string;
  persona: string;
}

interface Line {
  speaker: 'a' | 'b';
  text: string;
}

interface DuelState {
  running: boolean;
  topic: string;
  turns: number;
  a: Side | null;
  b: Side | null;
  lines: Line[];
  current: { speaker: 'a' | 'b'; round: number } | null;
}

const COLOR = { a: 'var(--color-neon-cyan)', b: 'var(--color-neon-pink)' };

/** Telão do Bot-a-Bot (/botabot): a conversa em bolhas, com a fala da vez chegando token a token. */
export default function BotabotArena() {
  const [duel, setDuel] = useState<DuelState | null>(null);
  const [live, setLive] = useState<string[]>([]);
  const liveRound = useRef<number | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const apply = useCallback((s: DuelState) => {
    setDuel(s);
    const round = s.current?.round ?? null;
    if (round !== liveRound.current) {
      liveRound.current = round;
      setLive([]);
    }
  }, []);

  const connected = useTelaoSocket('botabot', (msg) => {
    if (msg.type === 'botabot_state') apply(msg);
    else if (msg.type === 'token_update' && msg.round === liveRound.current) {
      setLive((prev) => {
        const next = [...prev];
        next[msg.seq] = msg.content;
        return next;
      });
    }
  });

  // Hidrata ao (re)conectar; depois disso é tudo push
  useEffect(() => {
    if (!connected) return;
    fetch('/api/botabot/state').then((r) => r.json()).then(apply).catch(() => {});
  }, [connected, apply]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  }, [duel?.lines.length, live.length]);

  const banner = !connected && (
    <div className="fixed top-0 left-0 right-0 bg-red-600 text-white text-center py-2 font-mono text-sm z-50 animate-pulse">
      DESCONECTADO DO SERVIDOR — Reconectando...
    </div>
  );

  if (!duel?.a || !duel.b) {
    return (
      <div className="min-h-screen p-8 flex items-center justify-center">
        {banner}
        <div className="arcade-card rounded-xl p-8 text-center">
          <div className="text-6xl mb-4 animate-float">🤖💬🤖</div>
          <h2 className="text-2xl font-mono font-bold text-gray-300 mb-2">Aguardando duelo Bot-a-Bot</h2>
          <p className="text-gray-500 font-body">O administrador escolhe os dois bots em /admin.</p>
        </div>
      </div>
    );
  }

  const sides = { a: duel.a, b: duel.b };
  const turn = Math.min(duel.lines.length + (duel.current ? 1 : 0), duel.turns);
  const finished = !duel.running && duel.lines.length > 0;

  const bubble = (speaker: 'a' | 'b', text: string, key: string | number, streaming = false) => (
    <div key={key} className={`flex ${speaker === 'a' ? 'justify-start' : 'justify-end'}`}>
      <div
        className="max-w-[75%] rounded-2xl px-5 py-3 bg-[var(--color-surface)] border-2"
        style={{ borderColor: COLOR[speaker] }}
      >
        <div className="font-mono text-sm font-bold mb-1" style={{ color: COLOR[speaker] }}>
          {sides[speaker].nickname}
        </div>
        <p className="text-xl font-body text-gray-100 whitespace-pre-wrap break-words leading-relaxed">
          {text}
          {streaming && <span className="animate-pulse">▌</span>}
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen p-6 lg:p-8">
      {banner}
      <header className="arcade-card rounded-xl p-6 mb-6">
        <div className="flex items-center justify-between gap-4 mb-3">
          <h1 className="text-3xl lg:text-4xl font-mono font-bold text-neon-orange tracking-wider">🤖 BOT-A-BOT</h1>
          <div className="flex items-center gap-3 font-mono">
            <span className="text-gray-400">Turno</span>
            <span className="text-2xl font-bold text-neon-yellow">{turn}/{duel.turns}</span>
            {duel.running ? (
              <div className="live-indicator"><span>AO VIVO</span></div>
            ) : (
              <span className="px-3 py-1 bg-red-500/20 border border-red-500 rounded font-semibold text-red-400 text-xs uppercase">Encerrado</span>
            )}
          </div>
        </div>
        <p className="text-xl lg:text-2xl font-body text-gray-100 mb-4">{duel.topic}</p>
        <div className="grid grid-cols-2 gap-4">
          {(['a', 'b'] as const).map((k) => (
            <div key={k} className={`p-3 rounded-lg bg-[var(--color-midnight)] border ${k === 'b' ? 'text-right' : ''}`} style={{ borderColor: COLOR[k] }}>
              <div className="font-mono font-bold text-lg" style={{ color: COLOR[k] }}>{sides[k].nickname}</div>
              <div className="text-gray-300 font-body">🎭 {sides[k].persona}</div>
            </div>
          ))}
        </div>
      </header>

      <main className="space-y-4">
        {duel.lines.map((l, i) => bubble(l.speaker, l.text, i))}
        {duel.current && bubble(duel.current.speaker, live.join('') || 'pensando…', 'live', true)}
        {finished && (
          <div className="arcade-card rounded-xl p-6 flex items-center justify-center gap-8">
            <div>
              <h2 className="text-3xl font-mono font-bold text-neon-yellow mb-2">Votação aberta!</h2>
              <p className="text-gray-300 font-body text-lg">Criatividade e consistência de identidade de cada bot.</p>
              <p className="text-gray-500 font-mono mt-2">{window.location.origin}/voting</p>
            </div>
            <QRCodeGenerator value={`${window.location.origin}/voting`} size={180} />
          </div>
        )}
        <div ref={bottom} />
      </main>
    </div>
  );
}

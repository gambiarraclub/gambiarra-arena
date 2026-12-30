import { useEffect, useState } from 'react';

interface Participant {
  id: string;
  nickname: string;
  connected: boolean;
}

interface Props {
  participants: Participant[];
  onChange: () => void;
  notify: { success: (m: string) => void; error: (m: string) => void };
}

const API_BASE = '/api';

/** Formulário do duelo Bot-a-Bot no /admin: escolhe os dois bots, tema e personas. */
export function BotabotControl({ participants, onChange, notify }: Props) {
  const [topic, setTopic] = useState('');
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [personaA, setPersonaA] = useState('');
  const [personaB, setPersonaB] = useState('');
  const [turns, setTurns] = useState(10);
  const [maxTokens, setMaxTokens] = useState(200);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${API_BASE}/botabot/state`).then((r) => r.json()).then((s) => setRunning(!!s.running)).catch(() => {});
  }, []);

  const online = participants.filter((p) => p.connected);

  const post = async (path: string, body?: object) => {
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/botabot/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
      setRunning(!!data.running);
      onChange();
      return true;
    } catch (err) {
      notify.error(`Bot-a-Bot: ${(err as Error).message}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!topic.trim() || !a || !b || !personaA.trim() || !personaB.trim()) {
      notify.error('Preencha tema, os dois participantes e as duas personas');
      return;
    }
    if (await post('start', { topic, participantA: a, participantB: b, personaA, personaB, turns, maxTokens })) {
      notify.success('Duelo iniciado! Abra /botabot no telão');
    }
  };

  const stop = async () => {
    if (await post('stop')) notify.success('Duelo encerrado, votação aberta');
  };

  const pick = (value: string, set: (v: string) => void, label: string) => (
    <select value={value} onChange={(e) => set(e.target.value)} className="w-full bg-gray-800 text-white p-2 rounded">
      <option value="">{label}</option>
      {online.map((p) => (
        <option key={p.id} value={p.id}>{p.nickname}</option>
      ))}
    </select>
  );

  return (
    <div className="bg-gray-800 rounded-lg p-6 mb-6">
      <h2 className="text-2xl font-bold mb-2">🤖 Bot-a-Bot</h2>
      <p className="text-sm text-gray-400 mb-4">
        Dois LLMs conversam por turnos, cada um com uma persona. O telão em <code>/botabot</code> mostra a conversa; no fim
        a votação abre sozinha (criatividade e consistência de identidade).
      </p>
      <div className="space-y-4">
        <input
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          className="w-full bg-gray-700 text-white p-3 rounded"
          placeholder="Tema da conversa (ex.: abacaxi na pizza é crime?)"
        />
        <div className="grid md:grid-cols-2 gap-4">
          {([[a, setA, personaA, setPersonaA, 'Bot 1'], [b, setB, personaB, setPersonaB, 'Bot 2']] as const).map(
            ([pid, setPid, persona, setPersona, label]) => (
              <div key={label} className="p-4 bg-gray-700 rounded space-y-2">
                {pick(pid, setPid, `${label}: escolha o participante`)}
                <input
                  value={persona}
                  onChange={(e) => setPersona(e.target.value)}
                  className="w-full bg-gray-800 text-white p-2 rounded"
                  placeholder={`Persona do ${label} (ex.: pirata aposentado)`}
                />
              </div>
            )
          )}
        </div>
        <div className="flex flex-wrap gap-4 items-end">
          <label className="text-sm">
            Turnos
            <input type="number" min={2} max={60} value={turns} onChange={(e) => setTurns(Number(e.target.value))}
              className="block w-24 bg-gray-700 text-white p-2 rounded" />
          </label>
          <label className="text-sm">
            Máx. tokens por fala
            <input type="number" min={16} max={2000} value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))}
              className="block w-32 bg-gray-700 text-white p-2 rounded" />
          </label>
          {running ? (
            <button onClick={stop} disabled={busy} className="bg-red-600 hover:bg-red-700 px-6 py-2 rounded font-bold disabled:opacity-50">
              Encerrar duelo e abrir votação
            </button>
          ) : (
            <button onClick={start} disabled={busy} className="bg-blue-600 hover:bg-blue-700 px-6 py-2 rounded font-bold disabled:opacity-50">
              Iniciar duelo
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { PrismaClient } from '@prisma/client';
import { WebSocketHub } from './ws/hub.js';
import { RoundManager } from './core/rounds.js';
import { VoteManager } from './core/votes.js';
import { MetricsManager } from './core/metrics.js';
import { EventLogger } from './core/eventlog.js';
import { WorldEngine } from './core/world.js';
import { BotabotEngine } from './core/botabot.js';
import { setupRoutes } from './http/routes.js';
import path from 'path';
import fs from 'fs';

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const NODE_ENV = process.env.NODE_ENV || 'development';

// Ensure logs directory exists
const logsDir = path.join(import.meta.dirname ?? '.', '..', 'logs');
fs.mkdirSync(logsDir, { recursive: true });

// Generate daily log file path
const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
const logFilePath = path.join(logsDir, `server-${today}.log`);

const app = Fastify({
  logger: {
    level: 'info', // Capture info+ for file; console transport filters to warn
    transport: {
      targets: [
        // Console: only warnings and errors, pretty-printed in dev
        ...(NODE_ENV === 'development'
          ? [{
              target: 'pino-pretty',
              level: 'warn' as const,
              options: {
                colorize: true,
                translateTime: 'HH:MM:ss Z',
                ignore: 'pid,hostname',
              },
            }]
          : [{
              target: 'pino/file',
              level: 'warn' as const,
              options: { destination: 1 }, // stdout
            }]),
        // File: everything at info level and above — the forensic record
        {
          target: 'pino/file',
          level: 'info' as const,
          options: {
            destination: logFilePath,
            mkdir: true,
          },
        },
      ],
    },
  },
  requestIdLogLabel: 'reqId',
  disableRequestLogging: false, // Enable HTTP request logging for forensics
  requestIdHeader: 'x-request-id',
  trustProxy: true, // Trust X-Forwarded-For headers
});

// Database
const prisma = new PrismaClient({
  log: ['error'], // Only log errors
});

// Make Prisma available in routes
app.decorate('prisma', prisma);

declare module 'fastify' {
  interface FastifyInstance {
    prisma: PrismaClient;
  }
}

// CORS
await app.register(cors, {
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true,
});

// Rate limiting
const rateLimitMax = parseInt(process.env.RATE_LIMIT_MAX || '500', 10);
const rateLimitWindow = parseInt(process.env.RATE_LIMIT_TIME_WINDOW || '60000', 10);
app.log.info({ rateLimitMax, rateLimitWindow, logFilePath }, 'Server config loaded');

await app.register(rateLimit, {
  max: rateLimitMax,
  timeWindow: rateLimitWindow,
  // The telão talks to the server through the Vite dev proxy, so ALL of its
  // REST polling (/admin, /control, arena, etc.) arrives as 127.0.0.1 — a single
  // rate-limit bucket that fills fast with multiple tabs. Localhost is the
  // trusted operator machine + the proxy, so exempt it. LAN participants have
  // other IPs and stay limited (and they use WebSocket anyway, which is exempt).
  allowList: ['127.0.0.1', '::1'],
  onExceeding: (req, key) => {
    app.log.info(
      { ip: key, method: req.method, url: req.url, rateLimitMax },
      'RATE_LIMIT_APPROACHING: client nearing rate limit'
    );
  },
  onExceeded: (req, key) => {
    app.log.warn(
      { ip: key, method: req.method, url: req.url, rateLimitMax },
      'RATE_LIMIT_EXCEEDED: client blocked with 429 Too Many Requests'
    );
  },
});

// WebSocket
await app.register(websocket, {
  options: {
    perMessageDeflate: process.env.WS_COMPRESSION === 'true',
    maxPayload: parseInt(process.env.WS_MAX_PAYLOAD || '1048576', 10),
  },
});

// Initialize managers
const eventLogger = new EventLogger(prisma, app.log);
const hub = new WebSocketHub(prisma, app.log, eventLogger);
const roundManager = new RoundManager(prisma, hub, app.log, eventLogger);
const voteManager = new VoteManager(prisma, app.log, eventLogger);
const metricsManager = new MetricsManager(prisma);

// Agent world (2D arena mode) — shares the same WS hub
const worldEngine = new WorldEngine(hub, app.log, eventLogger);
hub.setWorldEngine(worldEngine);

// Bot-a-Bot (duelo de conversa entre dois participantes) — turnos via challenge direcionado
const botabotEngine = new BotabotEngine(prisma, hub, roundManager, app.log, eventLogger);
hub.setBotabotEngine(botabotEngine);

// SQLite tuning for bursts of concurrent connects/disconnects (e.g. 25+ people
// joining at once). WAL lets readers and the writer work without blocking each
// other; busy_timeout makes a contended write wait instead of erroring with
// SQLITE_BUSY ("database is locked").
try {
  // Use queryRaw for all: several PRAGMAs return a row (journal_mode, busy_timeout),
  // which $executeRaw rejects with "Execute returned results".
  await prisma.$queryRawUnsafe('PRAGMA journal_mode=WAL;');
  await prisma.$queryRawUnsafe('PRAGMA busy_timeout=5000;');
  await prisma.$queryRawUnsafe('PRAGMA synchronous=NORMAL;');
  app.log.info('SQLite: WAL mode + busy_timeout(5s) enabled');
} catch (err) {
  app.log.warn({ err }, 'Failed to apply SQLite PRAGMAs (continuing)');
}

// Startup cleanup: Mark all participants as disconnected
// This handles the case where the server crashed or restarted
// and the database still has stale connected=true records
await prisma.participant.updateMany({
  data: { connected: false },
});
app.log.info('Startup: Marked all participants as disconnected');

// Log HTTP responses — critical for diagnosing rate limit issues
app.addHook('onResponse', (request, reply, done) => {
  const statusCode = reply.statusCode;
  // Always log 429s prominently, log other requests at info
  if (statusCode === 429) {
    app.log.warn(
      {
        method: request.method,
        url: request.url,
        statusCode,
        ip: request.ip,
        responseTime: reply.elapsedTime?.toFixed(1),
      },
      'HTTP_429: Request rate-limited'
    );
  } else {
    app.log.info(
      {
        method: request.method,
        url: request.url,
        statusCode,
        ip: request.ip,
        responseTime: reply.elapsedTime?.toFixed(1),
      },
      'HTTP request completed'
    );
  }
  done();
});

// WebSocket route — exempt from rate limiting
app.register(async (app) => {
  app.get('/ws', { websocket: true, config: { rateLimit: false } }, (socket, request) => {
    app.log.info({ ip: request.ip }, 'WS_UPGRADE: WebSocket connection opened');
    hub.handleConnection(socket);
  });
});

// Serve the participant browser clients from client-browser/.
// Exempt from rate limiting: static pages 25+ people load near-simultaneously.
//   /agent  -> agent.html  (Mundo de Agentes)
//   /client -> client.html (modo desafio: texto / SVG)
function serveBrowserClient(file: string) {
  return async (_request: FastifyRequest, reply: FastifyReply) => {
    const candidates = [
      path.join(import.meta.dirname ?? '.', '..', '..', 'client-browser', file),
      path.join(process.cwd(), '..', 'client-browser', file),
      path.join(process.cwd(), 'client-browser', file),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        reply.header('Content-Type', 'text/html; charset=utf-8');
        // Participants iterate with us during the event — never let a browser
        // cache an old page/module (blank-SVG bug was a stale cached client).
        reply.header('Cache-Control', 'no-store');
        return fs.readFileSync(p, 'utf-8');
      }
    }
    reply.code(404);
    return `${file} not found`;
  };
}
app.get('/agent', { config: { rateLimit: false } }, serveBrowserClient('agent.html'));
app.get('/client', { config: { rateLimit: false } }, serveBrowserClient('client.html'));

// Shared modules/styles used by both browser clients (client-browser/shared/).
const ASSET_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
app.get('/client-assets/:file', { config: { rateLimit: false } }, async (request: FastifyRequest, reply: FastifyReply) => {
  const { file } = request.params as { file: string };
  const ext = path.extname(file);
  if (!/^[\w.-]+$/.test(file) || !ASSET_TYPES[ext]) {
    reply.code(404);
    return 'not found';
  }
  const candidates = [
    path.join(import.meta.dirname ?? '.', '..', '..', 'client-browser', 'shared', file),
    path.join(process.cwd(), '..', 'client-browser', 'shared', file),
    path.join(process.cwd(), 'client-browser', 'shared', file),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      reply.header('Content-Type', ASSET_TYPES[ext]);
      reply.header('Cache-Control', 'no-store');
      return fs.readFileSync(p, 'utf-8');
    }
  }
  reply.code(404);
  return `${file} not found`;
});

// HTTP routes
await setupRoutes(app, hub, roundManager, voteManager, metricsManager, worldEngine, botabotEngine, eventLogger);

// ---- Automatic data snapshots ----
// Dump the active session's full data (participants, rounds, metrics, votes,
// events) to a timestamped JSON on disk — a safety net so research data is
// never lost even if nobody remembers to hit Export. The SQLite DB stays the
// durable source of truth; these are convenience artifacts ready for analysis.
const snapshotsDir = path.join(import.meta.dirname ?? '.', '..', 'data', 'snapshots');
async function dumpSnapshot(reason: string) {
  try {
    const session = await prisma.session.findFirst({
      where: { status: 'active' },
      orderBy: { createdAt: 'desc' },
      include: {
        participants: true,
        rounds: { include: { metrics: true, votes: true } },
        events: { orderBy: { timestamp: 'asc' } },
      },
    });
    if (!session) return;
    fs.mkdirSync(snapshotsDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(snapshotsDir, `session-${session.id}-${ts}.json`);
    fs.writeFileSync(file, JSON.stringify({ reason, exportedAt: new Date().toISOString(), session }, null, 2));
    app.log.info({ file, reason, events: session.events.length }, 'SNAPSHOT: session data written to disk');
  } catch (err) {
    app.log.error({ err }, 'SNAPSHOT_FAILED');
  }
}
// Periodic snapshot every 10 minutes (also survives a non-graceful exit).
const snapshotInterval = setInterval(() => {
  void dumpSnapshot('periodic');
}, 10 * 60 * 1000);

// Graceful shutdown
const shutdown = async () => {
  app.log.info('Shutting down gracefully...');
  clearInterval(snapshotInterval);
  await dumpSnapshot('shutdown');
  worldEngine.cleanup();
  botabotEngine.cleanup();
  hub.cleanup();
  await prisma.$disconnect();
  await app.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Start server
try {
  await app.listen({ port: PORT, host: HOST });

  console.log(`
╔═══════════════════════════════════════════════════════╗
║  🎮 Gambiarra LLM Club Arena Local                   ║
║  Server running on http://${HOST}:${PORT}              ║
║  WebSocket: ws://${HOST}:${PORT}/ws                    ║
╚═══════════════════════════════════════════════════════╝
  `);
} catch (err) {
  console.error('Failed to start server:', err);
  process.exit(1);
}

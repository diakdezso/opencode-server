import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { spawn, ChildProcess } from 'child_process';
import { createInterface } from 'readline';
import { readFileSync, existsSync, writeFileSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';
import { Expo, type ExpoPushMessage } from 'expo-server-sdk';

dotenv.config();

// ─── Configuration ──────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3000', 10);
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || path.resolve(process.cwd(), '..');
const CORS_ORIGINS = process.env.CORS_ORIGINS?.split(',') || ['*'];
const MAX_CONNECTIONS = parseInt(process.env.MAX_CONNECTIONS || '5', 10);
const MAX_MESSAGE_LENGTH = parseInt(process.env.MAX_MESSAGE_LENGTH || '8000', 10);
const KEYS_FILE = process.env.KEYS_FILE || '/data/keys.json';
const NODE_ENV = process.env.NODE_ENV || 'development';

// ─── Expo Push Notifications ────────────────────────────────────────

const expo = new Expo();

interface PushTokenEntry {
  token: string;
  socketId: string;
  keyName: string;
  registeredAt: number;
}

const pushTokens = new Map<string, PushTokenEntry>(); // socketId -> PushTokenEntry

async function sendPushNotification(
  socketId: string,
  title: string,
  body: string,
): Promise<void> {
  const entry = pushTokens.get(socketId);
  if (!entry || !Expo.isExpoPushToken(entry.token)) return;

  const messages: ExpoPushMessage[] = [
    {
      to: entry.token,
      title,
      body,
      sound: 'default',
      priority: 'high',
      channelId: 'default',
    },
  ];

  try {
    await expo.sendPushNotificationsAsync(messages);
    console.log(`[push] Sent to ${entry.keyName}: ${title}`);
  } catch (err) {
    console.error('[push] Failed:', err);
  }
}

// ─── Session Tracking ───────────────────────────────────────────────

interface SessionRecord {
  id: string;
  title?: string;
  createdAt: number;
  messageCount: number;
  lastUsedAt: number;
}

// Per-key session tracking
const sessionsByKey = new Map<string, Map<string, SessionRecord>>();

function trackSession(keyName: string, sessionId: string, messageText?: string): void {
  if (!sessionsByKey.has(keyName)) {
    sessionsByKey.set(keyName, new Map());
  }
  const sessions = sessionsByKey.get(keyName)!;
  const existing = sessions.get(sessionId);

  if (existing) {
    existing.messageCount += 1;
    existing.lastUsedAt = Date.now();
    if (!existing.title && messageText) {
      existing.title = messageText.slice(0, 60) + (messageText.length > 60 ? '...' : '');
    }
  } else {
    sessions.set(sessionId, {
      id: sessionId,
      title: messageText
        ? messageText.slice(0, 60) + (messageText.length > 60 ? '...' : '')
        : undefined,
      createdAt: Date.now(),
      messageCount: 1,
      lastUsedAt: Date.now(),
    });
  }
}

function getSessionsList(keyName: string): SessionRecord[] {
  const sessions = sessionsByKey.get(keyName);
  if (!sessions) return [];
  return Array.from(sessions.values())
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, 50);
}

// ─── API Key Management ─────────────────────────────────────────────

interface ApiKey {
  id: string;
  key: string;
  name: string;
  created: string;
  lastUsed?: string;
  active: boolean;
}

function loadKeys(): ApiKey[] {
  if (existsSync(KEYS_FILE)) {
    try {
      return JSON.parse(readFileSync(KEYS_FILE, 'utf-8'));
    } catch (e) {
      console.error(`Failed to parse keys file ${KEYS_FILE}:`, e);
    }
  }

  const envKeys = process.env.API_KEYS;
  if (envKeys) {
    return envKeys.split(',').map((k, i) => ({
      id: `env-${i}`,
      key: k.trim(),
      name: `env-key-${i}`,
      created: new Date().toISOString(),
      active: true,
    }));
  }

  const singleKey = process.env.API_KEY;
  if (singleKey && singleKey !== 'opencode') {
    return [{
      id: 'default',
      key: singleKey,
      name: 'default',
      created: new Date().toISOString(),
      active: true,
    }];
  }

  if (NODE_ENV === 'development') {
    console.warn('⚠  Using default API key "opencode" — NOT safe for production!');
    return [{
      id: 'dev',
      key: 'opencode',
      name: 'dev-default',
      created: new Date().toISOString(),
      active: true,
    }];
  }

  console.error('✖  No API keys configured! Set API_KEYS, API_KEY env var, or create a keys file.');
  process.exit(1);
}

let apiKeys = loadKeys();
console.log(`Loaded ${apiKeys.length} API key(s)`);

function validateKey(token: string): ApiKey | null {
  const found = apiKeys.find((k) => k.active && k.key === token);
  if (found) {
    found.lastUsed = new Date().toISOString();
  }
  return found || null;
}

function saveKeys(): void {
  try {
    writeFileSync(KEYS_FILE, JSON.stringify(apiKeys, null, 2));
  } catch {
    // Non-fatal: keys stay in memory
  }
}

// ─── Express Setup ──────────────────────────────────────────────────

const app = express();

app.use(
  helmet({
    contentSecurityPolicy: false,
  }),
);

app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests' },
  }),
);

app.use(
  cors({
    origin: CORS_ORIGINS.includes('*') ? '*' : CORS_ORIGINS,
  }),
);

app.use(express.json());

// Health check
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    version: '1.2.0',
    connections: io.engine.clientsCount,
    maxConnections: MAX_CONNECTIONS,
  });
});

// ─── Key Management Endpoints (admin only) ──────────────────────────

function isAdmin(req: express.Request): boolean {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7);
  return apiKeys.length > 0 && apiKeys[0].key === token;
}

app.get('/keys', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
  res.json(
    apiKeys.map((k) => ({
      id: k.id,
      name: k.name,
      created: k.created,
      lastUsed: k.lastUsed,
      active: k.active,
      keyPreview: k.key.substring(0, 8) + '...',
    })),
  );
});

app.post('/keys', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
  const name = req.body?.name || `client-${apiKeys.length}`;
  const newKey: ApiKey = {
    id: randomUUID(),
    key: `oc_${randomUUID().replace(/-/g, '')}`,
    name,
    created: new Date().toISOString(),
    active: true,
  };
  apiKeys.push(newKey);
  saveKeys();
  console.log(`New API key created: ${newKey.name} (${newKey.id})`);
  res.status(201).json({
    id: newKey.id,
    name: newKey.name,
    key: newKey.key,
    message: "Save this key — it won't be shown again in full.",
  });
});

app.delete('/keys/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = apiKeys.find((k) => k.id === req.params.id);
  if (!key) return res.status(404).json({ error: 'Key not found' });
  if (key.id === apiKeys[0]?.id)
    return res.status(400).json({ error: 'Cannot revoke admin key' });
  key.active = false;
  saveKeys();
  console.log(`API key revoked: ${key.name} (${key.id})`);
  res.json({ ok: true });
});

// ─── Socket.IO Setup ────────────────────────────────────────────────

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: CORS_ORIGINS.includes('*') ? '*' : CORS_ORIGINS,
    methods: ['GET', 'POST'],
  },
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
  },
  pingTimeout: 20000,
  pingInterval: 25000,
});

// Auth + connection limit
io.use((socket, next) => {
  if (io.engine.clientsCount >= MAX_CONNECTIONS) {
    return next(new Error('Server at capacity'));
  }

  const token = socket.handshake.auth.token;
  if (!token) {
    return next(new Error('No API key provided'));
  }

  const apiKey = validateKey(token);
  if (!apiKey) {
    console.warn(`Auth failed from ${socket.handshake.address}`);
    return next(new Error('Invalid API key'));
  }

  (socket as any).apiKeyName = apiKey.name;
  console.log(`Auth OK: ${apiKey.name} from ${socket.handshake.address}`);
  next();
});

// Per-socket rate limiting
const socketRateLimits = new Map<string, number[]>();
const SOCKET_RATE_WINDOW = 60_000;
const SOCKET_RATE_MAX = 20;

function checkSocketRate(socketId: string): boolean {
  const now = Date.now();
  const timestamps = socketRateLimits.get(socketId) || [];
  const recent = timestamps.filter((t) => now - t < SOCKET_RATE_WINDOW);
  if (recent.length >= SOCKET_RATE_MAX) return false;
  recent.push(now);
  socketRateLimits.set(socketId, recent);
  return true;
}

// ─── opencode Event Parser ──────────────────────────────────────────

function parseOpencodeEvent(line: string): Record<string, unknown> | null {
  try {
    const event = JSON.parse(line);

    switch (event.type) {
      case 'text':
        return {
          type: 'assistant',
          text: event.part?.text || '',
          messageID: event.part?.messageID,
          sessionID: event.sessionID,
          timestamp: event.timestamp,
        };

      case 'tool_use': {
        const state = event.part?.state;
        if (!state) return null;
        const toolName = event.part?.tool || 'tool';
        const description = state.title || state.input?.description || '';
        const filePath = state.input?.filePath || state.metadata?.filepath || null;

        // Build input display string
        let input: string;
        if (toolName === 'edit' && state.input?.oldString && state.input?.newString) {
          // For edit: show old → new
          input = `${state.input.filePath || ''}\n--- old\n${state.input.oldString}\n+++ new\n${state.input.newString}`;
        } else {
          input =
            state.input?.command ||
            state.input?.content ||
            (state.input ? JSON.stringify(state.input, null, 2) : '');
        }

        // Build output — prefer metadata.diff (edit/patch), then state.output
        let output = '';
        if (state.metadata?.diff) {
          output = state.metadata.diff;
        } else if (state.output) {
          output = typeof state.output === 'string' ? state.output : JSON.stringify(state.output);
        } else if (state.metadata?.output) {
          output = typeof state.metadata.output === 'string' ? state.metadata.output : JSON.stringify(state.metadata.output);
        }

        // For write tool (new file), generate a diff from the content
        if (!output && toolName === 'write' && state.input?.content) {
          const fp = filePath || 'new file';
          const lines = String(state.input.content).split('\n');
          output = `--- /dev/null\n+++ ${fp}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l: string) => '+' + l).join('\n')}`;
        }

        return {
          type: 'tool',
          tool: toolName,
          description,
          input: typeof input === 'string' ? input : JSON.stringify(input),
          output: typeof output === 'string' ? output : JSON.stringify(output),
          status: state.status,
          filePath,
          isNewFile: state.metadata?.exists === false,
          isFileChange: ['write', 'edit', 'patch'].includes(toolName),
          sessionID: event.sessionID,
          timestamp: event.timestamp,
        };
      }

      case 'step_start':
        return {
          type: 'status',
          text: 'Thinking...',
          sessionID: event.sessionID,
          timestamp: event.timestamp,
        };

      case 'step_finish': {
        const tokens = event.part?.tokens;
        const cost = event.part?.cost;
        return {
          type: 'step_done',
          reason: event.part?.reason,
          cost,
          tokens: tokens
            ? {
                input: tokens.input,
                output: tokens.output,
                reasoning: tokens.reasoning,
              }
            : undefined,
          sessionID: event.sessionID,
          timestamp: event.timestamp,
        };
      }

      default:
        return null;
    }
  } catch {
    return null;
  }
}

// ─── Socket Connection Handler ──────────────────────────────────────

io.on('connection', (socket) => {
  const keyName = (socket as any).apiKeyName || 'unknown';
  const addr = socket.handshake.address;
  console.log(`[${keyName}] Connected: ${socket.id} from ${addr}`);

  let activeProcess: ChildProcess | null = null;
  let sessionID: string | undefined;
  let lastCommandText: string | undefined;

  socket.emit('status', {
    type: 'connected',
    message: 'Connected to opencode remote server',
  });

  // ─── Push Token Registration ─────────
  socket.on('register_push_token', (token: string) => {
    if (typeof token !== 'string' || !Expo.isExpoPushToken(token)) {
      console.warn(`[${keyName}] Invalid push token: ${token}`);
      return;
    }
    pushTokens.set(socket.id, {
      token,
      socketId: socket.id,
      keyName,
      registeredAt: Date.now(),
    });
    console.log(`[${keyName}] Push token registered`);
  });

  // ─── Session Listing ─────────────────
  socket.on('list_sessions', () => {
    const sessions = getSessionsList(keyName);
    socket.emit('sessions_list', sessions);
  });

  // ─── Resume Session ──────────────────
  socket.on('resume_session', (id: string) => {
    if (typeof id !== 'string' || !id.trim()) return;
    sessionID = id.trim();
    console.log(`[${keyName}] Resumed session: ${sessionID}`);
    socket.emit('status', {
      type: 'session_resumed',
      message: `Resumed session ${sessionID.slice(0, 8)}...`,
    });
  });

  // ─── Command Execution ───────────────

  // Stall detection: if no stdout for STALL_TIMEOUT_MS, kill the process.
  // This handles cases where opencode shows an interactive permission prompt
  // that cannot be answered in non-interactive mode.
  const STALL_TIMEOUT_MS = 60_000;

  function runOpencode(cmd: string, withSession: boolean): void {
    const args = ['run', '--format', 'json'];
    if (withSession && sessionID) {
      args.push('--session', sessionID);
    }
    args.push(cmd);

    console.log(`[${keyName}] Spawning: opencode ${args.join(' ').substring(0, 120)}`);

    const proc = spawn('opencode', args, {
      cwd: WORKSPACE_DIR,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Close stdin immediately — we cannot interact with prompts
    proc.stdin?.end();

    activeProcess = proc;

    // ─── Stall timer ─────────────────────
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let gotAnyOutput = false;

    function resetStallTimer() {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (!proc.killed) {
          console.warn(`[${keyName}] Stall detected (no output for ${STALL_TIMEOUT_MS / 1000}s) — killing process`);
          proc.kill('SIGTERM');
          setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
          }, 3000);
        }
      }, STALL_TIMEOUT_MS);
    }
    resetStallTimer();

    // ─── Stdout (JSON events) ────────────
    const rl = createInterface({ input: proc.stdout! });

    rl.on('line', (line) => {
      gotAnyOutput = true;
      resetStallTimer();

      const parsed = parseOpencodeEvent(line);
      if (!parsed) return;

      // Track session
      if (parsed.sessionID && typeof parsed.sessionID === 'string') {
        sessionID = parsed.sessionID as string;
        trackSession(keyName, parsed.sessionID as string, lastCommandText);
      }

      socket.emit('opencode_event', parsed);
    });

    // ─── Stderr ──────────────────────────
    let stderr = '';
    proc.stderr?.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stderr += chunk;
      resetStallTimer();

      // Detect permission prompts (TUI prompts on stderr)
      if (chunk.includes('Permission required') || chunk.includes('◆')) {
        console.warn(`[${keyName}] Interactive permission prompt detected — killing process`);
        proc.kill('SIGTERM');
      }
    });

    // ─── Process close ───────────────────
    proc.on('close', (code) => {
      if (stallTimer) clearTimeout(stallTimer);
      activeProcess = null;

      // If session not found, retry without --session (create new session)
      if (code !== 0 && withSession && sessionID && stderr.includes('Session not found')) {
        console.log(`[${keyName}] Session ${sessionID.slice(0, 8)} not found — starting new session`);
        sessionID = undefined;
        socket.emit('opencode_event', {
          type: 'system',
          text: 'Previous session not found. Starting a new session...',
          timestamp: Date.now(),
        });
        runOpencode(cmd, false);
        return;
      }

      // Detect killed due to permission prompt
      if (stderr.includes('Permission required')) {
        socket.emit('opencode_event', {
          type: 'error',
          text: 'opencode is requesting permission to access a directory outside your workspace. Please approve this in your opencode config or run the command from the correct project directory.',
          timestamp: Date.now(),
        });
      } else if (code !== 0 && code !== null) {
        console.error(
          `[${keyName}] Exit ${code}: ${stderr.substring(0, 200)}`,
        );
        socket.emit('opencode_event', {
          type: 'error',
          text: stderr.trim() || `opencode exited with code ${code}`,
          timestamp: Date.now(),
        });
      }

      socket.emit('opencode_event', { type: 'done', timestamp: Date.now() });

      // Send push notification if client is disconnected
      if (!socket.connected && pushTokens.has(socket.id)) {
        sendPushNotification(
          socket.id,
          '✅ Task Complete',
          lastCommandText
            ? `Finished: ${lastCommandText.slice(0, 50)}`
            : 'Your opencode task has completed.',
        );
      }
    });

    proc.on('error', (err) => {
      if (stallTimer) clearTimeout(stallTimer);
      console.error(`[${keyName}] Spawn error: ${err.message}`);
      socket.emit('opencode_event', {
        type: 'error',
        text: `Failed to run opencode: ${err.message}`,
        timestamp: Date.now(),
      });
      activeProcess = null;
    });
  }

  socket.on('command', (cmd: string) => {
    if (typeof cmd !== 'string' || !cmd.trim()) return;
    if (cmd.length > MAX_MESSAGE_LENGTH) {
      socket.emit('opencode_event', {
        type: 'error',
        text: `Message too long (max ${MAX_MESSAGE_LENGTH} chars)`,
        timestamp: Date.now(),
      });
      return;
    }

    if (!checkSocketRate(socket.id)) {
      socket.emit('opencode_event', {
        type: 'error',
        text: 'Rate limited — slow down',
        timestamp: Date.now(),
      });
      return;
    }

    if (activeProcess && !activeProcess.killed) {
      activeProcess.kill('SIGTERM');
    }

    lastCommandText = cmd;
    console.log(
      `[${keyName}] Run: ${cmd.substring(0, 80)}${cmd.length > 80 ? '...' : ''}`,
    );

    runOpencode(cmd, !!sessionID);
  });

  // ─── Abort ───────────────────────────
  socket.on('abort', () => {
    if (activeProcess && !activeProcess.killed) {
      console.log(`[${keyName}] Abort`);
      activeProcess.kill('SIGTERM');
    }
  });

  // ─── New Session ─────────────────────
  socket.on('new_session', () => {
    sessionID = undefined;
    lastCommandText = undefined;
    socket.emit('status', { type: 'new_session', message: 'New session started' });
  });

  // ─── Disconnect ──────────────────────
  socket.on('disconnect', () => {
    console.log(`[${keyName}] Disconnected: ${socket.id}`);
    socketRateLimits.delete(socket.id);
    // Don't delete push token immediately — task might still be running
    // Clean up after 5 minutes
    setTimeout(() => {
      if (!socket.connected) {
        pushTokens.delete(socket.id);
      }
    }, 5 * 60 * 1000);
    if (activeProcess && !activeProcess.killed) {
      activeProcess.kill('SIGTERM');
    }
  });
});

// ─── Graceful Shutdown ──────────────────────────────────────────────

function shutdown(signal: string): void {
  console.log(`\n${signal} received — shutting down...`);
  io.disconnectSockets(true);
  httpServer.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ─── Start ──────────────────────────────────────────────────────────

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 opencode-phone proxy server v1.2.0`);
  console.log(`   Port: ${PORT}`);
  console.log(`   Workspace: ${WORKSPACE_DIR}`);
  console.log(`   Environment: ${NODE_ENV}`);
  console.log(`   Max connections: ${MAX_CONNECTIONS}`);
  console.log(`   Push notifications: enabled`);
  console.log(`   API keys loaded: ${apiKeys.length}\n`);
});

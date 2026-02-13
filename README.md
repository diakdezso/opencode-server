# opencode-phone — Server

Node.js proxy server that bridges the [mobile app](../mobile/) to the `opencode` CLI. Runs on your machine (or VPS), handles authentication, WebSocket communication, push notifications, and spawns `opencode` processes against your project files.

## Prerequisites

- Node.js 20+
- `opencode` CLI installed globally (`npm i -g opencode`)
- An AI provider API key (Anthropic, OpenAI, Google, etc.)

## Quick Start (Development)

```bash
cd server
npm install
npm run dev      # Starts with nodemon, hot-reloads on changes
```

The server starts on `http://localhost:3000` by default. It expects `opencode` to be available in `PATH`.

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start with nodemon (watches `src/`, auto-restarts) |
| `npm run build` | Compile TypeScript → `dist/` |
| `npm start` | Run compiled JS (`dist/index.js`) |
| `npm run keygen` | Run the API key management CLI |

## Project Structure

```
server/
├── src/
│   ├── index.ts           # Express + Socket.IO + opencode proxy logic
│   └── keygen.ts          # CLI tool for API key management
├── dist/                  # Compiled output (gitignored)
├── Dockerfile             # Multi-stage production build
├── entrypoint.sh          # Container startup script
├── Caddyfile              # HTTPS reverse proxy config (for production)
├── docker-compose.yml     # Production stack (Caddy + server)
├── docker-compose.dev.yml # LAN-only stack (no Caddy)
├── tsconfig.json
└── package.json
```

## Configuration

All configuration is via environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP/WebSocket listen port |
| `WORKSPACE_DIR` | `../` (parent dir) | Path to the project opencode operates on |
| `KEYS_FILE` | `/data/keys.json` | Path to the API keys JSON file |
| `MAX_CONNECTIONS` | `5` | Max concurrent WebSocket clients |
| `MAX_MESSAGE_LENGTH` | `8000` | Max characters per message |
| `CORS_ORIGINS` | `*` | Comma-separated allowed origins |
| `NODE_ENV` | `development` | `production` enables stricter security |
| `ANTHROPIC_API_KEY` | — | Passed through to opencode |
| `OPENAI_API_KEY` | — | Passed through to opencode |
| `GOOGLE_API_KEY` | — | Passed through to opencode |

## API Key Management

Each connecting device needs its own API key (`oc_` prefixed). Keys are stored in a JSON file on the server.

```bash
# Initialize keys file + create admin key
npx ts-node src/keygen.ts init

# Generate a new key for a device
npx ts-node src/keygen.ts generate my-phone

# List all keys
npx ts-node src/keygen.ts list

# Revoke a key
npx ts-node src/keygen.ts revoke <key-id>
```

In Docker:
```bash
docker compose exec opencode-server node dist/keygen.js init
docker compose exec opencode-server node dist/keygen.js generate my-phone
docker compose exec opencode-server node dist/keygen.js list
docker compose exec opencode-server node dist/keygen.js revoke <key-id>
```

Admin keys can also manage keys via REST:
```bash
# List keys
curl -H "Authorization: Bearer oc_ADMIN_KEY" https://your-domain/keys

# Create key
curl -X POST -H "Authorization: Bearer oc_ADMIN_KEY" \
     -H "Content-Type: application/json" \
     -d '{"name": "new-device"}' https://your-domain/keys

# Revoke key
curl -X DELETE -H "Authorization: Bearer oc_ADMIN_KEY" https://your-domain/keys/<id>
```

## Endpoints

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `/health` | GET | No | Health check (used by Docker) |
| `/keys` | GET | Admin | List all API keys |
| `/keys` | POST | Admin | Create a new key |
| `/keys/:id` | DELETE | Admin | Revoke a key |

## WebSocket Events

The server uses Socket.IO for real-time communication with the mobile app. All WebSocket connections require a valid API key passed during the handshake.

### Client → Server
| Event | Description |
|---|---|
| `message` | Send a user message to opencode |
| `register-push-token` | Register an Expo Push token for background notifications |
| `list-sessions` | Request session history |

### Server → Client
| Event | Description |
|---|---|
| `assistant-message` | Streamed/complete assistant response |
| `tool-call` | Tool call with name, input, output |
| `error` | Error from opencode or the proxy |
| `sessions-list` | Response to `list-sessions` |
| `connected` | Acknowledgement on successful connection |

## Docker

### Production (with HTTPS via Caddy)

Requires a domain name with an A record pointing to your server.

```bash
cp .env.example .env   # Fill in DOMAIN, WORKSPACE_PATH, AI keys
docker compose up -d
```

Caddy automatically provisions a Let's Encrypt TLS certificate. Ports 80 and 443 must be open.

### LAN-Only (no domain)

```bash
docker compose -f docker-compose.dev.yml up -d
```

Accessible at `http://<your-lan-ip>:3000`.

### Dockerfile Details

- **Multi-stage build**: builder stage compiles TypeScript, production stage runs only compiled JS
- **Non-root user**: runs as `appuser` for security
- **Health check**: `wget` against `/health` every 30 seconds
- **opencode CLI**: installed globally in the container image

## Security

| Feature | Details |
|---|---|
| API key auth | All HTTP and WebSocket requests require a valid `oc_` key |
| Rate limiting | HTTP: 60 req/min, WebSocket: 20 msg/min per client |
| Connection limit | Max 5 concurrent clients (configurable) |
| Message length cap | 8000 characters (configurable) |
| Helmet | Security HTTP headers on all responses |
| Non-root container | Runs as unprivileged user in Docker |
| HTTPS | Caddy auto-provisions Let's Encrypt certs (production) |

## Tech Stack

| Concern | Library |
|---|---|
| Framework | Express 5 |
| Realtime | Socket.IO 4.8 |
| Security | Helmet 8, express-rate-limit 8 |
| Push | expo-server-sdk 5 |
| Language | TypeScript 5.9 |


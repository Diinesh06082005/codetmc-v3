# CodeCollab (CodeTMC) — Gemini MCP Setup Guide

This project exposes a full **Model Context Protocol (MCP)** server powered by `@modelcontextprotocol/sdk` with two transports:

1. **Streamable HTTP (`POST /mcp`)** — mounted inside your running Express + Socket.IO backend. Recommended for **live real-time collaboration** (updating room code, sending chat messages, and emitting broadcasts instantly to connected browsers).
2. **Stdio (`npm run mcp:stdio`)** — standalone local process talking to MongoDB and Judge0 over standard input/output. Works even when the web server is stopped (without live Socket.IO broadcasts).

---

## 1. Environment Variables (`server/.env`)

Add these variables to `server/.env` (see `server/.env.example`):

```env
MCP_API_KEY=replace-with-a-long-random-mcp-api-key
MCP_ACTOR_EMAIL=your-admin-email@example.com
MCP_RATE_LIMIT_WINDOW_MS=60000
MCP_RATE_LIMIT_MAX_REQUESTS=120
```

You can generate a strong random key with Node.js:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **Authentication:** Requests to `POST /mcp` accept **either**:
> - `Authorization: Bearer <MCP_API_KEY>` (or `x-mcp-api-key: <MCP_API_KEY>`)
> - An existing CodeCollab user JWT (`Authorization: Bearer <JWT>` or the `codetmc_session` cookie)

Discovery endpoint (no auth required):
- `GET http://localhost:5000/mcp/info`

---

## 2. Connect Gemini CLI

### Option A — Streamable HTTP (Recommended for live Socket.IO updates)

Start your CodeCollab backend first:

```bash
npm run dev -w server
```

Then register the MCP server in Gemini CLI:

```bash
gemini mcp add -s user -t http codecollab http://localhost:5000/mcp -H "Authorization: Bearer YOUR_MCP_API_KEY"
```

Or add it directly to `~/.gemini/settings.json` (or project `.gemini/settings.json`):

```json
{
  "mcpServers": {
    "codecollab": {
      "httpUrl": "http://localhost:5000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_API_KEY"
      },
      "timeout": 15000
    }
  }
}
```

### Option B — Local Stdio Transport

No running HTTP server needed (requires valid `MONGODB_URI` in `server/.env`):

```json
{
  "mcpServers": {
    "codecollab-stdio": {
      "command": "node",
      "args": ["C:/Users/dines/Desktop/CodeCollab/server/mcp/stdioServer.js"]
    }
  }
}
```

Verify inside Gemini CLI with:

```text
/mcp list
```

---

## 3. Available MCP Capabilities

### Tools
| Tool | Description |
|------|-------------|
| `get_platform_stats` | Live counts of users, rooms, teams, broadcasts, active rooms, and online users |
| `list_rooms` | Lists recent collaborative rooms (supports `limit` and `search`) |
| `get_room` | Reads full room code, creator, members, active online users, and history count |
| `create_room` | Creates a new room with optional custom `roomId` and starter `code` |
| `update_room_code` | Saves new code to MongoDB, emits live `code-change` over Socket.IO, optionally snapshots history |
| `get_room_history` | Lists saved revision snapshots for a room |
| `save_room_snapshot` | Saves a code snapshot to `room.history` (last 30) and emits `history-updated` |
| `execute_code` | Runs code via Judge0 (`javascript`, `typescript`, `python`, `java`, `cpp`, `c++`, `c`) |
| `send_room_message` | Sends a real-time chat message into a room (HTTP mode only) |
| `send_broadcast` | Saves and broadcasts a room or global announcement (role-checked) |
| `list_teams` | Lists teams accessible to the acting user |
| `create_team` | Creates a new collaboration team |

### Resources
- `codecollab://stats` — live JSON platform statistics
- `codecollab://rooms/{roomId}` — live room code and metadata (enumerable via resource list)

### Prompts
- `review_room_code` — loads room code into a structured code review prompt (`roomId`, optional `focus`)
- `explain_room_code` — loads room code into a step-by-step explanation prompt (`roomId`)

---

## 4. Quick Smoke Test with `curl`

Check discovery metadata:

```bash
curl http://localhost:5000/mcp/info
```

List registered MCP tools:

```bash
curl -X POST http://localhost:5000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer YOUR_MCP_API_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

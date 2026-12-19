import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpLimiter } from "../middleware/rateLimiter.js";
import { requireMcpAuth } from "./auth.js";
import { createCodeCollabMcpServer } from "./mcpServer.js";

export const mcpRouter = express.Router();

mcpRouter.use(mcpLimiter);

// Unauthenticated discovery metadata (does not expose sensitive data)
mcpRouter.get("/info", (req, res) => {
  res.json({
    success: true,
    name: "codecollab-mcp",
    version: "1.0.0",
    transport: "streamable-http",
    mode: "stateless",
    endpoint: "/mcp",
    auth: "Authorization: Bearer <MCP_API_KEY or CodeCollab JWT> (or x-mcp-api-key header)",
    capabilities: ["tools", "resources", "prompts"],
  });
});

// Streamable HTTP MCP endpoint (stateless mode: resilient across restarts and horizontal scaling)
mcpRouter.post("/", requireMcpAuth, async (req, res) => {
  const server = createCodeCollabMcpServer({
    io: req.app.locals.io || null,
    serverStartedAt: req.app.locals.serverStartedAt || null,
    mcpContext: req.mcpContext || null,
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP HTTP transport error:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal MCP server error",
        },
        id: null,
      });
    }
  }
});

// In stateless mode, standalone GET SSE streams and DELETE session teardowns are not used
mcpRouter.get("/", (req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed. Send MCP JSON-RPC requests via POST /mcp.",
    },
    id: null,
  });
});

mcpRouter.delete("/", (req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed in stateless MCP mode.",
    },
    id: null,
  });
});

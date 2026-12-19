import dotenv from "dotenv";
import mongoose from "mongoose";
import path from "path";
import { fileURLToPath } from "url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveActorUser } from "./auth.js";
import { createCodeCollabMcpServer } from "./mcpServer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// IMPORTANT: In stdio MCP transport, stdout is strictly reserved for JSON-RPC frames.
// Redirect console.log to stderr so any dependency logs never corrupt the protocol stream.
console.log = (...args) => {
  console.error(...args);
};

// Always load server/.env relative to this file so stdio works from any cwd
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const connectDatabase = async () => {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI is not defined in server/.env.");
  }

  mongoose.set("strictQuery", true);
  await mongoose.connect(mongoUri, { autoIndex: true });
  console.error("CodeCollab MCP (stdio): MongoDB connected.");
};

const main = async () => {
  await connectDatabase();

  const actor = await resolveActorUser();
  const mcpContext = {
    authMode: "stdio",
    user: actor || null,
    isAdmin: actor ? actor.role === "admin" : true,
  };

  const server = createCodeCollabMcpServer({
    io: null,
    serverStartedAt: new Date().toISOString(),
    mcpContext,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `CodeCollab MCP (stdio) ready as ${actor ? `${actor.username} (${actor.role})` : "system"}.`
  );

  const shutdown = async () => {
    await server.close().catch(() => {});
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};

main().catch((error) => {
  console.error("CodeCollab MCP (stdio) failed to start:", error.message || error);
  process.exit(1);
});

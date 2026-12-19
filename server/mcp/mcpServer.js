import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Broadcast } from "../models/Broadcast.js";
import { Room } from "../models/Room.js";
import { Team } from "../models/Team.js";
import { User } from "../models/User.js";
import { SUPPORTED_LANGUAGES, runCodeWithJudge0 } from "../services/codeExecution.js";
import {
  getActiveRoomsCount,
  getActiveUserCount,
  getActiveUsers,
} from "../services/realtimePresence.js";
import {
  createRoomId,
  defaultStarterCode,
  sanitizeChatMessage,
  sanitizeCode,
  sanitizeLanguage,
  sanitizeRoomId,
} from "../utils/sanitize.js";
import { resolveActorUser } from "./auth.js";
import { registerExtendedRoomTools } from "./tools/extendedRoomTools.js";
import { registerTeamAndAdminTools } from "./tools/teamAndAdminTools.js";
import { registerAssetAndGithubTools } from "./tools/assetAndGithubTools.js";
import { logMcpAction } from "./utils.js";

const toJsonContent = (data) => ({
  content: [
    {
      type: "text",
      text: JSON.stringify(data, null, 2),
    },
  ],
});

const toErrorResult = (message) => ({
  isError: true,
  content: [
    {
      type: "text",
      text: message,
    },
  ],
});

const generateUniqueRoomId = async () => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = createRoomId();
    const exists = await Room.exists({ roomId: candidate });
    if (!exists) {
      return candidate;
    }
  }
  throw new Error("Unable to generate a unique room ID right now.");
};

const formatRoomSummary = (room) => {
  const activeUsers = getActiveUsers(room.roomId);
  const code = typeof room.code === "string" ? room.code : defaultStarterCode;

  return {
    id: room._id?.toString?.() || "",
    roomId: room.roomId,
    createdBy: room.createdBy
      ? {
          id: room.createdBy._id?.toString?.() || "",
          username: room.createdBy.username || "",
          email: room.createdBy.email || "",
        }
      : null,
    collaboratorCount: Array.isArray(room.users) ? room.users.length : 0,
    activeOnlineCount: activeUsers.length,
    totalJoins: room.totalJoins || 0,
    historyCount: Array.isArray(room.history) ? room.history.length : 0,
    codePreview: code.slice(0, 300),
    updatedAt: room.updatedAt,
    createdAt: room.createdAt,
  };
};

const formatRoomDetail = (room) => {
  const activeUsers = getActiveUsers(room.roomId);

  return {
    id: room._id?.toString?.() || "",
    roomId: room.roomId,
    code: typeof room.code === "string" ? room.code : defaultStarterCode,
    createdBy: room.createdBy
      ? {
          id: room.createdBy._id?.toString?.() || "",
          username: room.createdBy.username || "",
          email: room.createdBy.email || "",
        }
      : null,
    members: Array.isArray(room.users)
      ? room.users.map((u) => ({
          id: u._id?.toString?.() || "",
          username: u.username || "",
          email: u.email || "",
        }))
      : [],
    activeOnlineUsers: activeUsers.map((u) => ({
      id: u.id,
      username: u.username,
    })),
    totalJoins: room.totalJoins || 0,
    historyCount: Array.isArray(room.history) ? room.history.length : 0,
    updatedAt: room.updatedAt,
    createdAt: room.createdAt,
  };
};

const canAccessRoom = (room, mcpContext) => {
  if (!mcpContext || mcpContext.isAdmin) {
    return true;
  }

  const userId = mcpContext.user?._id?.toString?.() || mcpContext.user?.id || "";
  if (!userId) {
    return false;
  }

  const creatorId =
    room.createdBy?._id?.toString?.() || room.createdBy?.toString?.() || "";
  if (creatorId === userId) {
    return true;
  }

  return Array.isArray(room.users) && room.users.some((u) => (u._id?.toString?.() || u.toString()) === userId);
};

const getEffectiveUser = async (mcpContext) => {
  if (mcpContext?.user) {
    return mcpContext.user;
  }
  return resolveActorUser();
};

const buildPlatformStats = async (serverStartedAt) => {
  const [totalUsers, totalRooms, totalTeams, totalBroadcasts] = await Promise.all([
    User.countDocuments(),
    Room.countDocuments(),
    Team.countDocuments(),
    Broadcast.countDocuments(),
  ]);

  return {
    totalUsers,
    totalRooms,
    totalTeams,
    totalBroadcasts,
    activeRoomsCount: getActiveRoomsCount(),
    activeOnlineUsersCount: getActiveUserCount(),
    serverStartedAt: serverStartedAt || null,
    serverUptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  };
};

/**
 * Factory creating a configured CodeCollab (CodeTMC) McpServer instance.
 */
export const createCodeCollabMcpServer = ({
  io = null,
  serverStartedAt = null,
  mcpContext = null,
} = {}) => {
  const server = new McpServer({
    name: "codecollab-mcp",
    version: "1.0.0",
  });

  // ---------------------------------------------------------------------------
  // RESOURCES
  // ---------------------------------------------------------------------------

  server.registerResource(
    "platform-stats",
    "codecollab://stats",
    {
      title: "CodeCollab Platform Stats",
      description: "Live counts of users, rooms, teams, broadcasts, and active presence.",
      mimeType: "application/json",
    },
    async (uri) => {
      const stats = await buildPlatformStats(serverStartedAt);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(stats, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "room-code",
    new ResourceTemplate("codecollab://rooms/{roomId}", {
      list: async () => {
        const filter =
          mcpContext && !mcpContext.isAdmin && mcpContext.user
            ? { $or: [{ createdBy: mcpContext.user._id }, { users: mcpContext.user._id }] }
            : {};

        const rooms = await Room.find(filter)
          .sort({ updatedAt: -1 })
          .limit(20)
          .select("roomId updatedAt")
          .lean();

        return {
          resources: rooms.map((room) => ({
            uri: `codecollab://rooms/${room.roomId}`,
            name: `Room ${room.roomId}`,
            description: `Collaborative code room ${room.roomId}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "CodeCollab Room Code",
      description: "Current code and metadata for a specific CodeCollab room.",
      mimeType: "application/json",
    },
    async (uri, { roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(String(rawRoomId || ""));
      if (!roomId) {
        throw new Error("Invalid room ID.");
      }

      const room = await Room.findOne({ roomId })
        .populate("users", "_id username email")
        .populate("createdBy", "_id username email")
        .lean();

      if (!room) {
        throw new Error(`Room ${roomId} not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        throw new Error(`Not authorized to access room ${roomId}.`);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(formatRoomDetail(room), null, 2),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // TOOLS: Platform Stats
  // ---------------------------------------------------------------------------

  server.registerTool(
    "get_platform_stats",
    {
      title: "Get Platform Stats",
      description:
        "Returns real-time statistics for CodeCollab (total users, rooms, teams, broadcasts, currently online users, and active rooms).",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const stats = await buildPlatformStats(serverStartedAt);
      return toJsonContent(stats);
    }
  );

  // ---------------------------------------------------------------------------
  // TOOLS: Rooms & Live Code Collaboration
  // ---------------------------------------------------------------------------

  server.registerTool(
    "list_rooms",
    {
      title: "List Rooms",
      description:
        "Lists recent collaborative rooms with metadata, collaborator counts, online user counts, and code previews.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Maximum rooms to return (default 15)."),
        search: z.string().max(64).optional().describe("Optional partial room ID filter."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit = 15, search }) => {
      const filter = {};

      if (mcpContext && !mcpContext.isAdmin && mcpContext.user) {
        filter.$or = [
          { createdBy: mcpContext.user._id },
          { users: mcpContext.user._id },
        ];
      }

      if (search && search.trim()) {
        const cleaned = search.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
        if (cleaned) {
          filter.roomId = { $regex: cleaned, $options: "i" };
        }
      }

      const rooms = await Room.find(filter)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .populate("users", "_id username email")
        .populate("createdBy", "_id username email")
        .lean();

      return toJsonContent({
        count: rooms.length,
        rooms: rooms.map(formatRoomSummary),
      });
    }
  );

  server.registerTool(
    "get_room",
    {
      title: "Get Room",
      description:
        "Fetches the full code, creator, members, currently active online users, and history count for a CodeCollab room.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID (4-24 letters, numbers, _ or -)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) {
        return toErrorResult("Invalid room ID. Use 4-24 letters, numbers, underscores, or hyphens.");
      }

      const room = await Room.findOne({ roomId })
        .populate("users", "_id username email")
        .populate("createdBy", "_id username email")
        .lean();

      if (!room) {
        return toErrorResult(`Room '${roomId}' not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`You are not authorized to view room '${roomId}'.`);
      }

      return toJsonContent(formatRoomDetail(room));
    }
  );

  server.registerTool(
    "create_room",
    {
      title: "Create Room",
      description: "Creates a new collaborative coding room with optional custom room ID and starter code.",
      inputSchema: {
        roomId: z
          .string()
          .min(4)
          .max(24)
          .optional()
          .describe("Optional custom room ID (4-24 alphanumeric, _ or -). Auto-generated if omitted."),
        code: z.string().max(200000).optional().describe("Optional initial code for the room editor."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, code }) => {
      const actor = await getEffectiveUser(mcpContext);
      if (!actor) {
        return toErrorResult(
          "No acting CodeCollab user found. Create an admin account or set MCP_ACTOR_EMAIL in server/.env."
        );
      }

      let roomId = "";
      if (rawRoomId && rawRoomId.trim()) {
        roomId = sanitizeRoomId(rawRoomId);
        if (!roomId) {
          return toErrorResult("Invalid custom room ID. Use 4-24 letters, numbers, _ or -.");
        }
        const exists = await Room.exists({ roomId });
        if (exists) {
          return toErrorResult(`Room ID '${roomId}' is already in use.`);
        }
      } else {
        roomId = await generateUniqueRoomId();
      }

      if (actor.role !== "admin") {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const currentDate = actor.roomsCreatedToday?.date
          ? new Date(actor.roomsCreatedToday.date)
          : null;
        if (currentDate) {
          currentDate.setHours(0, 0, 0, 0);
        }
        if (!currentDate || currentDate.getTime() !== today.getTime()) {
          actor.roomsCreatedToday = { date: today, count: 0 };
        }
        const limit = actor.roomLimit ?? 10;
        if ((actor.roomsCreatedToday?.count ?? 0) >= limit) {
          return toErrorResult(`Daily room creation limit (${limit}) reached for ${actor.username}.`);
        }
        actor.roomsCreatedToday.count = (actor.roomsCreatedToday?.count ?? 0) + 1;
        await actor.save();
      }

      const room = await Room.create({
        roomId,
        users: [actor._id],
        code: sanitizeCode(code) || defaultStarterCode,
        createdBy: actor._id,
      });

      await room.populate([
        { path: "users", select: "_id username email" },
        { path: "createdBy", select: "_id username email" },
      ]);

      return toJsonContent({
        message: `Room '${roomId}' created successfully.`,
        room: formatRoomDetail(room),
      });
    }
  );

  server.registerTool(
    "update_room_code",
    {
      title: "Update Room Code",
      description:
        "Replaces the code inside a room, saves it to MongoDB, and broadcasts the live update to connected collaborators via Socket.IO. Optionally records a revision snapshot.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        code: z.string().max(200000).describe("New code content to write into the room."),
        language: z
          .string()
          .optional()
          .describe("Programming language hint (e.g. javascript, python, typescript, cpp, java)."),
        saveHistory: z
          .boolean()
          .optional()
          .describe("If true, also appends a snapshot to room.history (keeps last 30)."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, code, language = "javascript", saveHistory = false }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) {
        return toErrorResult("Invalid room ID.");
      }

      const room = await Room.findOne({ roomId });
      if (!room) {
        return toErrorResult(`Room '${roomId}' not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`You are not authorized to update room '${roomId}'.`);
      }

      const cleanedCode = sanitizeCode(code);
      const cleanedLanguage = sanitizeLanguage(language) || "javascript";
      const actor = await getEffectiveUser(mcpContext);
      const updatedBy = actor ? `${actor.username} (via Gemini MCP)` : "Gemini MCP";

      const updateOps = { $set: { code: cleanedCode } };
      if (saveHistory) {
        updateOps.$push = {
          history: {
            $each: [
              {
                code: cleanedCode,
                language: cleanedLanguage,
                savedBy: updatedBy,
                timestamp: new Date(),
              },
            ],
            $slice: -30,
          },
        };
      }

      const updatedRoom = await Room.findOneAndUpdate({ roomId }, updateOps, { new: true });

      if (io) {
        io.to(roomId).emit("code-change", {
          code: cleanedCode,
          language: cleanedLanguage,
          updatedBy,
        });

        if (saveHistory) {
          io.to(roomId).emit("history-updated", {
            roomId,
            history: updatedRoom.history || [],
          });
        }
      }

      return toJsonContent({
        message: `Updated code in room '${roomId}'${io ? " and broadcast to live collaborators." : " (saved to database; start HTTP server for live Socket.IO sync)."}`,
        roomId,
        language: cleanedLanguage,
        broadcastedLive: Boolean(io),
        savedToHistory: Boolean(saveHistory),
        codeLength: cleanedCode.length,
        updatedBy,
      });
    }
  );

  server.registerTool(
    "get_room_history",
    {
      title: "Get Room History",
      description: "Returns saved code snapshots from a room's revision history (most recent last).",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) {
        return toErrorResult("Invalid room ID.");
      }

      const room = await Room.findOne({ roomId }).select("roomId createdBy users history").lean();
      if (!room) {
        return toErrorResult(`Room '${roomId}' not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`You are not authorized to view history for room '${roomId}'.`);
      }

      return toJsonContent({
        roomId,
        count: Array.isArray(room.history) ? room.history.length : 0,
        history: room.history || [],
      });
    }
  );

  server.registerTool(
    "save_room_snapshot",
    {
      title: "Save Room Snapshot",
      description:
        "Saves a snapshot of the room's current code (or provided code) into room.history (keeps last 30) and notifies connected users.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
        code: z.string().max(200000).optional().describe("Code to snapshot. Defaults to the room's current saved code."),
        language: z.string().optional().describe("Language label for the snapshot (default: javascript)."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, code, language = "javascript" }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) {
        return toErrorResult("Invalid room ID.");
      }

      const room = await Room.findOne({ roomId });
      if (!room) {
        return toErrorResult(`Room '${roomId}' not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`You are not authorized to save history for room '${roomId}'.`);
      }

      const actor = await getEffectiveUser(mcpContext);
      const snapshotCode = typeof code === "string" ? sanitizeCode(code) : room.code;
      const cleanedLanguage = sanitizeLanguage(language) || "javascript";

      const newEntry = {
        code: snapshotCode,
        language: cleanedLanguage,
        savedBy: actor ? `${actor.username} (via Gemini MCP)` : "Gemini MCP",
        timestamp: new Date(),
      };

      const updatedRoom = await Room.findOneAndUpdate(
        { roomId },
        {
          $push: {
            history: {
              $each: [newEntry],
              $slice: -30,
            },
          },
        },
        { new: true }
      );

      if (io) {
        io.to(roomId).emit("history-updated", {
          roomId,
          history: updatedRoom.history || [],
        });
      }

      return toJsonContent({
        message: `Snapshot saved for room '${roomId}'.`,
        historyCount: updatedRoom.history.length,
        entry: newEntry,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // TOOLS: Code Execution (Judge0)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "execute_code",
    {
      title: "Execute Code",
      description: `Runs source code using CodeCollab's Judge0 execution engine. Supported languages: ${SUPPORTED_LANGUAGES.join(", ")}.`,
      inputSchema: {
        code: z.string().min(1).max(100000).describe("Source code to compile and execute."),
        language: z
          .enum(["javascript", "typescript", "python", "java", "cpp", "c++", "c"])
          .describe("Programming language."),
        stdin: z.string().max(10000).optional().describe("Optional standard input passed to the program."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ code, language, stdin = "" }) => {
      try {
        const result = await runCodeWithJudge0({ code, language, stdin });
        if (!result.ok) {
          return toErrorResult(result.message);
        }
        return toJsonContent({
          language,
          result: result.data,
        });
      } catch (error) {
        return toErrorResult(`Code execution failed: ${error.message}`);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // TOOLS: Messaging & Broadcasts
  // ---------------------------------------------------------------------------

  server.registerTool(
    "send_room_message",
    {
      title: "Send Room Chat Message",
      description:
        "Sends a live chat message to everyone currently connected to a CodeCollab room over Socket.IO.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        message: z.string().min(1).max(400).describe("Message text to send (max 400 characters)."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, message }) => {
      if (!io) {
        return toErrorResult(
          "Live Socket.IO server is unavailable in stdio mode. Connect over HTTP (/mcp) to send real-time room messages."
        );
      }

      const roomId = sanitizeRoomId(rawRoomId);
      const cleanMessage = sanitizeChatMessage(message);
      if (!roomId || !cleanMessage) {
        return toErrorResult("A valid roomId and message are required.");
      }

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) {
        return toErrorResult(`Room '${roomId}' not found.`);
      }

      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`You are not authorized to message room '${roomId}'.`);
      }

      const actor = await getEffectiveUser(mcpContext);
      const username = actor ? `${actor.username} (Gemini)` : "Gemini MCP";
      const payload = {
        id: `mcp-${Date.now()}`,
        user: actor
          ? {
              id: actor._id.toString(),
              username,
              email: actor.email,
              role: actor.role,
            }
          : { id: "mcp", username, role: "assistant" },
        username,
        message: cleanMessage,
        isVoiceNote: false,
        audioUrl: null,
        duration: 0,
        sentAt: new Date().toISOString(),
      };

      io.to(roomId).emit("chat-message", payload);

      return toJsonContent({
        message: `Chat message delivered to room '${roomId}'.`,
        payload,
      });
    }
  );

  server.registerTool(
    "send_broadcast",
    {
      title: "Send Broadcast Announcement",
      description:
        "Persists an announcement in MongoDB and broadcasts it in real time via Socket.IO (to a room or globally for admins).",
      inputSchema: {
        message: z.string().min(1).max(400).describe("Announcement body text."),
        title: z.string().max(100).optional().describe("Optional announcement title."),
        priority: z.enum(["info", "warning", "urgent"]).optional().describe("Alert priority (default: info)."),
        targetType: z.enum(["global", "room"]).optional().describe("Target scope: 'global' or 'room'."),
        roomId: z.string().min(4).max(24).optional().describe("Required when targetType is 'room'."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ message, title, priority = "info", targetType = "room", roomId: rawRoomId }) => {
      const actor = await getEffectiveUser(mcpContext);
      if (!actor) {
        return toErrorResult("No acting CodeCollab user found for creating broadcasts.");
      }

      const isAdmin = actor.role === "admin" || mcpContext?.isAdmin;
      const cleanMessage = message.trim();
      if (!cleanMessage) {
        return toErrorResult("Broadcast message cannot be empty.");
      }

      if (targetType === "global" && !isAdmin) {
        return toErrorResult("Only administrators can send global broadcasts.");
      }

      let roomId = null;
      if (targetType === "room") {
        roomId = sanitizeRoomId(rawRoomId || "");
        if (!roomId) {
          return toErrorResult("A valid roomId is required for room broadcasts.");
        }
        const room = await Room.findOne({ roomId }).select("roomId createdBy").lean();
        if (!room) {
          return toErrorResult(`Room '${roomId}' not found.`);
        }
        if (!isAdmin && room.createdBy?.toString() !== actor._id.toString()) {
          return toErrorResult("Only the room's team leader or an admin can send room broadcasts.");
        }
      }

      const senderRole = isAdmin ? "admin" : "team_lead";
      const broadcast = await Broadcast.create({
        sender: actor._id,
        senderName: actor.username,
        role: senderRole,
        targetType,
        roomId,
        title: title?.trim() || (senderRole === "admin" ? "Admin Alert" : "Team Lead Announcement"),
        message: cleanMessage,
        priority,
      });

      if (io) {
        if (targetType === "global") {
          io.emit("broadcast-received", broadcast);
        } else if (roomId) {
          io.to(roomId).emit("broadcast-received", broadcast);
        }
      }

      return toJsonContent({
        message: `Broadcast saved${io ? " and emitted live" : " (start HTTP server for live delivery)"}.`,
        broadcast,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // TOOLS: Teams
  // ---------------------------------------------------------------------------

  server.registerTool(
    "list_teams",
    {
      title: "List Teams",
      description: "Lists collaboration teams with their owners and members.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const filter =
        mcpContext && !mcpContext.isAdmin && mcpContext.user
          ? { $or: [{ owner: mcpContext.user._id }, { members: mcpContext.user._id }] }
          : {};

      const teams = await Team.find(filter)
        .populate("owner", "username email")
        .populate("members", "username email")
        .sort({ createdAt: -1 })
        .lean();

      return toJsonContent({
        count: teams.length,
        teams,
      });
    }
  );

  server.registerTool(
    "create_team",
    {
      title: "Create Team",
      description: "Creates a new collaboration team owned by the authenticated user.",
      inputSchema: {
        name: z.string().min(1).max(64).describe("Name of the new team."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ name }) => {
      const actor = await getEffectiveUser(mcpContext);
      if (!actor) {
        return toErrorResult("No acting CodeCollab user found for creating a team.");
      }

      const team = await Team.create({
        name: name.trim(),
        owner: actor._id,
        members: [actor._id],
      });

      await logMcpAction({
        mcpContext,
        toolName: "create_team",
        summary: `Created team '${team.name}'`,
      });

      return toJsonContent({
        message: `Team '${team.name}' created successfully.`,
        team,
      });
    }
  );

  // Register extended MCP tool suites (rooms, testing, ATP streaming, teams/invites, admin analytics, assets, GitHub)
  registerExtendedRoomTools(server, { io, mcpContext });
  registerTeamAndAdminTools(server, { mcpContext });
  registerAssetAndGithubTools(server, { io, mcpContext });

  // ---------------------------------------------------------------------------
  // PROMPTS
  // ---------------------------------------------------------------------------

  server.registerPrompt(
    "review_room_code",
    {
      title: "Review Room Code",
      description: "Loads the code from a CodeCollab room and prepares a thorough code review prompt for Gemini.",
      argsSchema: {
        roomId: z.string().describe("Room ID to review."),
        focus: z.string().optional().describe("Optional focus area (e.g. security, performance, readability)."),
      },
    },
    async ({ roomId: rawRoomId, focus }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      const room = roomId ? await Room.findOne({ roomId }).lean() : null;

      if (!room) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Room '${rawRoomId}' was not found in CodeCollab. Please verify the room ID using list_rooms.`,
              },
            },
          ],
        };
      }

      if (!canAccessRoom(room, mcpContext)) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Not authorized to access room '${roomId}'.`,
              },
            },
          ],
        };
      }

      const focusText = focus ? `Focus especially on: ${focus}.` : "Cover bugs, edge cases, performance, security, and readability.";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Review the following code from CodeCollab room ${roomId}. ${focusText}\n\nProvide concrete suggestions and, if helpful, offer to apply fixes using update_room_code.\n\n\`\`\`\n${room.code || ""}\n\`\`\``,
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "explain_room_code",
    {
      title: "Explain Room Code",
      description: "Loads the code from a CodeCollab room and prepares a clear explanation prompt for Gemini.",
      argsSchema: {
        roomId: z.string().describe("Room ID whose code should be explained."),
      },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      const room = roomId ? await Room.findOne({ roomId }).lean() : null;

      if (!room) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Room '${rawRoomId}' was not found in CodeCollab. Please verify the room ID using list_rooms.`,
              },
            },
          ],
        };
      }

      if (!canAccessRoom(room, mcpContext)) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Not authorized to access room '${roomId}'.`,
              },
            },
          ],
        };
      }

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Explain step by step how the following code from CodeCollab room ${roomId} works, including inputs, outputs, key logic, and any potential pitfalls:\n\n\`\`\`\n${room.code || ""}\n\`\`\``,
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "debug_room_code",
    {
      title: "Debug Room Code",
      description: "Loads the code from a CodeCollab room plus an optional error log for structured debugging.",
      argsSchema: {
        roomId: z.string().describe("Room ID to debug."),
        errorLog: z.string().optional().describe("Optional error output or symptom description."),
      },
    },
    async ({ roomId: rawRoomId, errorLog }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      const room = roomId ? await Room.findOne({ roomId }).lean() : null;

      if (!room) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Room '${rawRoomId}' was not found in CodeCollab.`,
              },
            },
          ],
        };
      }

      if (!canAccessRoom(room, mcpContext)) {
        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: `Not authorized to access room '${roomId}'.` },
            },
          ],
        };
      }

      const errorSection = errorLog
        ? `\n\nError / symptom reported:\n\`\`\`\n${errorLog}\n\`\`\``
        : "";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Debug the code from CodeCollab room ${roomId} (history snapshots: ${(room.history || []).length}).${errorSection}\n\nCode:\n\`\`\`\n${room.code || ""}\n\`\`\`\n\nIdentify the root cause, verify fixes with run_room_code/execute_code if helpful, and offer to save the fixed code via update_room_code.`,
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "optimize_room_code",
    {
      title: "Optimize Room Code",
      description: "Loads the code from a CodeCollab room and prepares a performance/refactoring prompt.",
      argsSchema: {
        roomId: z.string().describe("Room ID to optimize."),
        goal: z.string().optional().describe("Optional target (e.g. time complexity, memory, readability)."),
      },
    },
    async ({ roomId: rawRoomId, goal }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      const room = roomId ? await Room.findOne({ roomId }).lean() : null;

      if (!room) {
        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: `Room '${rawRoomId}' was not found in CodeCollab.` },
            },
          ],
        };
      }

      if (!canAccessRoom(room, mcpContext)) {
        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: `Not authorized to access room '${roomId}'.` },
            },
          ],
        };
      }

      const goalText = goal ? `Target goal: ${goal}.` : "Focus on time/space complexity, clarity, and maintainability.";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Refactor and optimize the following code from CodeCollab room ${roomId}. ${goalText}\n\n\`\`\`\n${room.code || ""}\n\`\`\`\n\nShow what improved and offer to push the optimized version back using update_room_code (or stream_room_code) with saveHistory: true.`,
            },
          },
        ],
      };
    }
  );

  return server;
};

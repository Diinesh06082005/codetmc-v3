import { z } from "zod";
import { Room } from "../../models/Room.js";
import { runCodeWithJudge0 } from "../../services/codeExecution.js";
import { getActiveUsers } from "../../services/realtimePresence.js";
import {
  sanitizeCode,
  sanitizeLanguage,
  sanitizeRoomId,
} from "../../utils/sanitize.js";
import {
  canAccessRoom,
  computeUnifiedDiff,
  escapeRegex,
  getEffectiveUser,
  isAdminContext,
  logMcpAction,
  toErrorResult,
  toJsonContent,
} from "../utils.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const registerExtendedRoomTools = (server, { io, mcpContext }) => {
  server.registerTool(
    "delete_room",
    {
      title: "Delete / Terminate Room",
      description:
        "Deletes a collaborative room from MongoDB and disconnects active collaborators over Socket.IO. Allowed for admins or the room creator.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID to terminate and delete."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const actor = await getEffectiveUser(mcpContext);
      const room = await Room.findOne({ roomId });
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);

      const isOwner =
        actor && room.createdBy?.toString() === actor._id.toString();
      if (!isAdminContext(actor, mcpContext) && !isOwner) {
        return toErrorResult("Only an administrator or the room creator can delete this room.");
      }

      if (io) {
        io.to(roomId).emit("room-terminated", {
          message: "This room has been terminated via CodeCollab MCP.",
        });
        io.in(roomId).socketsLeave(roomId);
      }

      await Room.deleteOne({ _id: room._id });
      await logMcpAction({
        mcpContext,
        toolName: "delete_room",
        roomId,
        summary: `Deleted room ${roomId}`,
      });

      return toJsonContent({
        message: `Room '${roomId}' terminated and deleted successfully.`,
        roomId,
      });
    }
  );

  server.registerTool(
    "get_room_users",
    {
      title: "Get Active Room Users",
      description:
        "Returns the list of users currently online in a room via Socket.IO alongside its saved members.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId })
        .populate("users", "_id username email")
        .lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to view users for room '${roomId}'.`);
      }

      const activeOnlineUsers = getActiveUsers(roomId).map((u) => ({
        id: u.id,
        username: u.username,
        mediaState: u.mediaState || null,
      }));

      return toJsonContent({
        roomId,
        activeOnlineCount: activeOnlineUsers.length,
        activeOnlineUsers,
        totalMembers: Array.isArray(room.users) ? room.users.length : 0,
        members: (room.users || []).map((u) => ({
          id: u._id?.toString?.() || "",
          username: u.username || "",
          email: u.email || "",
        })),
      });
    }
  );

  server.registerTool(
    "ping_user",
    {
      title: "Ping User in Room",
      description:
        "Sends a live alert notification (`user-pinged`) to a user or everyone inside a CodeCollab room via Socket.IO.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        targetUsername: z.string().max(40).optional().describe("Username to ping (omit to ping everyone in room)."),
        targetUserId: z.string().max(40).optional().describe("Optional user ID to ping (or 'all')."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, targetUsername, targetUserId }) => {
      if (!io) {
        return toErrorResult(
          "Live Socket.IO server is unavailable in stdio mode. Use the HTTP /mcp endpoint to ping users."
        );
      }

      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to ping users in room '${roomId}'.`);
      }

      const actor = await getEffectiveUser(mcpContext);
      const fromName = actor?.username || "Gemini MCP";
      const target = targetUsername ? `@${targetUsername}` : "everyone";

      io.to(roomId).emit("user-pinged", {
        fromUser: actor
          ? { id: actor._id.toString(), username: fromName }
          : { id: "mcp", username: fromName },
        targetUserId: targetUserId || "all",
        targetUsername: targetUsername || "all",
        roomId,
        message: `🚨 Alert from @${fromName} (via Gemini): ${target}, you are requested in room #${roomId}!`,
      });

      await logMcpAction({
        mcpContext,
        toolName: "ping_user",
        roomId,
        summary: `Pinged ${target} in room ${roomId}`,
      });

      return toJsonContent({
        message: `Ping alert sent to ${target} in room '${roomId}'.`,
        roomId,
      });
    }
  );

  server.registerTool(
    "diff_room_history",
    {
      title: "Diff Room History Snapshots",
      description:
        "Computes a unified line-by-line diff between two saved snapshots in room.history (or between a snapshot and the room's current code).",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
        fromIndex: z.number().int().min(0).describe("Starting snapshot index (0-based from get_room_history)."),
        toIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Target snapshot index. Omit to diff against the room's current saved code."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ roomId: rawRoomId, fromIndex, toIndex }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId }).select("roomId code createdBy users history").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to view history for room '${roomId}'.`);
      }

      const history = room.history || [];
      if (fromIndex >= history.length) {
        return toErrorResult(`fromIndex ${fromIndex} out of range (history has ${history.length} snapshots).`);
      }

      const fromSnap = history[fromIndex];
      let toCode = room.code || "";
      let toLabel = "current";

      if (toIndex !== undefined) {
        if (toIndex >= history.length) {
          return toErrorResult(`toIndex ${toIndex} out of range (history has ${history.length} snapshots).`);
        }
        toCode = history[toIndex].code || "";
        toLabel = `snapshot#${toIndex} (${history[toIndex].savedBy})`;
      }

      const result = computeUnifiedDiff(
        fromSnap.code || "",
        toCode,
        `snapshot#${fromIndex} (${fromSnap.savedBy})`,
        toLabel
      );

      return toJsonContent({
        roomId,
        ...result,
      });
    }
  );

  server.registerTool(
    "restore_room_snapshot",
    {
      title: "Restore Room Snapshot",
      description:
        "Restores a room's code to a specific snapshot index from room.history and broadcasts the restored code live via Socket.IO.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
        index: z.number().int().min(0).describe("Snapshot index to restore (0-based from get_room_history)."),
        saveBackup: z.boolean().optional().describe("If true, pushes a backup snapshot of the previous code before restoring."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, index, saveBackup = true }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId });
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to restore room '${roomId}'.`);
      }

      const history = room.history || [];
      if (index >= history.length) {
        return toErrorResult(`Snapshot index ${index} out of range (history has ${history.length} snapshots).`);
      }

      const snapshot = history[index];
      const actor = await getEffectiveUser(mcpContext);
      const actorName = actor ? `${actor.username} (via Gemini MCP)` : "Gemini MCP";

      const updateOps = { $set: { code: snapshot.code } };
      if (saveBackup) {
        updateOps.$push = {
          history: {
            $each: [
              {
                code: room.code || "",
                language: snapshot.language || "javascript",
                savedBy: `Backup before restore by ${actorName}`,
                timestamp: new Date(),
              },
            ],
            $slice: -30,
          },
        };
      }

      const updated = await Room.findOneAndUpdate({ roomId }, updateOps, { new: true });

      if (io) {
        io.to(roomId).emit("code-change", {
          code: snapshot.code,
          language: snapshot.language || "javascript",
          updatedBy: actorName,
        });
        if (saveBackup) {
          io.to(roomId).emit("history-updated", {
            roomId,
            history: updated.history || [],
          });
        }
      }

      await logMcpAction({
        mcpContext,
        toolName: "restore_room_snapshot",
        roomId,
        summary: `Restored snapshot #${index} (${snapshot.savedBy})`,
      });

      return toJsonContent({
        message: `Restored room '${roomId}' to snapshot #${index}.`,
        roomId,
        restoredFrom: {
          index,
          language: snapshot.language,
          savedBy: snapshot.savedBy,
          timestamp: snapshot.timestamp,
        },
        broadcastedLive: Boolean(io),
      });
    }
  );

  server.registerTool(
    "search_rooms_by_code",
    {
      title: "Search Rooms by Code",
      description:
        "Searches accessible CodeCollab rooms for a function name, keyword, or snippet inside their code.",
      inputSchema: {
        query: z.string().min(1).max(120).describe("Text or keyword to search for inside room code."),
        limit: z.number().int().min(1).max(30).optional().describe("Maximum matching rooms to return (default 10)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit = 10 }) => {
      const safePattern = escapeRegex(query.trim());
      if (!safePattern) return toErrorResult("Search query cannot be empty.");

      const filter = { code: { $regex: safePattern, $options: "i" } };
      if (mcpContext && !mcpContext.isAdmin && mcpContext.user) {
        filter.$or = [
          { createdBy: mcpContext.user._id },
          { users: mcpContext.user._id },
        ];
      }

      const rooms = await Room.find(filter)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .select("roomId code updatedAt createdBy")
        .populate("createdBy", "username email")
        .lean();

      const lowerQuery = query.trim().toLowerCase();
      const matches = rooms.map((room) => {
        const lines = String(room.code || "").split("\n");
        const matchedLines = [];
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(lowerQuery) && matchedLines.length < 5) {
            matchedLines.push({ lineNumber: idx + 1, text: line.trim().slice(0, 140) });
          }
        });
        return {
          roomId: room.roomId,
          createdBy: room.createdBy?.username || "",
          updatedAt: room.updatedAt,
          matchCount: matchedLines.length,
          matches: matchedLines,
        };
      });

      return toJsonContent({ query, count: matches.length, rooms: matches });
    }
  );

  server.registerTool(
    "run_room_code",
    {
      title: "Run Room Code",
      description:
        "Loads the current code from a CodeCollab room and executes it directly via Judge0 in a single step.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID whose code should be executed."),
        language: z
          .enum(["javascript", "typescript", "python", "java", "cpp", "c++", "c"])
          .describe("Programming language to execute the room's code as."),
        stdin: z.string().max(10000).optional().describe("Optional standard input."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, language, stdin = "" }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId }).select("roomId code createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to run code in room '${roomId}'.`);
      }

      if (!room.code || !room.code.trim()) {
        return toErrorResult(`Room '${roomId}' has empty code.`);
      }

      try {
        const result = await runCodeWithJudge0({
          code: room.code,
          language,
          stdin,
        });
        if (!result.ok) return toErrorResult(result.message);

        await logMcpAction({
          mcpContext,
          toolName: "run_room_code",
          roomId,
          summary: `Executed room ${roomId} as ${language}`,
        });

        return toJsonContent({ roomId, language, result: result.data });
      } catch (error) {
        return toErrorResult(`Execution failed: ${error.message}`);
      }
    }
  );

  server.registerTool(
    "run_and_save_tests",
    {
      title: "Run Test Cases",
      description:
        "Executes provided code (or a room's saved code) against up to 10 stdin/expectedOutput test cases via Judge0 and returns a pass/fail summary.",
      inputSchema: {
        roomId: z.string().min(4).max(24).optional().describe("Room ID (used to fetch code if `code` is omitted, and for logging)."),
        code: z.string().max(100000).optional().describe("Source code to test (defaults to the room's code)."),
        language: z.enum(["javascript", "typescript", "python", "java", "cpp", "c++", "c"]),
        testCases: z
          .array(
            z.object({
              name: z.string().max(80).optional(),
              stdin: z.string().max(5000).optional(),
              expectedOutput: z.string().max(5000),
            })
          )
          .min(1)
          .max(10)
          .describe("Up to 10 test cases."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, code: providedCode, language, testCases }) => {
      let sourceCode = providedCode || "";
      let roomId = null;

      if (rawRoomId) {
        roomId = sanitizeRoomId(rawRoomId);
        if (!roomId) return toErrorResult("Invalid room ID.");
        const room = await Room.findOne({ roomId }).select("roomId code createdBy users").lean();
        if (!room) return toErrorResult(`Room '${roomId}' not found.`);
        if (!canAccessRoom(room, mcpContext)) {
          return toErrorResult(`Not authorized to access room '${roomId}'.`);
        }
        if (!sourceCode) sourceCode = room.code || "";
      }

      if (!sourceCode.trim()) {
        return toErrorResult("Provide `code` or a valid `roomId` with non-empty code.");
      }

      const results = [];
      let passedCount = 0;

      for (let i = 0; i < testCases.length; i += 1) {
        const tc = testCases[i];
        try {
          const exec = await runCodeWithJudge0({
            code: sourceCode,
            language,
            stdin: tc.stdin || "",
          });

          if (!exec.ok) {
            results.push({
              index: i,
              name: tc.name || `Test #${i + 1}`,
              passed: false,
              error: exec.message,
            });
            continue;
          }

          const actual = String(exec.data?.run?.stdout ?? exec.data?.run?.output ?? "").trim();
          const expected = String(tc.expectedOutput || "").trim();
          const passed = exec.data?.run?.code === 0 && actual === expected;
          if (passed) passedCount += 1;

          results.push({
            index: i,
            name: tc.name || `Test #${i + 1}`,
            passed,
            expected,
            actual,
            exitCode: exec.data?.run?.code,
            status: exec.data?.run?.status || (exec.data?.compile ? "Compilation Error" : ""),
          });
        } catch (err) {
          results.push({
            index: i,
            name: tc.name || `Test #${i + 1}`,
            passed: false,
            error: err.message,
          });
        }
      }

      await logMcpAction({
        mcpContext,
        toolName: "run_and_save_tests",
        roomId,
        summary: `Ran ${testCases.length} tests (${passedCount} passed) in ${language}`,
      });

      return toJsonContent({
        roomId,
        language,
        total: testCases.length,
        passed: passedCount,
        failed: testCases.length - passedCount,
        results,
      });
    }
  );

  server.registerTool(
    "stream_room_code",
    {
      title: "Stream Room Code (ATP)",
      description:
        "Streams code gradually into a room over Socket.IO (ATP-style live typing effect) and persists the final code to MongoDB.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        code: z.string().min(1).max(100000).describe("Code to stream into the room."),
        language: z.string().optional().describe("Language hint (default: javascript)."),
        chunkSize: z.number().int().min(1).max(500).optional().describe("Characters per streamed update (default: 15)."),
        delayMs: z.number().int().min(50).max(1000).optional().describe("Delay between emitted chunks in ms (default: 150)."),
        saveHistory: z.boolean().optional().describe("If true, appends the completed code as a snapshot in room.history."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({
      roomId: rawRoomId,
      code,
      language = "javascript",
      chunkSize = 15,
      delayMs = 150,
      saveHistory = false,
    }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId });
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to update room '${roomId}'.`);
      }

      const cleanedCode = sanitizeCode(code);
      const cleanedLanguage = sanitizeLanguage(language) || "javascript";
      const actor = await getEffectiveUser(mcpContext);
      const updatedBy = actor ? `${actor.username} (ATP via Gemini)` : "Gemini ATP";

      // Cap total stream duration so HTTP MCP requests never time out (~12s max)
      const effectiveChunkSize = Math.max(chunkSize, Math.ceil(cleanedCode.length / 60));
      let chunksSent = 0;

      if (io) {
        for (let offset = effectiveChunkSize; offset < cleanedCode.length; offset += effectiveChunkSize) {
          io.to(roomId).emit("code-change", {
            code: cleanedCode.slice(0, offset),
            language: cleanedLanguage,
            updatedBy,
          });
          chunksSent += 1;
          await sleep(delayMs);
        }
      }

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
        chunksSent += 1;

        if (saveHistory) {
          io.to(roomId).emit("history-updated", {
            roomId,
            history: updatedRoom.history || [],
          });
        }
      }

      await logMcpAction({
        mcpContext,
        toolName: "stream_room_code",
        roomId,
        summary: `Streamed ${cleanedCode.length} chars in ${chunksSent} chunks (${cleanedLanguage})`,
      });

      return toJsonContent({
        message: `Streamed code into room '${roomId}'${io ? " via Socket.IO ATP." : " (saved to DB; HTTP server required for live streaming)."}`,
        roomId,
        language: cleanedLanguage,
        totalChars: cleanedCode.length,
        effectiveChunkSize,
        chunksSent,
        savedToHistory: Boolean(saveHistory),
      });
    }
  );
};

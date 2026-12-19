import mongoose from "mongoose";
import { z } from "zod";
import { McpAuditLog } from "../../models/McpAuditLog.js";
import { Room } from "../../models/Room.js";
import { Session } from "../../models/Session.js";
import { Team } from "../../models/Team.js";
import { TeamInvitation } from "../../models/TeamInvitation.js";
import { User } from "../../models/User.js";
import {
  getActiveSessionsCountForUser,
  getActiveUserCount,
  isUserOnline,
} from "../../services/realtimePresence.js";
import {
  getEffectiveUser,
  isAdminContext,
  logMcpAction,
  toErrorResult,
  toJsonContent,
} from "../utils.js";

export const registerTeamAndAdminTools = (server, { mcpContext }) => {
  // ---------------------------------------------------------------------------
  // Team & Invitation Management
  // ---------------------------------------------------------------------------

  server.registerTool(
    "get_team_details",
    {
      title: "Get Team Details",
      description: "Returns owner, members, and metadata for a specific team you belong to (or any team for admins).",
      inputSchema: {
        teamId: z.string().min(12).max(40).describe("MongoDB Team ID."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ teamId }) => {
      if (!mongoose.Types.ObjectId.isValid(teamId)) {
        return toErrorResult("Invalid team ID.");
      }

      const team = await Team.findById(teamId)
        .populate("owner", "username email")
        .populate("members", "username email")
        .lean();

      if (!team) return toErrorResult("Team not found.");

      const actor = await getEffectiveUser(mcpContext);
      const userId = actor?._id?.toString() || "";
      const ownerId = team.owner?._id?.toString() || team.owner?.toString() || "";
      const isMember = (team.members || []).some(
        (m) => (m?._id?.toString() || m?.toString()) === userId
      );

      if (!isAdminContext(actor, mcpContext) && !isMember && ownerId !== userId) {
        return toErrorResult("You are not authorized to view this team.");
      }

      return toJsonContent({ team });
    }
  );

  server.registerTool(
    "invite_to_team",
    {
      title: "Invite User to Team",
      description: "Sends a team invitation to a CodeCollab user by email, username, or user ID.",
      inputSchema: {
        teamId: z.string().min(12).max(40).describe("Target Team ID."),
        invitee: z.string().min(1).max(120).describe("Receiver's email, username, or user ID."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ teamId, invitee }) => {
      if (!mongoose.Types.ObjectId.isValid(teamId)) {
        return toErrorResult("Invalid team ID.");
      }

      const actor = await getEffectiveUser(mcpContext);
      if (!actor) return toErrorResult("No acting CodeCollab user found.");

      const team = await Team.findById(teamId);
      if (!team) return toErrorResult("Team not found.");

      const currentUserId = actor._id.toString();
      const isMember = team.members.some((m) => m.toString() === currentUserId);
      if (!isAdminContext(actor, mcpContext) && team.owner.toString() !== currentUserId && !isMember) {
        return toErrorResult("Only team members can invite others.");
      }

      const queryValue = invitee.trim();
      const receiver = mongoose.Types.ObjectId.isValid(queryValue)
        ? await User.findById(queryValue)
        : await User.findOne({
            $or: [{ email: queryValue.toLowerCase() }, { username: queryValue }],
          });

      if (!receiver) return toErrorResult(`User '${queryValue}' not found.`);
      if (receiver._id.toString() === currentUserId) {
        return toErrorResult("You cannot invite yourself.");
      }
      if (team.members.some((m) => m.toString() === receiver._id.toString())) {
        return toErrorResult(`${receiver.username} is already a member of this team.`);
      }

      const existing = await TeamInvitation.findOne({
        teamId,
        receiverId: receiver._id,
        status: "pending",
      });
      if (existing) {
        return toErrorResult(`An invitation is already pending for ${receiver.username}.`);
      }

      const invitation = await TeamInvitation.create({
        teamId,
        senderId: actor._id,
        receiverId: receiver._id,
      });

      await logMcpAction({
        mcpContext,
        toolName: "invite_to_team",
        summary: `Invited ${receiver.username} to team ${team.name}`,
      });

      return toJsonContent({
        message: `Invitation sent to @${receiver.username} for team '${team.name}'.`,
        invitation,
      });
    }
  );

  server.registerTool(
    "list_invitations",
    {
      title: "List Team Invitations",
      description: "Lists pending team invitations for the authenticated user.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const actor = await getEffectiveUser(mcpContext);
      if (!actor) return toErrorResult("No acting CodeCollab user found.");

      const invitations = await TeamInvitation.find({
        receiverId: actor._id,
        status: "pending",
      })
        .populate("teamId", "name")
        .populate("senderId", "username email")
        .sort({ createdAt: -1 })
        .lean();

      return toJsonContent({
        count: invitations.length,
        invitations,
      });
    }
  );

  server.registerTool(
    "respond_to_invitation",
    {
      title: "Respond to Team Invitation",
      description: "Accepts or rejects a pending team invitation for the authenticated user.",
      inputSchema: {
        invitationId: z.string().min(12).max(40).describe("Pending TeamInvitation ID."),
        action: z.enum(["accept", "reject"]).describe("Whether to accept or reject the invite."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ invitationId, action }) => {
      if (!mongoose.Types.ObjectId.isValid(invitationId)) {
        return toErrorResult("Invalid invitation ID.");
      }

      const actor = await getEffectiveUser(mcpContext);
      if (!actor) return toErrorResult("No acting CodeCollab user found.");

      const invitation = await TeamInvitation.findById(invitationId);
      if (!invitation || invitation.status !== "pending") {
        return toErrorResult("Pending invitation not found.");
      }

      if (invitation.receiverId.toString() !== actor._id.toString()) {
        return toErrorResult("You are not authorized to respond to this invitation.");
      }

      invitation.status = action === "accept" ? "accepted" : "rejected";
      await invitation.save();

      if (action === "accept") {
        await Team.findByIdAndUpdate(invitation.teamId, {
          $addToSet: { members: actor._id },
        });
      }

      await logMcpAction({
        mcpContext,
        toolName: "respond_to_invitation",
        summary: `${action}ed invitation ${invitationId}`,
      });

      return toJsonContent({
        message: `Invitation ${action}ed successfully.`,
        invitationId,
        status: invitation.status,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // Admin Analytics & Management (Admin-only)
  // ---------------------------------------------------------------------------

  const requireAdminActor = async () => {
    const actor = await getEffectiveUser(mcpContext);
    if (!isAdminContext(actor, mcpContext)) {
      return { ok: false, error: toErrorResult("Admin access is required for this tool.") };
    }
    return { ok: true, actor };
  };

  server.registerTool(
    "get_admin_analytics",
    {
      title: "Get Admin Analytics (Admin Only)",
      description: "Returns 30-day daily active users, daily sessions, daily room joins, and average session duration.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const [
        totalUsers,
        totalRooms,
        totalSessionsCount,
        sessions,
        dailyActiveUsers,
        dailySessions,
        dailyRoomJoins,
      ] = await Promise.all([
        User.countDocuments(),
        Room.countDocuments(),
        Session.countDocuments(),
        Session.find().select("duration").lean(),
        Session.aggregate([
          { $match: { joinTime: { $gte: thirtyDaysAgo } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$joinTime" } },
              uniqueUsers: { $addToSet: "$userId" },
            },
          },
          { $project: { date: "$_id", count: { $size: "$uniqueUsers" }, _id: 0 } },
          { $sort: { date: 1 } },
        ]),
        Session.aggregate([
          { $match: { joinTime: { $gte: thirtyDaysAgo } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$joinTime" } },
              count: { $sum: 1 },
            },
          },
          { $project: { date: "$_id", count: 1, _id: 0 } },
          { $sort: { date: 1 } },
        ]),
        Room.aggregate([
          { $match: { createdAt: { $gte: thirtyDaysAgo } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
              count: { $sum: "$totalJoins" },
            },
          },
          { $project: { date: "$_id", count: 1, _id: 0 } },
          { $sort: { date: 1 } },
        ]),
      ]);

      const totalDuration = sessions.reduce((acc, s) => acc + (s.duration || 0), 0);
      const avgSessionDurationMs = totalSessionsCount > 0 ? Math.round(totalDuration / totalSessionsCount) : 0;

      return toJsonContent({
        totalUsers,
        activeUsers: getActiveUserCount(),
        totalRooms,
        totalSessions: totalSessionsCount,
        avgSessionDurationMs,
        dailyActiveUsers,
        dailySessions,
        dailyRoomJoins,
      });
    }
  );

  server.registerTool(
    "list_users",
    {
      title: "List Users (Admin Only)",
      description: "Lists CodeCollab users with roles, online status, room quotas, and session stats.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max users to return (default 30)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit = 30 }) => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      const users = await User.find()
        .sort({ createdAt: -1 })
        .limit(limit)
        .select("_id username email role createdAt lastSeenAt totalSessions totalTimeSpent roomLimit roomsCreatedToday upgradeStatus")
        .lean();

      return toJsonContent({
        count: users.length,
        users: users.map((u) => ({
          id: u._id.toString(),
          username: u.username,
          email: u.email,
          role: u.role,
          isOnline: isUserOnline(u._id.toString()),
          activeSessionsCount: getActiveSessionsCountForUser(u._id.toString()),
          totalSessions: u.totalSessions || 0,
          totalTimeSpentMs: u.totalTimeSpent || 0,
          roomLimit: u.roomLimit ?? 4,
          roomsCreatedToday: u.roomsCreatedToday?.count || 0,
          upgradeStatus: u.upgradeStatus || "none",
          lastSeenAt: u.lastSeenAt,
          createdAt: u.createdAt,
        })),
      });
    }
  );

  server.registerTool(
    "get_user_details",
    {
      title: "Get User Details (Admin Only)",
      description: "Gets detailed account info and recent rooms for a user by ID, username, or email.",
      inputSchema: {
        identifier: z.string().min(1).max(120).describe("User MongoDB ID, username, or email."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ identifier }) => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      const clean = identifier.trim();
      const user = mongoose.Types.ObjectId.isValid(clean)
        ? await User.findById(clean).lean()
        : await User.findOne({ $or: [{ email: clean.toLowerCase() }, { username: clean }] }).lean();

      if (!user) return toErrorResult(`User '${clean}' not found.`);

      const recentRooms = await Room.find({
        $or: [{ createdBy: user._id }, { users: user._id }],
      })
        .sort({ updatedAt: -1 })
        .limit(10)
        .select("roomId createdAt updatedAt totalJoins")
        .lean();

      return toJsonContent({
        user: {
          id: user._id.toString(),
          username: user.username,
          email: user.email,
          role: user.role,
          isOnline: isUserOnline(user._id.toString()),
          roomLimit: user.roomLimit ?? 4,
          upgradeStatus: user.upgradeStatus || "none",
          totalSessions: user.totalSessions || 0,
          totalTimeSpentMs: user.totalTimeSpent || 0,
          lastSeenAt: user.lastSeenAt,
          createdAt: user.createdAt,
        },
        recentRooms,
      });
    }
  );

  server.registerTool(
    "get_upgrade_requests",
    {
      title: "Get Room Upgrade Requests (Admin Only)",
      description: "Lists users with pending room-limit upgrade requests.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      const requests = await User.find({ upgradeStatus: "pending" })
        .select("_id username email createdAt totalSessions totalTimeSpent roomLimit")
        .lean();

      return toJsonContent({ count: requests.length, requests });
    }
  );

  server.registerTool(
    "resolve_upgrade_request",
    {
      title: "Resolve Upgrade Request (Admin Only)",
      description: "Approves (raises roomLimit to 100) or rejects a pending room-limit upgrade request.",
      inputSchema: {
        userId: z.string().min(12).max(40).describe("User MongoDB ID."),
        action: z.enum(["approve", "reject"]).describe("Decision: approve or reject."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ userId, action }) => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      if (!mongoose.Types.ObjectId.isValid(userId)) {
        return toErrorResult("Invalid user ID.");
      }

      const user = await User.findById(userId);
      if (!user || user.upgradeStatus !== "pending") {
        return toErrorResult("Pending upgrade request not found.");
      }

      if (action === "approve") {
        user.upgradeStatus = "approved";
        user.roomLimit = 100;
      } else {
        user.upgradeStatus = "rejected";
      }
      await user.save();

      await logMcpAction({
        mcpContext,
        toolName: "resolve_upgrade_request",
        summary: `${action}d upgrade request for @${user.username}`,
      });

      return toJsonContent({
        message: `Upgrade request ${action}d for @${user.username}.`,
        userId: user._id.toString(),
        upgradeStatus: user.upgradeStatus,
        roomLimit: user.roomLimit,
      });
    }
  );

  server.registerTool(
    "list_recent_sessions",
    {
      title: "List Recent Sessions (Admin Only)",
      description: "Lists the most recent collaboration room sessions.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max sessions to return (default 25)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit = 25 }) => {
      const check = await requireAdminActor();
      if (!check.ok) return check.error;

      const sessions = await Session.find()
        .sort({ joinTime: -1 })
        .limit(limit)
        .populate("userId", "username email")
        .populate("roomId", "roomId")
        .lean();

      return toJsonContent({ count: sessions.length, sessions });
    }
  );

  server.registerTool(
    "get_mcp_audit_logs",
    {
      title: "Get MCP Audit Logs",
      description: "Returns recent MCP write/action audit logs (admins see all logs; users see their own).",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max logs to return (default 30)."),
        roomId: z.string().max(24).optional().describe("Optional room ID filter."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit = 30, roomId }) => {
      const actor = await getEffectiveUser(mcpContext);
      const filter = {};
      if (!isAdminContext(actor, mcpContext) && actor) {
        filter.userId = actor._id;
      }
      if (roomId && roomId.trim()) {
        filter.roomId = roomId.trim().toUpperCase();
      }

      const logs = await McpAuditLog.find(filter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

      return toJsonContent({ count: logs.length, logs });
    }
  );
};

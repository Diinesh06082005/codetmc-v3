import mongoose from "mongoose";
import { z } from "zod";
import { Room } from "../../models/Room.js";
import { RoomAsset } from "../../models/RoomAsset.js";
import { sanitizeRoomId } from "../../utils/sanitize.js";
import {
  canAccessRoom,
  getEffectiveUser,
  isAdminContext,
  isSafeHttpUrl,
  logMcpAction,
  sanitizeSvgMarkup,
  toErrorResult,
  toJsonContent,
} from "../utils.js";

const getGithubConfig = () => {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  const repo = (process.env.GITHUB_REPO || "").trim(); // e.g. "Diinesh06082005/codetmc-v3"
  if (!token || !repo || !repo.includes("/")) {
    return null;
  }
  return { token, repo };
};

const githubRequest = async (cfg, endpoint, options = {}) => {
  const url = `https://api.github.com/repos/${cfg.repo}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${cfg.token}`,
      "User-Agent": "CodeCollab-MCP/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }

  return { ok: res.ok, status: res.status, data };
};

export const registerAssetAndGithubTools = (server, { io, mcpContext }) => {
  // ---------------------------------------------------------------------------
  // Room Asset / Image Store Tools
  // ---------------------------------------------------------------------------

  server.registerTool(
    "list_room_assets",
    {
      title: "List Room Assets & Images",
      description: "Lists images, SVGs, and AI-generated assets stored in a CodeCollab room.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ roomId: rawRoomId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to view assets in room '${roomId}'.`);
      }

      const assets = await RoomAsset.find({ roomId }).sort({ createdAt: -1 }).limit(50).lean();
      return toJsonContent({
        roomId,
        count: assets.length,
        assets: assets.map((a) => ({
          id: a._id.toString(),
          title: a.title,
          type: a.type,
          url: a.url ? (a.url.startsWith("data:") ? "[data-url stored]" : a.url) : null,
          hasSvg: Boolean(a.svgContent),
          prompt: a.prompt,
          mimeType: a.mimeType,
          uploadedByName: a.uploadedByName,
          createdAt: a.createdAt,
        })),
      });
    }
  );

  server.registerTool(
    "send_room_image_url",
    {
      title: "Send Image URL to Room",
      description: "Saves an external image URL into a room's asset store and broadcasts it live via Socket.IO.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        url: z.string().min(8).max(2000).describe("Public http(s) URL to the image."),
        title: z.string().max(120).optional().describe("Optional display title."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, url, title = "Shared Image" }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");
      if (!isSafeHttpUrl(url)) return toErrorResult("Only valid http:// or https:// image URLs are allowed.");

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to add assets to room '${roomId}'.`);
      }

      const actor = await getEffectiveUser(mcpContext);
      const asset = await RoomAsset.create({
        roomId,
        title: title.trim() || "Shared Image",
        type: "url",
        url: url.trim(),
        uploadedBy: actor?._id || null,
        uploadedByName: actor ? `${actor.username} (Gemini)` : "Gemini MCP",
      });

      if (io) {
        io.to(roomId).emit("room-asset-added", { roomId, asset });
      }

      await logMcpAction({
        mcpContext,
        toolName: "send_room_image_url",
        roomId,
        summary: `Added image URL '${asset.title}'`,
      });

      return toJsonContent({
        message: `Image URL saved to room '${roomId}'${io ? " and broadcast live." : "."}`,
        asset,
      });
    }
  );

  server.registerTool(
    "save_room_svg",
    {
      title: "Save SVG Diagram to Room",
      description:
        "Stores an inline SVG diagram/graphic generated by Gemini inside a room's asset store (sanitized) and broadcasts it live via Socket.IO.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        svg: z.string().min(20).max(200000).describe("Valid <svg>...</svg> markup."),
        title: z.string().max(120).optional().describe("Optional display title."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, svg, title = "SVG Diagram" }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const cleanedSvg = sanitizeSvgMarkup(svg);
      if (!cleanedSvg) {
        return toErrorResult("Invalid SVG markup. Must contain <svg>...</svg> tags.");
      }

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to add SVG assets to room '${roomId}'.`);
      }

      const actor = await getEffectiveUser(mcpContext);
      const asset = await RoomAsset.create({
        roomId,
        title: title.trim() || "SVG Diagram",
        type: "svg",
        svgContent: cleanedSvg,
        mimeType: "image/svg+xml",
        uploadedBy: actor?._id || null,
        uploadedByName: actor ? `${actor.username} (Gemini)` : "Gemini MCP",
      });

      if (io) {
        io.to(roomId).emit("room-asset-added", { roomId, asset });
      }

      await logMcpAction({
        mcpContext,
        toolName: "save_room_svg",
        roomId,
        summary: `Saved SVG '${asset.title}' (${cleanedSvg.length} bytes)`,
      });

      return toJsonContent({
        message: `SVG saved to room '${roomId}'${io ? " and broadcast live." : "."}`,
        asset: {
          id: asset._id.toString(),
          roomId,
          title: asset.title,
          type: asset.type,
          size: cleanedSvg.length,
          uploadedByName: asset.uploadedByName,
          createdAt: asset.createdAt,
        },
      });
    }
  );

  server.registerTool(
    "generate_room_image",
    {
      title: "Generate AI Image into Room",
      description:
        "Uses the backend's GEMINI_API_KEY (Imagen) to generate a real PNG image from a text prompt, saves it in MongoDB, and broadcasts it live to the room.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Target room ID."),
        prompt: z.string().min(3).max(1000).describe("Text description of the image to generate."),
        title: z.string().max(120).optional().describe("Optional display title."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ roomId: rawRoomId, prompt, title }) => {
      const apiKey = (process.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) {
        return toErrorResult(
          "GEMINI_API_KEY is not configured on the backend. Add GEMINI_API_KEY in server/.env / Render env vars, or use save_room_svg / send_room_image_url instead."
        );
      }

      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId) return toErrorResult("Invalid room ID.");

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to add assets to room '${roomId}'.`);
      }

      try {
        const model = (process.env.GEMINI_IMAGE_MODEL || "imagen-3.0-generate-002").trim();
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:predict?key=${encodeURIComponent(apiKey)}`;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instances: [{ prompt: prompt.trim() }],
            parameters: { sampleCount: 1 },
          }),
        });

        const payload = await response.json();
        if (!response.ok) {
          return toErrorResult(
            payload?.error?.message || `Image generation failed (HTTP ${response.status}).`
          );
        }

        const pred = payload?.predictions?.[0];
        const b64 = pred?.bytesBase64Encoded;
        const mimeType = pred?.mimeType || "image/png";
        if (!b64) {
          return toErrorResult("Image API returned no image data.");
        }

        const dataUrl = `data:${mimeType};base64,${b64}`;
        const actor = await getEffectiveUser(mcpContext);
        const asset = await RoomAsset.create({
          roomId,
          title: (title || prompt.slice(0, 60)).trim(),
          type: "ai_image",
          url: dataUrl,
          prompt: prompt.trim(),
          mimeType,
          uploadedBy: actor?._id || null,
          uploadedByName: actor ? `${actor.username} (AI Image)` : "Gemini AI",
        });

        if (io) {
          io.to(roomId).emit("room-asset-added", { roomId, asset });
        }

        await logMcpAction({
          mcpContext,
          toolName: "generate_room_image",
          roomId,
          summary: `Generated AI image '${asset.title}'`,
        });

        return toJsonContent({
          message: `AI image generated and delivered to room '${roomId}'.`,
          asset: {
            id: asset._id.toString(),
            roomId,
            title: asset.title,
            type: asset.type,
            prompt: asset.prompt,
            mimeType,
            createdAt: asset.createdAt,
          },
        });
      } catch (err) {
        return toErrorResult(`Failed to generate room image: ${err.message}`);
      }
    }
  );

  server.registerTool(
    "delete_room_asset",
    {
      title: "Delete Room Asset",
      description: "Deletes an image or SVG asset from a room's asset store.",
      inputSchema: {
        roomId: z.string().min(4).max(24).describe("Room ID."),
        assetId: z.string().min(12).max(40).describe("Asset MongoDB ID."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ roomId: rawRoomId, assetId }) => {
      const roomId = sanitizeRoomId(rawRoomId);
      if (!roomId || !mongoose.Types.ObjectId.isValid(assetId)) {
        return toErrorResult("Valid roomId and assetId are required.");
      }

      const room = await Room.findOne({ roomId }).select("roomId createdBy users").lean();
      if (!room) return toErrorResult(`Room '${roomId}' not found.`);
      if (!canAccessRoom(room, mcpContext)) {
        return toErrorResult(`Not authorized to delete assets in room '${roomId}'.`);
      }

      const deleted = await RoomAsset.findOneAndDelete({ _id: assetId, roomId });
      if (!deleted) return toErrorResult("Asset not found in this room.");

      if (io) {
        io.to(roomId).emit("room-asset-deleted", { roomId, assetId });
      }

      await logMcpAction({
        mcpContext,
        toolName: "delete_room_asset",
        roomId,
        summary: `Deleted asset '${deleted.title}'`,
      });

      return toJsonContent({ message: `Deleted asset '${deleted.title}'.`, assetId, roomId });
    }
  );

  // ---------------------------------------------------------------------------
  // GitHub Repository Automation (Admin-only + requires GITHUB_TOKEN & GITHUB_REPO)
  // ---------------------------------------------------------------------------

  const requireGithubAdmin = async () => {
    const actor = await getEffectiveUser(mcpContext);
    if (!isAdminContext(actor, mcpContext)) {
      return { ok: false, error: toErrorResult("Admin access is required for GitHub repository tools.") };
    }
    const cfg = getGithubConfig();
    if (!cfg) {
      return {
        ok: false,
        error: toErrorResult(
          "GitHub tools are not configured. Set GITHUB_TOKEN (fine-grained token) and GITHUB_REPO (e.g. 'Diinesh06082005/codetmc-v3') in server/.env or Render env vars."
        ),
      };
    }
    return { ok: true, cfg, actor };
  };

  server.registerTool(
    "github_read_file",
    {
      title: "GitHub: Read Repo File (Admin)",
      description: "Reads a file's contents and SHA from the configured GitHub repository.",
      inputSchema: {
        path: z.string().min(1).max(300).describe("File path inside repo (e.g. server/server.js)."),
        ref: z.string().max(100).optional().describe("Branch, tag, or commit SHA (default: repo default branch)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, ref }) => {
      const check = await requireGithubAdmin();
      if (!check.ok) return check.error;

      const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const res = await githubRequest(check.cfg, `/contents/${path.replace(/^\/+/, "")}${qs}`);
      if (!res.ok) {
        return toErrorResult(res.data?.message || `GitHub API error (HTTP ${res.status}).`);
      }

      const content =
        res.data?.encoding === "base64" && res.data?.content
          ? Buffer.from(res.data.content, "base64").toString("utf8")
          : "";

      return toJsonContent({
        repo: check.cfg.repo,
        path: res.data?.path,
        sha: res.data?.sha,
        size: res.data?.size,
        content,
      });
    }
  );

  server.registerTool(
    "github_create_branch",
    {
      title: "GitHub: Create Branch (Admin)",
      description: "Creates a new branch in the configured GitHub repository from a base branch.",
      inputSchema: {
        branchName: z.string().min(1).max(100).describe("New branch name (e.g. feat/mcp-update)."),
        baseBranch: z.string().max(100).optional().describe("Base branch name (default: main)."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ branchName, baseBranch = "main" }) => {
      const check = await requireGithubAdmin();
      if (!check.ok) return check.error;

      const baseRes = await githubRequest(
        check.cfg,
        `/git/ref/heads/${encodeURIComponent(baseBranch)}`
      );
      if (!baseRes.ok) {
        return toErrorResult(baseRes.data?.message || `Base branch '${baseBranch}' not found.`);
      }

      const sha = baseRes.data?.object?.sha;
      const createRes = await githubRequest(check.cfg, "/git/refs", {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/heads/${branchName}`,
          sha,
        }),
      });

      if (!createRes.ok) {
        return toErrorResult(createRes.data?.message || `Failed to create branch (HTTP ${createRes.status}).`);
      }

      await logMcpAction({
        mcpContext,
        toolName: "github_create_branch",
        summary: `Created branch '${branchName}' from '${baseBranch}'`,
      });

      return toJsonContent({
        message: `Branch '${branchName}' created from '${baseBranch}'.`,
        repo: check.cfg.repo,
        branch: branchName,
        sha,
      });
    }
  );

  server.registerTool(
    "github_commit_file",
    {
      title: "GitHub: Commit File Change (Admin)",
      description: "Creates or updates a file on a branch (cannot push directly to protected/main unless explicitly passed — prefer feature branches + PR).",
      inputSchema: {
        path: z.string().min(1).max(300).describe("File path inside repo."),
        content: z.string().max(200000).describe("Full new file contents."),
        message: z.string().min(3).max(200).describe("Commit message."),
        branch: z.string().min(1).max(100).describe("Target branch name."),
        sha: z.string().max(80).optional().describe("Existing file SHA (auto-fetched if updating and omitted)."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ path, content, message, branch, sha }) => {
      const check = await requireGithubAdmin();
      if (!check.ok) return check.error;

      const cleanPath = path.replace(/^\/+/, "");
      let fileSha = sha;
      if (!fileSha) {
        const existing = await githubRequest(
          check.cfg,
          `/contents/${cleanPath}?ref=${encodeURIComponent(branch)}`
        );
        if (existing.ok && existing.data?.sha) {
          fileSha = existing.data.sha;
        }
      }

      const res = await githubRequest(check.cfg, `/contents/${cleanPath}`, {
        method: "PUT",
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          branch,
          ...(fileSha ? { sha: fileSha } : {}),
        }),
      });

      if (!res.ok) {
        return toErrorResult(res.data?.message || `Failed to commit file (HTTP ${res.status}).`);
      }

      await logMcpAction({
        mcpContext,
        toolName: "github_commit_file",
        summary: `Committed '${cleanPath}' to '${branch}': ${message}`,
      });

      return toJsonContent({
        message: `Committed '${cleanPath}' to branch '${branch}'.`,
        commitSha: res.data?.commit?.sha,
        htmlUrl: res.data?.content?.html_url,
      });
    }
  );

  server.registerTool(
    "github_create_pull_request",
    {
      title: "GitHub: Create Pull Request (Admin)",
      description: "Opens a Pull Request on GitHub from a feature branch into base (default: main).",
      inputSchema: {
        title: z.string().min(3).max(200).describe("Pull Request title."),
        head: z.string().min(1).max(100).describe("Source branch with your commits."),
        base: z.string().max(100).optional().describe("Target branch (default: main)."),
        body: z.string().max(4000).optional().describe("Optional PR description."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ title, head, base = "main", body = "" }) => {
      const check = await requireGithubAdmin();
      if (!check.ok) return check.error;

      const res = await githubRequest(check.cfg, "/pulls", {
        method: "POST",
        body: JSON.stringify({ title, head, base, body }),
      });

      if (!res.ok) {
        return toErrorResult(res.data?.message || `Failed to create PR (HTTP ${res.status}).`);
      }

      await logMcpAction({
        mcpContext,
        toolName: "github_create_pull_request",
        summary: `Opened PR #${res.data?.number}: ${title}`,
      });

      return toJsonContent({
        message: `Pull request #${res.data?.number} created.`,
        number: res.data?.number,
        url: res.data?.html_url,
      });
    }
  );
};

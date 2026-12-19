import { McpAuditLog } from "../models/McpAuditLog.js";
import { resolveActorUser } from "./auth.js";

export const toJsonContent = (data) => ({
  content: [
    {
      type: "text",
      text: JSON.stringify(data, null, 2),
    },
  ],
});

export const toErrorResult = (message) => ({
  isError: true,
  content: [
    {
      type: "text",
      text: message,
    },
  ],
});

export const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const canAccessRoom = (room, mcpContext) => {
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

  return (
    Array.isArray(room.users) &&
    room.users.some((u) => (u._id?.toString?.() || u.toString()) === userId)
  );
};

export const getEffectiveUser = async (mcpContext) => {
  if (mcpContext?.user) {
    return mcpContext.user;
  }
  return resolveActorUser();
};

export const isAdminContext = (actor, mcpContext) =>
  Boolean(mcpContext?.isAdmin || actor?.role === "admin");

export const sanitizeSvgMarkup = (rawSvg = "") => {
  const input = String(rawSvg || "").trim();
  if (!/<svg[\s>]/i.test(input) || !/<\/svg>/i.test(input)) {
    return "";
  }
  // Strip dangerous script/event handlers/foreignObject/external javascript URLs
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|xlink:href)\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*')/gi, "");
};

export const isSafeHttpUrl = (rawUrl = "") => {
  try {
    const parsed = new URL(String(rawUrl).trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

/**
 * Simple, dependency-free line diff (LCS-based for small files, fallback hunk view for huge files).
 */
export const computeUnifiedDiff = (oldText = "", newText = "", labelA = "from", labelB = "to") => {
  const aLines = String(oldText).replace(/\r\n/g, "\n").split("\n");
  const bLines = String(newText).replace(/\r\n/g, "\n").split("\n");

  const header = [`--- ${labelA}`, `+++ ${labelB}`];

  if (aLines.length === bLines.length && aLines.every((l, i) => l === bLines[i])) {
    return {
      identical: true,
      additions: 0,
      deletions: 0,
      diff: [...header, "(No differences)"].join("\n"),
    };
  }

  let additions = 0;
  let deletions = 0;
  const body = [];

  if (aLines.length * bLines.length <= 250000) {
    const m = aLines.length;
    const n = bLines.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aLines[i] === bLines[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aLines[i] === bLines[j]) {
        body.push(` ${aLines[i]}`);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        body.push(`-${aLines[i]}`);
        deletions += 1;
        i += 1;
      } else {
        body.push(`+${bLines[j]}`);
        additions += 1;
        j += 1;
      }
    }
    while (i < m) {
      body.push(`-${aLines[i]}`);
      deletions += 1;
      i += 1;
    }
    while (j < n) {
      body.push(`+${bLines[j]}`);
      additions += 1;
      j += 1;
    }
  } else {
    // Fallback positional line diff for very large snapshots
    const maxLen = Math.max(aLines.length, bLines.length);
    for (let idx = 0; idx < maxLen; idx += 1) {
      if (aLines[idx] === bLines[idx]) {
        body.push(` ${aLines[idx] ?? ""}`);
      } else {
        if (idx < aLines.length) {
          body.push(`-${aLines[idx]}`);
          deletions += 1;
        }
        if (idx < bLines.length) {
          body.push(`+${bLines[idx]}`);
          additions += 1;
        }
      }
    }
  }

  return {
    identical: false,
    additions,
    deletions,
    diff: [...header, ...body].join("\n"),
  };
};

export const logMcpAction = async ({
  mcpContext,
  toolName,
  roomId = null,
  summary = "",
  status = "success",
  errorMessage = null,
}) => {
  try {
    await McpAuditLog.create({
      userId: mcpContext?.user?._id || null,
      username: mcpContext?.user?.username || "system",
      authMode: mcpContext?.authMode || "unknown",
      toolName,
      roomId,
      summary: String(summary || "").slice(0, 400),
      status,
      errorMessage: errorMessage ? String(errorMessage).slice(0, 400) : null,
    });
  } catch {
    // Audit logging is best-effort and must never break tool execution
  }
};

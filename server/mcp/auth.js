import { timingSafeEqual } from "crypto";
import { OAuthGrant } from "../models/OAuthGrant.js";
import { User } from "../models/User.js";
import {
  extractBearerToken,
  extractCookieToken,
  verifyToken,
} from "../utils/generateToken.js";
import { getPublicBaseUrl } from "./oauth.js";

const safeCompare = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);

  if (bufA.length !== bufB.length) {
    return false;
  }

  return timingSafeEqual(bufA, bufB);
};

const extractApiKeyFromRequest = (req) => {
  const headerKey = req.headers["x-mcp-api-key"];
  if (typeof headerKey === "string" && headerKey.trim()) {
    return headerKey.trim();
  }

  const bearer = extractBearerToken(req.headers.authorization);
  return bearer || "";
};

export const resolveActorUser = async ({ preferredEmail = "" } = {}) => {
  const targetEmail = (
    preferredEmail ||
    process.env.MCP_ACTOR_EMAIL ||
    process.env.ADMIN_EMAIL ||
    ""
  )
    .trim()
    .toLowerCase();

  if (targetEmail) {
    const userByEmail = await User.findOne({ email: targetEmail });
    if (userByEmail) {
      return userByEmail;
    }
  }

  return User.findOne({ role: "admin" }).sort({ createdAt: 1 });
};

/**
 * Authenticates incoming HTTP requests to the /mcp endpoint.
 * Supports:
 *   1. MCP_API_KEY via `Authorization: Bearer <key>` or `x-mcp-api-key: <key>`
 *   2. Standard CodeCollab JWT via `Authorization: Bearer <jwt>` or httpOnly session cookie
 */
export const requireMcpAuth = async (req, res, next) => {
  try {
    const configuredApiKey = (process.env.MCP_API_KEY || "").trim();
    const providedApiKey = extractApiKeyFromRequest(req);

    if (configuredApiKey && providedApiKey && safeCompare(providedApiKey, configuredApiKey)) {
      const actor = await resolveActorUser();
      req.mcpContext = {
        authMode: "api_key",
        user: actor || null,
        isAdmin: actor ? actor.role === "admin" : true,
      };
      return next();
    }

    const token =
      extractBearerToken(req.headers.authorization) ||
      extractCookieToken(req.headers.cookie);

    if (token) {
      try {
        const decoded = verifyToken(token);
        if (decoded.typ !== "mcp_refresh") {
          if (decoded.grantId) {
            const grant = await OAuthGrant.findOne({
              grantId: decoded.grantId,
              revokedAt: null,
            }).lean();
            if (!grant) {
              throw new Error("OAuth grant revoked");
            }
            OAuthGrant.updateOne(
              { grantId: decoded.grantId },
              { $set: { lastUsedAt: new Date() } }
            ).catch(() => {});
          }
          const user = await User.findById(decoded.userId);
          if (user) {
            req.mcpContext = {
              authMode: decoded.typ === "mcp_access" ? "oauth" : "jwt",
              user,
              isAdmin: user.role === "admin",
            };
            return next();
          }
        }
      } catch {
        // Fall through to 401 below
      }
    }

    const baseUrl = getPublicBaseUrl(req);
    res.setHeader(
      "WWW-Authenticate",
      `Bearer realm="codecollab-mcp", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
    );

    return res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Unauthorized MCP request. Authenticate via OAuth 2.1, MCP_API_KEY, or a CodeCollab JWT.",
      },
      id: null,
    });
  } catch (error) {
    return res.status(500).json({
      jsonrpc: "2.0",
      error: {
        code: -32603,
        message: `MCP authentication error: ${error.message}`,
      },
      id: null,
    });
  }
};

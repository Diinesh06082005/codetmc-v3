import { createHash, randomBytes, timingSafeEqual } from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import { authLimiter, mcpLimiter } from "../middleware/rateLimiter.js";
import { OAuthClient } from "../models/OAuthClient.js";
import { OAuthCode } from "../models/OAuthCode.js";
import { OAuthGrant } from "../models/OAuthGrant.js";
import { User } from "../models/User.js";
import { verifyToken } from "../utils/generateToken.js";

export const oauthRouter = express.Router();

const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_EXPIRES_IN = "30d";

const sha256Hex = (value) => createHash("sha256").update(String(value)).digest("hex");

const sha256Base64Url = (value) =>
  createHash("sha256")
    .update(String(value))
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const safeEqual = (a, b) => {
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

const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const getPublicBaseUrl = (req) => {
  const configured = (process.env.PUBLIC_SERVER_URL || "").trim().replace(/\/+$/, "");
  if (configured) {
    return configured;
  }

  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwardedProto || req.protocol || "https";
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = forwardedHost || req.get("host") || "localhost:5000";
  return `${proto}://${host}`;
};

const getJwtSecret = () => {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not defined in the environment.");
  }
  return process.env.JWT_SECRET;
};

const isAllowedRedirectUri = (rawUri) => {
  if (typeof rawUri !== "string" || !rawUri.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUri.trim());
    if (parsed.protocol === "https:") {
      return true;
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

const buildProtectedResourceMetadata = (baseUrl) => ({
  resource: `${baseUrl}/mcp`,
  authorization_servers: [baseUrl],
  bearer_methods_supported: ["header"],
  scopes_supported: ["mcp"],
  resource_name: "CodeCollab MCP Server",
});

const buildAuthorizationServerMetadata = (baseUrl) => ({
  issuer: baseUrl,
  authorization_endpoint: `${baseUrl}/oauth/authorize`,
  token_endpoint: `${baseUrl}/oauth/token`,
  registration_endpoint: `${baseUrl}/oauth/register`,
  revocation_endpoint: `${baseUrl}/oauth/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  scopes_supported: ["mcp"],
});

const extractClientCredentials = (req) => {
  let clientId = typeof req.body?.client_id === "string" ? req.body.client_id.trim() : "";
  let clientSecret = typeof req.body?.client_secret === "string" ? req.body.client_secret : "";

  const authHeader = req.headers.authorization || "";
  if (/^Basic\s+/i.test(authHeader)) {
    try {
      const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
      const sepIndex = decoded.indexOf(":");
      if (sepIndex !== -1) {
        clientId = clientId || decodeURIComponent(decoded.slice(0, sepIndex));
        clientSecret = clientSecret || decodeURIComponent(decoded.slice(sepIndex + 1));
      }
    } catch {
      // Ignore malformed Basic header; handled below
    }
  }

  return { clientId, clientSecret };
};

const issueTokenPair = ({ userId, clientId, grantId, scope = "mcp" }) => {
  const secret = getJwtSecret();
  const accessToken = jwt.sign(
    {
      userId: userId.toString(),
      clientId,
      grantId,
      scope,
      typ: "mcp_access",
    },
    secret,
    { expiresIn: ACCESS_TOKEN_TTL_SECONDS }
  );

  const refreshToken = jwt.sign(
    {
      userId: userId.toString(),
      clientId,
      grantId,
      scope,
      typ: "mcp_refresh",
    },
    secret,
    { expiresIn: REFRESH_TOKEN_EXPIRES_IN }
  );

  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope,
  };
};

const renderConsentPage = ({
  clientName,
  clientId,
  redirectUri,
  state,
  scope,
  resource,
  codeChallenge,
  codeChallengeMethod,
  errorMessage = "",
  emailValue = "",
}) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Authorize ${escapeHtml(clientName)} — CodeCollab MCP</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: radial-gradient(circle at top left, #1e1b4b, #0b1020 55%, #050814);
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 18px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(14px);
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #a5b4fc;
      background: rgba(99, 102, 241, 0.16);
      border: 1px solid rgba(129, 140, 248, 0.35);
      padding: 4px 10px;
      border-radius: 999px;
      margin-bottom: 14px;
    }
    h1 { font-size: 22px; margin-bottom: 8px; }
    p.sub { color: #94a3b8; font-size: 14px; line-height: 1.5; margin-bottom: 18px; }
    .perms {
      background: rgba(30, 41, 59, 0.65);
      border: 1px solid rgba(148, 163, 184, 0.15);
      border-radius: 12px;
      padding: 12px 14px;
      margin-bottom: 18px;
      font-size: 13px;
      color: #cbd5e1;
    }
    .perms strong { color: #e2e8f0; display: block; margin-bottom: 6px; }
    .perms ul { padding-left: 18px; line-height: 1.65; }
    .error {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(248, 113, 113, 0.45);
      color: #fecaca;
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; font-weight: 500; }
    input[type="email"], input[type="password"] {
      width: 100%;
      padding: 11px 12px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(15, 23, 42, 0.9);
      color: #f8fafc;
      font-size: 14px;
      margin-bottom: 14px;
      outline: none;
    }
    input[type="email"]:focus, input[type="password"]:focus {
      border-color: #818cf8;
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.22);
    }
    .actions { display: flex; gap: 10px; margin-top: 6px; }
    button {
      flex: 1;
      padding: 11px 14px;
      border-radius: 10px;
      border: none;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
    }
    .btn-primary {
      background: linear-gradient(135deg, #6366f1, #8b5cf6);
      color: #ffffff;
    }
    .btn-secondary {
      background: rgba(51, 65, 85, 0.75);
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .note { font-size: 11px; color: #64748b; margin-top: 14px; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">CodeCollab · OAuth 2.1</span>
    <h1>Connect ${escapeHtml(clientName)}</h1>
    <p class="sub">Sign in with your CodeCollab account to authorize MCP access for <strong>${escapeHtml(clientName)}</strong>.</p>
    <div class="perms">
      <strong>Requested permissions (${escapeHtml(scope || "mcp")}):</strong>
      <ul>
        <li>View platform stats, teams, and your accessible rooms</li>
        <li>Create rooms, update room code, and save snapshots</li>
        <li>Execute code via Judge0 and send room messages/broadcasts</li>
      </ul>
    </div>
    ${errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <input type="hidden" name="resource" value="${escapeHtml(resource)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
      <label for="email">CodeCollab Email</label>
      <input id="email" name="email" type="email" value="${escapeHtml(emailValue)}" placeholder="you@example.com" required autocomplete="email" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" placeholder="Enter your password" required autocomplete="current-password" />
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-secondary" formnovalidate>Deny</button>
        <button type="submit" name="decision" value="approve" class="btn-primary">Authorize &amp; Connect</button>
      </div>
    </form>
    <p class="note">Only approve this connection if you initiated it from Gemini. Redirecting to: ${escapeHtml(redirectUri)}</p>
  </div>
</body>
</html>`;

const sendConsentHtml = (res, statusCode, html) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'unsafe-inline'; form-action *; frame-ancestors 'none'"
  );
  res.status(statusCode).type("html").send(html);
};

// ---------------------------------------------------------------------------
// 1. OAuth Discovery Metadata (RFC 9728 + RFC 8414 + OIDC)
// ---------------------------------------------------------------------------

oauthRouter.get("/.well-known/oauth-protected-resource", (req, res) => {
  res.json(buildProtectedResourceMetadata(getPublicBaseUrl(req)));
});

oauthRouter.get("/.well-known/oauth-protected-resource/mcp", (req, res) => {
  res.json(buildProtectedResourceMetadata(getPublicBaseUrl(req)));
});

oauthRouter.get("/.well-known/oauth-authorization-server", (req, res) => {
  res.json(buildAuthorizationServerMetadata(getPublicBaseUrl(req)));
});

oauthRouter.get("/.well-known/openid-configuration", (req, res) => {
  res.json(buildAuthorizationServerMetadata(getPublicBaseUrl(req)));
});

// ---------------------------------------------------------------------------
// 2. Dynamic Client Registration (RFC 7591)
// ---------------------------------------------------------------------------

oauthRouter.post("/oauth/register", mcpLimiter, async (req, res) => {
  try {
    const rawUris = req.body?.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0) {
      return res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be a non-empty array.",
      });
    }

    const redirectUris = [...new Set(rawUris.map((u) => String(u).trim()))];
    if (!redirectUris.every(isAllowedRedirectUri)) {
      return res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "All redirect_uris must use https:// (or http://localhost for development).",
      });
    }

    const clientName = String(req.body?.client_name || "MCP Client").trim().slice(0, 120);
    const requestedAuthMethod = req.body?.token_endpoint_auth_method;
    const tokenEndpointAuthMethod = ["none", "client_secret_post", "client_secret_basic"].includes(
      requestedAuthMethod
    )
      ? requestedAuthMethod
      : "none";

    const clientId = `mcp_${randomBytes(16).toString("hex")}`;
    let plainSecret = null;
    let clientSecretHash = null;

    if (tokenEndpointAuthMethod !== "none") {
      plainSecret = `mcps_${randomBytes(24).toString("hex")}`;
      clientSecretHash = sha256Hex(plainSecret);
    }

    const grantTypes = ["authorization_code", "refresh_token"];
    const responseTypes = ["code"];

    await OAuthClient.create({
      clientId,
      clientSecretHash,
      clientName,
      redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod,
      scope: "mcp",
    });

    const responsePayload = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      scope: "mcp",
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };

    if (plainSecret) {
      responsePayload.client_secret = plainSecret;
      responsePayload.client_secret_expires_at = 0;
    }

    return res.status(201).json(responsePayload);
  } catch (error) {
    console.error("OAuth DCR error:", error.message);
    return res.status(500).json({
      error: "server_error",
      error_description: "Failed to register OAuth client.",
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Authorization Endpoint (GET consent screen + POST approve/deny)
// ---------------------------------------------------------------------------

oauthRouter.get("/oauth/authorize", async (req, res) => {
  try {
    const {
      response_type: responseType,
      client_id: clientId,
      redirect_uri: redirectUri,
      state = "",
      scope = "mcp",
      resource = "",
      code_challenge: codeChallenge = "",
      code_challenge_method: codeChallengeMethod = "",
    } = req.query;

    if (!clientId || !redirectUri) {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "client_id and redirect_uri are required.",
      });
    }

    const client = await OAuthClient.findOne({ clientId: String(clientId) }).lean();
    if (!client) {
      return res.status(400).json({
        error: "invalid_client",
        error_description: "Unknown client_id.",
      });
    }

    if (!client.redirectUris.includes(String(redirectUri))) {
      return res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uri does not match the registered client.",
      });
    }

    if (responseType !== "code") {
      return res.status(400).json({
        error: "unsupported_response_type",
        error_description: "Only response_type=code is supported.",
      });
    }

    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "PKCE with code_challenge_method=S256 is required.",
      });
    }

    const html = renderConsentPage({
      clientName: client.clientName,
      clientId: client.clientId,
      redirectUri: String(redirectUri),
      state: String(state),
      scope: String(scope || "mcp"),
      resource: String(resource || ""),
      codeChallenge: String(codeChallenge),
      codeChallengeMethod: String(codeChallengeMethod),
    });

    return sendConsentHtml(res, 200, html);
  } catch (error) {
    console.error("OAuth authorize GET error:", error.message);
    return res.status(500).json({
      error: "server_error",
      error_description: "Failed to render authorization page.",
    });
  }
});

oauthRouter.post("/oauth/authorize", authLimiter, async (req, res) => {
  try {
    const {
      client_id: clientId = "",
      redirect_uri: redirectUri = "",
      state = "",
      scope = "mcp",
      resource = "",
      code_challenge: codeChallenge = "",
      code_challenge_method: codeChallengeMethod = "",
      email = "",
      password = "",
      decision = "approve",
    } = req.body || {};

    const client = await OAuthClient.findOne({ clientId: String(clientId) }).lean();
    if (!client || !client.redirectUris.includes(String(redirectUri))) {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "Invalid client_id or redirect_uri.",
      });
    }

    if (decision === "deny") {
      const target = new URL(String(redirectUri));
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "User denied the authorization request.");
      if (state) {
        target.searchParams.set("state", String(state));
      }
      return res.redirect(302, target.toString());
    }

    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "PKCE with S256 is required.",
      });
    }

    const normalizedEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");

    const user = normalizedEmail
      ? await User.findOne({ email: normalizedEmail }).select("+password")
      : null;

    const validPassword = user && rawPassword ? await user.matchPassword(rawPassword) : false;

    if (!user || !validPassword) {
      const html = renderConsentPage({
        clientName: client.clientName,
        clientId: client.clientId,
        redirectUri: String(redirectUri),
        state: String(state),
        scope: String(scope || "mcp"),
        resource: String(resource || ""),
        codeChallenge: String(codeChallenge),
        codeChallengeMethod: String(codeChallengeMethod),
        errorMessage: "Invalid CodeCollab email or password. Please try again.",
        emailValue: normalizedEmail,
      });
      return sendConsentHtml(res, 401, html);
    }

    const plainCode = `code_${randomBytes(24).toString("base64url")}`;
    await OAuthCode.create({
      codeHash: sha256Hex(plainCode),
      clientId: client.clientId,
      userId: user._id,
      redirectUri: String(redirectUri),
      scope: String(scope || "mcp"),
      resource: resource ? String(resource) : null,
      codeChallenge: String(codeChallenge),
      codeChallengeMethod: "S256",
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
    });

    const target = new URL(String(redirectUri));
    target.searchParams.set("code", plainCode);
    if (state) {
      target.searchParams.set("state", String(state));
    }

    return res.redirect(302, target.toString());
  } catch (error) {
    console.error("OAuth authorize POST error:", error.message);
    return res.status(500).json({
      error: "server_error",
      error_description: "Authorization failed.",
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Token Endpoint (authorization_code + PKCE S256 & refresh_token)
// ---------------------------------------------------------------------------

oauthRouter.post("/oauth/token", mcpLimiter, async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    const grantType = String(req.body?.grant_type || "");
    const { clientId, clientSecret } = extractClientCredentials(req);

    if (!clientId) {
      return res.status(400).json({
        error: "invalid_client",
        error_description: "client_id is required.",
      });
    }

    const client = await OAuthClient.findOne({ clientId }).lean();
    if (!client) {
      return res.status(401).json({
        error: "invalid_client",
        error_description: "Unknown OAuth client.",
      });
    }

    if (client.tokenEndpointAuthMethod !== "none") {
      if (!clientSecret || !safeEqual(sha256Hex(clientSecret), client.clientSecretHash || "")) {
        return res.status(401).json({
          error: "invalid_client",
          error_description: "Invalid client_secret.",
        });
      }
    }

    if (grantType === "authorization_code") {
      const code = String(req.body?.code || "");
      const redirectUri = String(req.body?.redirect_uri || "");
      const codeVerifier = String(req.body?.code_verifier || "");

      if (!code || !redirectUri || !codeVerifier) {
        return res.status(400).json({
          error: "invalid_request",
          error_description: "code, redirect_uri, and code_verifier are required.",
        });
      }

      const storedCode = await OAuthCode.findOneAndDelete({
        codeHash: sha256Hex(code),
      }).lean();

      if (!storedCode || new Date(storedCode.expiresAt).getTime() <= Date.now()) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        });
      }

      if (storedCode.clientId !== client.clientId || storedCode.redirectUri !== redirectUri) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code does not match client or redirect_uri.",
        });
      }

      const expectedChallenge = sha256Base64Url(codeVerifier);
      if (!safeEqual(expectedChallenge, storedCode.codeChallenge)) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "PKCE code_verifier verification failed.",
        });
      }

      const user = await User.findById(storedCode.userId).select("_id");
      if (!user) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorized user no longer exists.",
        });
      }

      const grantId = `grant_${randomBytes(16).toString("hex")}`;
      await OAuthGrant.create({
        grantId,
        userId: user._id,
        clientId: client.clientId,
        clientName: client.clientName || "MCP Client",
        scope: storedCode.scope || "mcp",
        lastUsedAt: new Date(),
      });

      return res.json(
        issueTokenPair({
          userId: user._id,
          clientId: client.clientId,
          grantId,
          scope: storedCode.scope || "mcp",
        })
      );
    }

    if (grantType === "refresh_token") {
      const refreshToken = String(req.body?.refresh_token || "");
      if (!refreshToken) {
        return res.status(400).json({
          error: "invalid_request",
          error_description: "refresh_token is required.",
        });
      }

      let decoded;
      try {
        decoded = verifyToken(refreshToken);
      } catch {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "Refresh token is invalid or expired.",
        });
      }

      if (decoded.typ !== "mcp_refresh" || decoded.clientId !== client.clientId) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "Invalid refresh token.",
        });
      }

      if (decoded.grantId) {
        const activeGrant = await OAuthGrant.findOne({
          grantId: decoded.grantId,
          revokedAt: null,
        }).lean();
        if (!activeGrant) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "This OAuth connection has been revoked.",
          });
        }
      }

      const user = await User.findById(decoded.userId).select("_id");
      if (!user) {
        return res.status(400).json({
          error: "invalid_grant",
          error_description: "User no longer exists.",
        });
      }

      return res.json(
        issueTokenPair({
          userId: user._id,
          clientId: client.clientId,
          grantId: decoded.grantId || `grant_${randomBytes(16).toString("hex")}`,
          scope: decoded.scope || "mcp",
        })
      );
    }

    return res.status(400).json({
      error: "unsupported_grant_type",
      error_description: "Supported grant types: authorization_code, refresh_token.",
    });
  } catch (error) {
    console.error("OAuth token error:", error.message);
    return res.status(500).json({
      error: "server_error",
      error_description: "Token exchange failed.",
    });
  }
});

// ---------------------------------------------------------------------------
// 5. Token Revocation Endpoint (RFC 7009)
// ---------------------------------------------------------------------------

oauthRouter.post("/oauth/revoke", mcpLimiter, async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (token) {
      try {
        const decoded = verifyToken(token);
        if (decoded?.grantId) {
          await OAuthGrant.findOneAndUpdate(
            { grantId: decoded.grantId, revokedAt: null },
            { $set: { revokedAt: new Date() } }
          );
        }
      } catch {
        // RFC 7009 requires returning 200 OK even for invalid/already-expired tokens
      }
    }
    return res.status(200).json({ revoked: true });
  } catch {
    return res.status(200).json({ revoked: true });
  }
});

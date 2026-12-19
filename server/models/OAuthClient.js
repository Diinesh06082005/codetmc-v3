import mongoose from "mongoose";

const oauthClientSchema = new mongoose.Schema(
  {
    clientId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    clientSecretHash: {
      type: String,
      default: null,
    },
    clientName: {
      type: String,
      default: "MCP Client",
      trim: true,
      maxlength: 120,
    },
    redirectUris: {
      type: [String],
      required: true,
      validate: {
        validator: (value) => Array.isArray(value) && value.length > 0,
        message: "At least one redirect URI is required.",
      },
    },
    grantTypes: {
      type: [String],
      default: ["authorization_code", "refresh_token"],
    },
    responseTypes: {
      type: [String],
      default: ["code"],
    },
    tokenEndpointAuthMethod: {
      type: String,
      enum: ["none", "client_secret_post", "client_secret_basic"],
      default: "none",
    },
    scope: {
      type: String,
      default: "mcp",
    },
  },
  {
    timestamps: true,
  }
);

export const OAuthClient = mongoose.model("OAuthClient", oauthClientSchema);

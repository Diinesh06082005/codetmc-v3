import mongoose from "mongoose";

const oauthGrantSchema = new mongoose.Schema(
  {
    grantId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    clientId: {
      type: String,
      required: true,
    },
    clientName: {
      type: String,
      default: "MCP Client",
      trim: true,
    },
    scope: {
      type: String,
      default: "mcp",
    },
    lastUsedAt: {
      type: Date,
      default: null,
    },
    revokedAt: {
      type: Date,
      default: null,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

export const OAuthGrant = mongoose.model("OAuthGrant", oauthGrantSchema);

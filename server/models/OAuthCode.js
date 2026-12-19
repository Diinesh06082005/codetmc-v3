import mongoose from "mongoose";

const oauthCodeSchema = new mongoose.Schema(
  {
    codeHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    clientId: {
      type: String,
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    redirectUri: {
      type: String,
      required: true,
    },
    scope: {
      type: String,
      default: "mcp",
    },
    resource: {
      type: String,
      default: null,
    },
    codeChallenge: {
      type: String,
      required: true,
    },
    codeChallengeMethod: {
      type: String,
      enum: ["S256"],
      default: "S256",
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expires: 0 },
    },
  },
  {
    timestamps: true,
  }
);

export const OAuthCode = mongoose.model("OAuthCode", oauthCodeSchema);

import mongoose from "mongoose";

const mcpAuditLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    username: {
      type: String,
      default: "system",
      trim: true,
    },
    authMode: {
      type: String,
      enum: ["oauth", "jwt", "api_key", "stdio", "unknown"],
      default: "unknown",
    },
    toolName: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    roomId: {
      type: String,
      default: null,
      trim: true,
    },
    summary: {
      type: String,
      default: "",
      maxlength: 400,
    },
    status: {
      type: String,
      enum: ["success", "error"],
      default: "success",
    },
    errorMessage: {
      type: String,
      default: null,
      maxlength: 400,
    },
  },
  {
    timestamps: true,
  }
);

mcpAuditLogSchema.index({ createdAt: -1 });

export const McpAuditLog = mongoose.model("McpAuditLog", mcpAuditLogSchema);

import mongoose from "mongoose";

const roomAssetSchema = new mongoose.Schema(
  {
    roomId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    title: {
      type: String,
      default: "Room Asset",
      trim: true,
      maxlength: 120,
    },
    type: {
      type: String,
      enum: ["url", "svg", "ai_image"],
      required: true,
    },
    url: {
      type: String,
      default: null,
      maxlength: 1000000, // supports data URLs for AI-generated images when external storage isn't configured
    },
    svgContent: {
      type: String,
      default: null,
      maxlength: 200000,
    },
    prompt: {
      type: String,
      default: null,
      maxlength: 1000,
    },
    mimeType: {
      type: String,
      default: "image/png",
      trim: true,
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    uploadedByName: {
      type: String,
      default: "Gemini MCP",
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

export const RoomAsset = mongoose.model("RoomAsset", roomAssetSchema);

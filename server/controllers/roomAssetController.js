import mongoose from "mongoose";
import { Room } from "../models/Room.js";
import { RoomAsset } from "../models/RoomAsset.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/apiError.js";
import { validateRoomId } from "../utils/sanitize.js";
import { isSafeHttpUrl, sanitizeSvgMarkup } from "../mcp/utils.js";

const ensureRoomAccess = async (roomId, user) => {
  const room = await Room.findOne({ roomId }).lean();
  if (!room) {
    throw new ApiError(404, "Room not found.");
  }
  if (user.role === "admin") {
    return room;
  }
  const userId = user._id.toString();
  const isOwner = room.createdBy?.toString() === userId;
  const isMember = Array.isArray(room.users) && room.users.some((u) => u.toString() === userId);
  if (!isOwner && !isMember) {
    throw new ApiError(403, "You are not authorized to access this room's assets.");
  }
  return room;
};

export const getRoomAssets = asyncHandler(async (req, res) => {
  const roomId = validateRoomId(req.params.roomId);
  await ensureRoomAccess(roomId, req.user);

  const assets = await RoomAsset.find({ roomId }).sort({ createdAt: -1 }).limit(50).lean();
  return res.json({
    success: true,
    assets,
  });
});

export const createRoomAsset = asyncHandler(async (req, res) => {
  const roomId = validateRoomId(req.params.roomId);
  await ensureRoomAccess(roomId, req.user);

  const { type, title = "Room Asset", url, svgContent } = req.body || {};

  let payload = {
    roomId,
    title: String(title || "Room Asset").trim().slice(0, 120),
    uploadedBy: req.user._id,
    uploadedByName: req.user.username,
  };

  if (type === "url") {
    if (!isSafeHttpUrl(url)) {
      throw new ApiError(400, "A valid http(s) image URL is required.");
    }
    payload = { ...payload, type: "url", url: String(url).trim() };
  } else if (type === "svg") {
    const cleaned = sanitizeSvgMarkup(svgContent);
    if (!cleaned) {
      throw new ApiError(400, "Valid <svg>...</svg> markup is required.");
    }
    payload = { ...payload, type: "svg", svgContent: cleaned, mimeType: "image/svg+xml" };
  } else {
    throw new ApiError(400, "Supported asset types are 'url' and 'svg'.");
  }

  const asset = await RoomAsset.create(payload);

  if (req.app.locals.io) {
    req.app.locals.io.to(roomId).emit("room-asset-added", { roomId, asset });
  }

  return res.status(201).json({
    success: true,
    asset,
  });
});

export const deleteRoomAsset = asyncHandler(async (req, res) => {
  const roomId = validateRoomId(req.params.roomId);
  const { assetId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(assetId)) {
    throw new ApiError(400, "Invalid asset ID.");
  }

  await ensureRoomAccess(roomId, req.user);
  const deleted = await RoomAsset.findOneAndDelete({ _id: assetId, roomId });
  if (!deleted) {
    throw new ApiError(404, "Asset not found.");
  }

  if (req.app.locals.io) {
    req.app.locals.io.to(roomId).emit("room-asset-deleted", { roomId, assetId });
  }

  return res.json({
    success: true,
    message: "Asset deleted.",
    assetId,
  });
});

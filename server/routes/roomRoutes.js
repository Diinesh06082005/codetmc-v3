import express from "express";
import { createRoom, getRoom, joinRoom, getRecentRooms } from "../controllers/roomController.js";
import {
  getRoomAssets,
  createRoomAsset,
  deleteRoomAsset,
} from "../controllers/roomAssetController.js";
import { requireAuth } from "../middleware/authMiddleware.js";

export const roomRouter = express.Router();

roomRouter.use(requireAuth);

roomRouter.post("/", createRoom);
roomRouter.get("/recent", getRecentRooms);
roomRouter.get("/:roomId", getRoom);
roomRouter.post("/:roomId/join", joinRoom);
roomRouter.get("/:roomId/assets", getRoomAssets);
roomRouter.post("/:roomId/assets", createRoomAsset);
roomRouter.delete("/:roomId/assets/:assetId", deleteRoomAsset);


import express from "express";
import { requireAuth } from "../middleware/authMiddleware.js";
import { OAuthGrant } from "../models/OAuthGrant.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/apiError.js";

export const oauthConnectionRouter = express.Router();

oauthConnectionRouter.use(requireAuth);

oauthConnectionRouter.get(
  "/connections",
  asyncHandler(async (req, res) => {
    const grants = await OAuthGrant.find({
      userId: req.user._id,
      revokedAt: null,
    })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({
      success: true,
      connections: grants.map((g) => ({
        grantId: g.grantId,
        clientId: g.clientId,
        clientName: g.clientName,
        scope: g.scope,
        lastUsedAt: g.lastUsedAt,
        createdAt: g.createdAt,
      })),
    });
  })
);

oauthConnectionRouter.delete(
  "/connections/:grantId",
  asyncHandler(async (req, res) => {
    const { grantId } = req.params;
    const grant = await OAuthGrant.findOneAndUpdate(
      {
        grantId,
        userId: req.user._id,
        revokedAt: null,
      },
      { $set: { revokedAt: new Date() } },
      { new: true }
    );

    if (!grant) {
      throw new ApiError(404, "Active AI connection not found.");
    }

    return res.json({
      success: true,
      message: `Disconnected ${grant.clientName}.`,
      grantId: grant.grantId,
    });
  })
);

import { authApi, roomApi, teamApi, adminApi, compileApi, broadcastApi, oauthApi } from "../api/index.js";

export const api = {
  ...authApi,
  ...roomApi,
  ...teamApi,
  ...adminApi,
  ...compileApi,
  ...broadcastApi,
  ...oauthApi,
  getOAuthConnections: oauthApi.getConnections,
  revokeOAuthConnection: oauthApi.revokeConnection,
  getAdminUsers: adminApi.getUsers,
  getAdminUserDetails: adminApi.getUserDetails,
  deleteAdminUser: adminApi.deleteUser,
  getAdminStats: adminApi.getStats,
  getAdminAnalytics: adminApi.getAnalytics,
  getAdminSessions: adminApi.getSessions,
  getAdminRooms: adminApi.getRooms,
};

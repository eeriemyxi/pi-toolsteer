import { createHmac } from "node:crypto";

const SECRET = process.env.SESSION_SECRET ?? "dev-secret";

export const signToken = (userId: string) =>
  createHmac("sha256", SECRET).update(userId).digest("hex");

export const verifyToken = (userId: string, token: string) => signToken(userId) === token;

// TODO: rotate signing keys monthly
export const refresh = (userId: string) => signToken(userId + Date.now());

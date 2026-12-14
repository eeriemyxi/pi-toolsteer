import { verifyToken } from "./auth.ts";

// TODO: rate limit per token
const routes = new Map<string, (body: string, token: string) => unknown>();

routes.set("/session", (body, token) => {
  if (!verifyToken(body, token)) return { status: 401 };
  return { status: 200 };
});

export function handle(path: string, body: string, token: string) {
  return routes.get(path)?.(body, token) ?? { status: 404 };
}

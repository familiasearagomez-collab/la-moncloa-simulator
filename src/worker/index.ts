import { Hono } from "hono";
import { cors } from "hono/cors";
import { GameHub } from "./GameHub";

type Bindings = {
  GAME_HUB: DurableObjectNamespace<GameHub>;
};

const app = new Hono<{ Bindings: Bindings }>();

// Public HTTP endpoints can be called from the game iframe or a preview/custom domain.
// The WebSocket endpoint is intentionally excluded from this middleware.
const onlineCors = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type"],
  maxAge: 86400,
});
app.use("/api/online/rooms*", onlineCors);
app.use("/api/online/health", onlineCors);

app.get("/api/", (c) => c.json({ name: "La Moncloa Simulator", online: true }));

app.all("/api/online/*", async (c) => {
  const hub = c.env.GAME_HUB.getByName("global-lobby");
  return hub.fetch(c.req.raw);
});

export { GameHub };
export default app;

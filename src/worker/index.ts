import { Hono } from "hono";
import { cors } from "hono/cors";
import { GameHub } from "./GameHub";

type Bindings = {
  GAME_HUB: DurableObjectNamespace<GameHub>;
};

const app = new Hono<{ Bindings: Bindings }>();

// The game can be opened from the workers.dev address or a separate preview/custom domain.
app.use("/api/online/*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type"],
  maxAge: 86400,
}));

app.get("/api/", (c) => c.json({ name: "La Moncloa Simulator", online: true }));

app.all("/api/online/*", async (c) => {
  const hub = c.env.GAME_HUB.getByName("global-lobby");
  return hub.fetch(c.req.raw);
});

export { GameHub };
export default app;

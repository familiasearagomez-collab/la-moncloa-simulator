import { Hono } from "hono";
import { GameHub } from "./GameHub";

type Bindings = {
  GAME_HUB: DurableObjectNamespace<GameHub>;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get("/api/", (c) => c.json({ name: "La Moncloa Simulator", online: true }));

app.all("/api/online/*", async (c) => {
  const hub = c.env.GAME_HUB.getByName("global-lobby");
  return hub.fetch(c.req.raw);
});

export { GameHub };
export default app;

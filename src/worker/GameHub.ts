import { DurableObject } from "cloudflare:workers";

type Ideology = "left" | "center" | "right" | "territorial";
type Player = { id: string; name: string; partyName: string; ideology: Ideology; joinedAt: number; online: boolean };
type ChatMessage = { id: string; sender: string; text: string; kind: "player" | "system" | "ai"; createdAt: number };
type Proposal = { title: string; description: string; area: string; orientation: Ideology; author: string };
type Room = {
  code: string; isPublic: boolean; createdAt: number; updatedAt: number;
  hostId: string | null; players: Player[]; messages: ChatMessage[]; proposal: Proposal | null;
};

const MAX_PLAYERS = 8;
const ROOM_PREFIX = "room:";
const AI_PARTIES: Array<{ name: string; ideology: Ideology }> = [
  { name: "PSOE", ideology: "left" }, { name: "PP", ideology: "right" },
  { name: "Vox", ideology: "right" }, { name: "Sumar", ideology: "left" },
  { name: "Podemos", ideology: "left" }, { name: "ERC", ideology: "left" },
  { name: "Junts", ideology: "territorial" }, { name: "EH Bildu", ideology: "left" },
  { name: "PNV", ideology: "territorial" }, { name: "BNG", ideology: "left" },
  { name: "Coalición Canaria", ideology: "territorial" }, { name: "UPN", ideology: "right" },
  { name: "Compromís", ideology: "left" },
];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function clean(value: unknown, max = 80): string {
  return String(value ?? "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max);
}
function safeIdeology(value: unknown): Ideology {
  return value === "left" || value === "right" || value === "territorial" ? value : "center";
}
function newCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => alphabet[b % alphabet.length]).join("");
}
function newMessage(sender: string, text: string, kind: ChatMessage["kind"]): ChatMessage {
  return { id: crypto.randomUUID(), sender, text, kind, createdAt: Date.now() };
}
function ideologyValue(ideology: Ideology): number {
  return ideology === "left" ? 0 : ideology === "right" ? 1 : 0.5;
}
function spokespersonMessages(proposal: Proposal, players: Player[]): ChatMessage[] {
  const represented = new Map<string, Ideology>();
  for (const party of AI_PARTIES) represented.set(party.name, party.ideology);
  for (const player of players) if (player.partyName) represented.set(player.partyName, player.ideology);
  return Array.from(represented.entries()).map(([partyName, ideology]) => {
    let stance: "a favor" | "en contra" | "se abstendría";
    let reason: string;
    if (ideology === "territorial" && proposal.orientation === "territorial") {
      stance = "a favor";
      reason = "La propuesta encaja con nuestras prioridades de autogobierno y decisión territorial.";
    } else {
      const distance = Math.abs(ideologyValue(ideology) - ideologyValue(proposal.orientation));
      if (distance <= 0.25) {
        stance = "a favor";
        reason = "La orientación de la propuesta coincide con varias de nuestras prioridades.";
      } else if (distance <= 0.55) {
        stance = "se abstendría";
        reason = "Vemos aspectos positivos, pero necesitamos cambios y más garantías antes de apoyarla.";
      } else {
        stance = "en contra";
        reason = "La propuesta se aleja de nuestras prioridades y creemos que debería modificarse.";
      }
    }
    return newMessage(`Portavoz IA · ${partyName}`, `Sobre «${proposal.title}»: nuestro voto sería ${stance}. ${reason}`, "ai");
  });
}

export class GameHub extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/online/health" && request.method === "GET") {
      return json({ ok: true, service: "La Moncloa Simulator online", maxPlayers: MAX_PLAYERS });
    }
    if (path === "/api/online/rooms" && request.method === "GET") {
      const stored = await this.ctx.storage.list<Room>({ prefix: ROOM_PREFIX });
      const rooms = Array.from(stored.values())
        .filter((room) => room.isPublic && Date.now() - room.updatedAt < 12 * 60 * 60 * 1000)
        .map((room) => ({ code: room.code, players: room.players.filter((p) => p.online).length, maxPlayers: MAX_PLAYERS, createdAt: room.createdAt }))
        .sort((a, b) => b.createdAt - a.createdAt);
      return json({ rooms });
    }
    if (path === "/api/online/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { isPublic?: unknown };
      let code = newCode();
      while (await this.ctx.storage.get<Room>(ROOM_PREFIX + code)) code = newCode();
      const now = Date.now();
      const room: Room = {
        code, isPublic: body.isPublic !== false, createdAt: now, updatedAt: now,
        hostId: null, players: [], messages: [newMessage("Sistema", "Sala creada. ¡Bienvenidos al debate!", "system")], proposal: null,
      };
      await this.ctx.storage.put(ROOM_PREFIX + code, room);
      return json({ room: { code, isPublic: room.isPublic, maxPlayers: MAX_PLAYERS } }, 201);
    }
    if (path === "/api/online/ws" && request.method === "GET") return this.openSocket(request, url);
    if (path.startsWith("/api/online/rooms/") && request.method === "GET") {
      const code = clean(path.split("/").pop(), 8).toUpperCase();
      const room = await this.ctx.storage.get<Room>(ROOM_PREFIX + code);
      if (!room) return json({ error: "No existe esa sala." }, 404);
      return json({ room: this.publicRoom(room) });
    }
    return json({ error: "Ruta online no encontrada." }, 404);
  }

  private publicRoom(room: Room) {
    return { code: room.code, isPublic: room.isPublic, createdAt: room.createdAt, players: room.players.filter((p) => p.online), messages: room.messages.slice(-60), proposal: room.proposal, maxPlayers: MAX_PLAYERS };
  }

  private async openSocket(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "Se necesita una conexión WebSocket." }, 426);
    const code = clean(url.searchParams.get("code"), 8).toUpperCase();
    const room = await this.ctx.storage.get<Room>(ROOM_PREFIX + code);
    if (!room) return json({ error: "La sala no existe o ha caducado." }, 404);
    const playerId = clean(url.searchParams.get("playerId"), 64) || crypto.randomUUID();
    const playerName = clean(url.searchParams.get("name"), 28) || "Jugador";
    const partyName = clean(url.searchParams.get("party"), 42) || "Partido nuevo";
    const ideology = safeIdeology(url.searchParams.get("ideology"));
    const existing = room.players.some((player) => player.id === playerId);
    if (!existing && this.ctx.getWebSockets(`room:${code}`).length >= MAX_PLAYERS) return json({ error: "La sala está completa." }, 409);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`room:${code}`]);
    server.serializeAttachment({ code, playerId });
    room.players = room.players.filter((player) => player.id !== playerId);
    room.players.push({ id: playerId, name: playerName, partyName, ideology, joinedAt: Date.now(), online: true });
    if (!room.hostId) room.hostId = playerId;
    room.updatedAt = Date.now();
    room.messages.push(newMessage("Sistema", `${playerName} ha entrado con ${partyName}.`, "system"));
    room.messages = room.messages.slice(-100);
    await this.ctx.storage.put(ROOM_PREFIX + code, room);
    server.send(JSON.stringify({ type: "welcome", room: this.publicRoom(room), playerId }));
    this.broadcast(code, { type: "room:update", room: this.publicRoom(room) });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as { code?: string; playerId?: string } | null;
    if (!attachment?.code || !attachment.playerId) return;
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (raw.length > 5000) return;
    let data: Record<string, unknown>;
    try { data = JSON.parse(raw) as Record<string, unknown>; }
    catch { ws.send(JSON.stringify({ type: "error", message: "Mensaje no válido." })); return; }
    const key = ROOM_PREFIX + attachment.code;
    const room = await this.ctx.storage.get<Room>(key);
    if (!room) { ws.send(JSON.stringify({ type: "error", message: "La sala ya no existe." })); return; }
    const player = room.players.find((item) => item.id === attachment.playerId);
    if (!player) return;

    if (data.type === "chat") {
      const text = clean(data.text, 500);
      if (!text) return;
      room.messages.push(newMessage(player.name, text, "player"));
    } else if (data.type === "proposal") {
      const proposal: Proposal = {
        title: clean(data.title, 100), description: clean(data.description, 700),
        area: clean(data.area, 40) || "General", orientation: safeIdeology(data.orientation), author: player.partyName,
      };
      if (!proposal.title || !proposal.description) {
        ws.send(JSON.stringify({ type: "error", message: "Escribe un título y una explicación para la propuesta." }));
        return;
      }
      room.proposal = proposal;
      room.messages.push(newMessage("Mesa del Congreso", `${player.partyName} presenta «${proposal.title}»: ${proposal.description}`, "system"));
      room.messages.push(...spokespersonMessages(proposal, room.players));
    } else if (data.type === "party:update") {
      player.partyName = clean(data.partyName, 42) || player.partyName;
      player.ideology = safeIdeology(data.ideology);
    } else {
      return;
    }

    room.updatedAt = Date.now();
    room.messages = room.messages.slice(-100);
    await this.ctx.storage.put(key, room);
    this.broadcast(room.code, { type: "room:update", room: this.publicRoom(room) });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as { code?: string; playerId?: string } | null;
    if (!attachment?.code || !attachment.playerId) return;
    const key = ROOM_PREFIX + attachment.code;
    const room = await this.ctx.storage.get<Room>(key);
    if (!room) return;
    const player = room.players.find((item) => item.id === attachment.playerId);
    if (player) {
      player.online = false;
      room.updatedAt = Date.now();
      room.messages.push(newMessage("Sistema", `${player.name} se ha desconectado.`, "system"));
      await this.ctx.storage.put(key, room);
      this.broadcast(room.code, { type: "room:update", room: this.publicRoom(room) });
    }
  }

  private broadcast(code: string, payload: unknown): void {
    const encoded = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets(`room:${code}`)) {
      try { socket.send(encoded); } catch { /* Ignora conexiones cerradas. */ }
    }
  }
}

import { DurableObject } from "cloudflare:workers";

type Ideology = "left" | "center" | "right" | "territorial";
type Phase = "lobby" | "campaign" | "coalition" | "government" | "voting";
type Vote = "yes" | "no" | "abstain";
type Player = {
  id: string; name: string; partyName: string; ideology: Ideology; joinedAt: number; online: boolean;
  support: number; seats: number; campaignActions: number; budget: number; electionScope: "national" | "regional" | "provincial" | "municipal";
};
type ChatMessage = { id: string; sender: string; text: string; kind: "player" | "system" | "ai"; createdAt: number };
type Proposal = { title: string; description: string; area: string; orientation: Ideology; author: string };
type CoalitionOffer = { id: string; fromId: string; toId: string; terms: string; status: "pending" | "accepted" | "rejected"; createdAt: number };
type VoteResult = {
  title: string; yes: number; no: number; abstain: number; total: number; passed: boolean;
  votes: Array<{ playerId: string; partyName: string; vote: Vote; seats: number }>;
};
type GameState = {
  phase: Phase; electionNumber: number; seatsTotal: number; electionScope: Player["electionScope"] | null; activePlayerId: string | null; coalitionIds: string[];
  coalitionActions: Record<string, boolean>;
  governmentIds: string[]; governmentFormed: boolean; offers: CoalitionOffer[];
  currentBill: (Proposal & { id: string; authorId: string; votes: Record<string, Vote> }) | null;
  lastResult: VoteResult | null; history: VoteResult[];
  lastElection: Array<{ id: string; partyName: string; support: number; seats: number }> | null;
};
type Room = {
  code: string; isPublic: boolean; createdAt: number; updatedAt: number; hostId: string | null;
  players: Player[]; messages: ChatMessage[]; proposal: Proposal | null; game: GameState;
  sharedStarted?: boolean; sharedGameState?: Record<string, unknown> | null; stateRevision?: number;
};

const MAX_PLAYERS = 8;
const ROOM_PREFIX = "room:";
const ACTIONS_PER_PLAYER = 2;
const GAINS: Record<string, number> = { rally: 4, canvass: 2, debate: 3, program: 3 };
const AI_PARTIES: Array<{ name: string; ideology: Ideology }> = [
  { name: "PSOE", ideology: "left" }, { name: "PP", ideology: "right" }, { name: "Vox", ideology: "right" },
  { name: "Sumar", ideology: "left" }, { name: "Podemos", ideology: "left" }, { name: "ERC", ideology: "left" },
  { name: "Junts", ideology: "territorial" }, { name: "EH Bildu", ideology: "left" }, { name: "PNV", ideology: "territorial" },
  { name: "BNG", ideology: "left" }, { name: "Coalición Canaria", ideology: "territorial" },
  { name: "UPN", ideology: "right" }, { name: "Compromís", ideology: "left" },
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
function safeScope(value: unknown): Player["electionScope"] { return value === "regional" || value === "provincial" || value === "municipal" ? value : "national"; }
const CAMPAIGN_COST: Record<string, number> = { rally: 5, canvass: 2, debate: 3, program: 3 };
function code6(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), b => alphabet[b % alphabet.length]).join("");
}
function message(sender: string, text: string, kind: ChatMessage["kind"]): ChatMessage {
  return { id: crypto.randomUUID(), sender, text, kind, createdAt: Date.now() };
}
function blankGame(): GameState {
  return { phase: "lobby", electionNumber: 0, seatsTotal: 350, electionScope: null, activePlayerId: null, coalitionIds: [], coalitionActions: {}, governmentIds: [],
    governmentFormed: false, offers: [], currentBill: null, lastResult: null, history: [], lastElection: null };
}
function ideologicalPosition(value: Ideology): number {
  return value === "left" ? 0 : value === "right" ? 1 : 0.5;
}
function spokespersonMessages(proposal: Proposal, players: Player[]): ChatMessage[] {
  const represented = new Map<string, Ideology>();
  for (const p of AI_PARTIES) represented.set(p.name, p.ideology);
  for (const p of players) represented.set(p.partyName, p.ideology);
  return Array.from(represented.entries()).map(([name, ideology]) => {
    let stance: string, reason: string;
    if (ideology === "territorial" && proposal.orientation === "territorial") {
      stance = "a favor"; reason = "La propuesta encaja con nuestras prioridades de autogobierno y decisión territorial.";
    } else {
      const distance = Math.abs(ideologicalPosition(ideology) - ideologicalPosition(proposal.orientation));
      if (distance <= 0.25) { stance = "a favor"; reason = "La orientación coincide con varias de nuestras prioridades."; }
      else if (distance <= 0.55) { stance = "se abstendría"; reason = "Vemos aspectos positivos, pero necesitamos cambios y más garantías."; }
      else { stance = "en contra"; reason = "La propuesta se aleja de nuestras prioridades y creemos que debería modificarse."; }
    }
    return message("Portavoz IA · " + name, "Sobre «" + proposal.title + "»: nuestro voto sería " + stance + ". " + reason, "ai");
  });
}
function allocateSeats(players: Player[], totalSeats = 350): void {
  if (!players.length) return;
  const totalSupport = players.reduce((sum, p) => sum + Math.max(1, p.support), 0);
  const rows = players.map(player => {
    const exact = totalSeats * Math.max(1, player.support) / totalSupport;
    return { player, seats: Math.floor(exact), fraction: exact - Math.floor(exact) };
  });
  let remaining = totalSeats - rows.reduce((sum, row) => sum + row.seats, 0);
  rows.sort((a, b) => b.fraction - a.fraction);
  for (let i = 0; i < remaining; i++) rows[i % rows.length].seats += 1;
  for (const row of rows) row.player.seats = row.seats;
}
function seatsFor(room: Room, ids: string[]): number {
  return room.players.filter(p => ids.includes(p.id)).reduce((sum, p) => sum + p.seats, 0);
}
function advanceCoalitionTurn(room: Room): void {
  const game = room.game;
  const next = room.players.find(p => !game.coalitionActions[p.id]);
  if (next) game.activePlayerId = next.id;
  else {
    game.coalitionActions = {};
    game.activePlayerId = room.players[0]?.id ?? null;
    room.messages.push(message("Sistema", "Comienza una nueva ronda de negociación. Cada partido dispone de otro turno.", "system"));
  }
}
function nextGovernmentPlayer(room: Room, afterId: string): string | null {
  const ids = room.game.governmentIds;
  if (!ids.length) return null;
  const index = ids.indexOf(afterId);
  return ids[(index < 0 ? 0 : index + 1) % ids.length] ?? ids[0] ?? null;
}

export class GameHub extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/online/health" && request.method === "GET") return json({ ok: true, service: "La Moncloa Simulator online", maxPlayers: MAX_PLAYERS });
    if (path === "/api/online/rooms" && request.method === "GET") {
      const stored = await this.ctx.storage.list<Room>({ prefix: ROOM_PREFIX });
      const rooms = Array.from(stored.values())
        .filter(room => room.isPublic && Date.now() - room.updatedAt < 12 * 60 * 60 * 1000)
        .map(room => ({ code: room.code, players: room.players.filter(p => p.online).length, maxPlayers: MAX_PLAYERS, phase: room.game.phase, createdAt: room.createdAt }))
        .sort((a, b) => b.createdAt - a.createdAt);
      return json({ rooms });
    }
    if (path === "/api/online/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { isPublic?: unknown };
      let code = code6();
      while (await this.ctx.storage.get<Room>(ROOM_PREFIX + code)) code = code6();
      const now = Date.now();
      const room: Room = {
        code, isPublic: body.isPublic !== false, createdAt: now, updatedAt: now, hostId: null, players: [],
        messages: [message("Sistema", "Sala creada. ¡Bienvenidos al debate!", "system")], proposal: null, game: blankGame(),
        sharedStarted: false, sharedGameState: null, stateRevision: 0,
      };
      await this.ctx.storage.put(ROOM_PREFIX + code, room);
      return json({ room: { code, isPublic: room.isPublic, maxPlayers: MAX_PLAYERS } }, 201);
    }
    if (path === "/api/online/ws" && request.method === "GET") return this.openSocket(request, url);
    if (path.startsWith("/api/online/rooms/") && request.method === "GET") {
      const code = clean(path.split("/").pop(), 8).toUpperCase();
      const room = await this.ctx.storage.get<Room>(ROOM_PREFIX + code);
      return room ? json({ room: this.publicRoom(room) }) : json({ error: "No existe esa sala." }, 404);
    }
    return json({ error: "Ruta online no encontrada." }, 404);
  }

  private publicRoom(room: Room) {
    return { code: room.code, isPublic: room.isPublic, createdAt: room.createdAt, updatedAt: room.updatedAt,
      hostId: room.hostId, players: room.players, messages: room.messages.slice(-150), proposal: room.proposal,
      game: room.game, maxPlayers: MAX_PLAYERS, sharedStarted: room.sharedStarted ?? false,
      sharedGameState: room.sharedGameState ?? null, stateRevision: room.stateRevision ?? 0 };
  }
  private error(ws: WebSocket, text: string) { ws.send(JSON.stringify({ type: "error", message: text })); }

  private async openSocket(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "Se necesita una conexión WebSocket." }, 426);
    const code = clean(url.searchParams.get("code"), 8).toUpperCase();
    const room = await this.ctx.storage.get<Room>(ROOM_PREFIX + code);
    if (!room) return json({ error: "La sala no existe o ha caducado." }, 404);
    const playerId = clean(url.searchParams.get("playerId"), 64) || crypto.randomUUID();
    const playerName = clean(url.searchParams.get("name"), 28) || "Jugador";
    const partyName = clean(url.searchParams.get("party"), 42) || "Partido nuevo";
    const ideology = safeIdeology(url.searchParams.get("ideology"));
    const electionScope = safeScope(url.searchParams.get("scope"));
    const old = room.players.find(p => p.id === playerId);
    if (!old && room.game.phase !== "lobby") return json({ error: "La partida ya ha empezado. Solo pueden reconectarse sus participantes." }, 403);
    if (!old && room.players.length >= MAX_PLAYERS) return json({ error: "La sala está completa." }, 409);

    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    this.ctx.acceptWebSocket(server, ["room:" + code]);
    server.serializeAttachment({ code, playerId });
    const player: Player = old
      ? { ...old, name: playerName, partyName, ideology, electionScope, budget: old.budget ?? 25, online: true }
      : { id: playerId, name: playerName, partyName, ideology, electionScope, joinedAt: Date.now(), online: true, support: 8, seats: 0, campaignActions: 0, budget: 25 };
    if (old) {
      const oldIndex = room.players.findIndex(p => p.id === playerId);
      if (oldIndex >= 0) room.players[oldIndex] = player;
      else room.players.push(player);
    } else {
      room.players.push(player);
    }
    if (!room.hostId) room.hostId = playerId;
    room.updatedAt = Date.now();
    room.messages.push(message("Sistema", playerName + " ha entrado con " + partyName + ".", "system"));
    await this.ctx.storage.put(ROOM_PREFIX + code, room);
    server.send(JSON.stringify({ type: "welcome", room: this.publicRoom(room), playerId }));
    this.broadcast(code, { type: "room:update", room: this.publicRoom(room) });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as { code?: string; playerId?: string } | null;
    if (!attachment?.code || !attachment.playerId) return;
    const raw = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
    if (raw.length > 500000) return;
    let data: Record<string, unknown>;
    try { data = JSON.parse(raw) as Record<string, unknown>; } catch { this.error(ws, "Mensaje no válido."); return; }

    const key = ROOM_PREFIX + attachment.code;
    const room = await this.ctx.storage.get<Room>(key);
    if (!room) { this.error(ws, "La sala ya no existe."); return; }
    const player = room.players.find(p => p.id === attachment.playerId);
    if (!player) return;
    const game = room.game;

    if (data.type === "game:start-original") {
      if (player.id !== room.hostId) { this.error(ws, "Solo el anfitrión puede iniciar la partida."); return; }
      if (room.sharedStarted) { this.error(ws, "La partida original ya está iniciada."); return; }
      if (room.players.length < 2) { this.error(ws, "Necesitáis al menos dos jugadores."); return; }
      const state = data.state as Record<string, unknown> | undefined;
      const multiplayer = state?.multiplayer as { enabled?: unknown; players?: Array<{ id?: unknown }> } | undefined;
      const statePlayers = multiplayer?.players;
      if (!state || multiplayer?.enabled !== true || !Array.isArray(statePlayers) || statePlayers.length !== room.players.length) {
        this.error(ws, "No se ha podido validar la configuración de la partida original."); return;
      }
      if (statePlayers.some((p, i) => p?.id !== room.players[i]?.id)) {
        this.error(ws, "Los partidos de la partida no coinciden con los jugadores de la sala."); return;
      }
      const encodedState = JSON.stringify(state);
      if (encodedState.length > 400000) { this.error(ws, "La partida ocupa demasiado espacio para sincronizarse."); return; }
      room.sharedStarted = true;
      room.sharedGameState = state;
      room.stateRevision = 1;
      game.phase = "campaign";
      game.activePlayerId = room.players[0]?.id ?? null;
      room.messages.push(message("Sistema", "¡Ha comenzado la partida original! El mapa, las elecciones, el Congreso, el Gobierno y los eventos se comparten entre todos.", "system"));
    } else if (data.type === "game:shared-state") {
      if (!room.sharedStarted || !room.sharedGameState) { this.error(ws, "La partida original todavía no ha comenzado."); return; }
      const state = data.state as Record<string, unknown> | undefined;
      if (!state || typeof state !== "object") { this.error(ws, "El estado de la partida no es válido."); return; }
      const encodedState = JSON.stringify(state);
      if (encodedState.length > 400000) { this.error(ws, "La partida ocupa demasiado espacio para sincronizarse."); return; }
      const expectedRevision = Number(data.revision);
      if (!Number.isInteger(expectedRevision) || expectedRevision !== (room.stateRevision ?? 0)) {
        ws.send(JSON.stringify({ type: "shared-state:conflict", room: this.publicRoom(room) }));
        return;
      }
      const currentState = room.sharedGameState as { multiplayer?: { players?: Array<{ id?: unknown }>; activeIndex?: unknown; leaderIndex?: unknown } };
      const currentPlayers = currentState.multiplayer?.players ?? [];
      const activeIndex = Number(currentState.multiplayer?.activeIndex ?? currentState.multiplayer?.leaderIndex ?? 0);
      const activePlayerId = currentPlayers[activeIndex]?.id;
      if (activePlayerId !== player.id) { this.error(ws, "No es tu turno para modificar la partida compartida."); return; }
      const nextMultiplayer = (state as { multiplayer?: { enabled?: unknown; players?: Array<{ id?: unknown }> } }).multiplayer;
      if (nextMultiplayer?.enabled !== true || !Array.isArray(nextMultiplayer.players) ||
          nextMultiplayer.players.length !== room.players.length ||
          nextMultiplayer.players.some((p, i) => p?.id !== room.players[i]?.id)) {
        this.error(ws, "No se pueden cambiar los participantes de una partida iniciada."); return;
      }
      room.sharedGameState = state;
      room.stateRevision = (room.stateRevision ?? 0) + 1;
      const phase = String(state.phase ?? "");
      game.phase = phase === "campaign" ? "campaign" : phase === "government" ? "government" :
        phase === "investiture" || phase === "results" ? "coalition" : phase === "creation" ? "lobby" : "government";
    } else if (data.type === "chat") {
      const text = clean(data.text, 500);
      if (!text) return;
      room.messages.push(message(player.name, text, "player"));
    } else if (data.type === "proposal") {
      const proposal: Proposal = { title: clean(data.title, 100), description: clean(data.description, 700),
        area: clean(data.area, 40) || "General", orientation: safeIdeology(data.orientation), author: player.partyName };
      if (!proposal.title || !proposal.description) { this.error(ws, "Escribe un título y una explicación."); return; }
      room.proposal = proposal;
      room.messages.push(message("Mesa del Congreso", player.partyName + " presenta «" + proposal.title + "»: " + proposal.description, "system"));
      room.messages.push(...spokespersonMessages(proposal, room.players));
    } else if (data.type === "game:start-campaign") {
      if (player.id !== room.hostId) { this.error(ws, "Solo el anfitrión puede iniciar la partida."); return; }
      if (game.phase !== "lobby" && game.phase !== "government") { this.error(ws, "No se puede iniciar una campaña en esta fase."); return; }
      if (room.players.length < 2) { this.error(ws, "Necesitáis al menos dos partidos para comenzar."); return; }
      game.electionScope = room.players[0].electionScope;
      game.seatsTotal = game.electionScope === "regional" ? 75 : game.electionScope === "provincial" ? 25 : game.electionScope === "municipal" ? 21 : 350;
      game.phase = "campaign"; game.electionNumber += 1; game.activePlayerId = room.players[0].id;
      game.coalitionIds = []; game.coalitionActions = {}; game.governmentIds = []; game.governmentFormed = false; game.offers = [];
      game.currentBill = null; game.lastResult = null;
      for (const p of room.players) p.campaignActions = 0;
      room.messages.push(message("Sistema", "Empieza la campaña electoral. Cada partido dispone de dos acciones y solo puede actuar cuando llega su turno.", "system"));
    } else if (data.type === "game:campaign-action") {
      if (game.phase !== "campaign") { this.error(ws, "La campaña no está abierta."); return; }
      if (game.activePlayerId !== player.id) { this.error(ws, "No es tu turno. Espera al siguiente partido."); return; }
      if (player.campaignActions >= ACTIONS_PER_PLAYER) { this.error(ws, "Ya has usado tus dos acciones."); return; }
      const action = clean(data.action, 20), gain = GAINS[action], cost = CAMPAIGN_COST[action];
      if (!gain || cost === undefined) { this.error(ws, "Acción de campaña no válida."); return; }
      if (player.budget < cost) { this.error(ws, "No tienes presupuesto suficiente para esa acción."); return; }
      player.budget -= cost;
      player.support = Math.min(60, player.support + gain);
      player.campaignActions += 1;
      room.messages.push(message("Sistema", player.partyName + " realiza " + action + ", gana " + gain + " puntos de apoyo y gasta " + cost + " M€ (presupuesto restante: " + player.budget + " M€).", "system"));
      if (player.campaignActions >= ACTIONS_PER_PLAYER) {
        const next = room.players.find(p => p.campaignActions < ACTIONS_PER_PLAYER);
        if (next) {
          game.activePlayerId = next.id;
          room.messages.push(message("Sistema", "Ahora es el turno de " + next.partyName + ".", "system"));
        } else {
          allocateSeats(room.players, game.seatsTotal);
          game.lastElection = room.players.map(p => ({ id: p.id, partyName: p.partyName, support: p.support, seats: p.seats }));
          game.phase = "coalition"; game.activePlayerId = room.players[0]?.id ?? null; game.coalitionIds = []; game.coalitionActions = {}; game.governmentIds = [];
          game.governmentFormed = false; game.offers = [];
          room.messages.push(message("Sistema", "Recuento terminado: " + game.lastElection.map(p => p.partyName + ": " + p.seats + " escaños").join(" · ") + ". Elección " + game.electionScope + ": " + game.seatsTotal + " escaños; mayoría de " + Math.ceil(game.seatsTotal / 2) + ". Negociad para formar Gobierno.", "system"));
        }
      }
    } else if (data.type === "game:coalition-offer") {
      if (game.phase !== "coalition") { this.error(ws, "Las coaliciones se negocian después de las elecciones."); return; }
      if (game.activePlayerId !== player.id) { this.error(ws, "No es tu turno de negociación. Espera al siguiente partido."); return; }
      const toId = clean(data.toId, 64), target = room.players.find(p => p.id === toId);
      if (!target || target.id === player.id) { this.error(ws, "Elige otro partido de la sala."); return; }
      if (game.offers.some(o => o.status === "pending" && o.fromId === player.id && o.toId === toId)) { this.error(ws, "Ya tienes una oferta pendiente para ese partido."); return; }
      const terms = clean(data.terms, 500);
      if (!terms) { this.error(ws, "Explica qué reforma o compromiso propones."); return; }
      game.offers.push({ id: crypto.randomUUID(), fromId: player.id, toId, terms, status: "pending", createdAt: Date.now() });
      game.coalitionActions[player.id] = true;
      room.messages.push(message("Mesa de negociación", player.partyName + " propone a " + target.partyName + " un pacto: «" + terms + "».", "system"));
      advanceCoalitionTurn(room);
    } else if (data.type === "game:coalition-response") {
      if (game.phase !== "coalition") { this.error(ws, "La negociación está cerrada."); return; }
      if (game.activePlayerId !== player.id) { this.error(ws, "Responde cuando llegue tu turno de negociación."); return; }
      const offer = game.offers.find(o => o.id === clean(data.offerId, 64) && o.toId === player.id && o.status === "pending");
      if (!offer) { this.error(ws, "No tienes esa propuesta pendiente."); return; }
      const sender = room.players.find(p => p.id === offer.fromId);
      offer.status = data.accept === true ? "accepted" : "rejected";
      game.coalitionActions[player.id] = true;
      if (offer.status === "accepted") {
        game.coalitionIds = Array.from(new Set([...game.coalitionIds, offer.fromId, player.id]));
        const total = seatsFor(room, game.coalitionIds);
        room.messages.push(message("Mesa de negociación", player.partyName + " acepta el pacto de " + (sender?.partyName || "otro partido") + ": «" + offer.terms + "». La coalición suma " + total + " escaños.", "system"));
        if (total >= Math.ceil(game.seatsTotal / 2)) {
          game.governmentIds = [...game.coalitionIds]; game.governmentFormed = true; game.phase = "government"; game.activePlayerId = game.governmentIds[0] ?? null;
          game.coalitionActions = {};
          room.messages.push(message("Sistema", "¡Mayoría conseguida! Se forma un Gobierno de coalición con " + total + " escaños. La primera formación del Gobierno tiene el turno para presentar una ley.", "system"));
        }
      } else {
        room.messages.push(message("Mesa de negociación", player.partyName + " rechaza el pacto propuesto por " + (sender?.partyName || "otro partido") + ".", "system"));
      }
      if (game.phase === "coalition") advanceCoalitionTurn(room);
    } else if (data.type === "game:coalition-pass") {
      if (game.phase !== "coalition" || game.activePlayerId !== player.id) { this.error(ws, "No es tu turno para pasar la negociación."); return; }
      game.coalitionActions[player.id] = true;
      room.messages.push(message("Mesa de negociación", player.partyName + " pasa su turno de negociación.", "system"));
      advanceCoalitionTurn(room);
    } else if (data.type === "game:law-propose") {
      if (game.phase !== "government" || !game.governmentFormed || !game.governmentIds.includes(player.id)) { this.error(ws, "Solo los partidos del Gobierno pueden presentar leyes."); return; }
      if (game.activePlayerId !== player.id) { this.error(ws, "No es tu turno para presentar una ley. Espera al siguiente socio del Gobierno."); return; }
      if (game.currentBill) { this.error(ws, "Ya hay una votación abierta."); return; }
      const title = clean(data.title, 100), description = clean(data.description, 700);
      if (!title || !description) { this.error(ws, "Escribe el título y la explicación de la ley."); return; }
      game.currentBill = { id: crypto.randomUUID(), authorId: player.id, title, description, area: clean(data.area, 40) || "General",
        orientation: safeIdeology(data.orientation), author: player.partyName, votes: {} };
      game.phase = "voting"; game.activePlayerId = room.players[0].id;
      const p: Proposal = { title, description, area: game.currentBill.area, orientation: game.currentBill.orientation, author: player.partyName };
      room.messages.push(message("Congreso", player.partyName + " presenta «" + title + "»: " + description, "system"));
      room.messages.push(...spokespersonMessages(p, room.players));
    } else if (data.type === "game:law-vote") {
      if (game.phase !== "voting" || !game.currentBill) { this.error(ws, "No hay una ley en votación."); return; }
      if (game.activePlayerId !== player.id) { this.error(ws, "No es tu turno de votar. Espera al partido que está votando."); return; }
      if (game.currentBill.votes[player.id]) { this.error(ws, "Tu partido ya ha votado esta ley."); return; }
      const vote = data.vote;
      if (vote !== "yes" && vote !== "no" && vote !== "abstain") { this.error(ws, "Voto no válido."); return; }
      game.currentBill.votes[player.id] = vote;
      room.messages.push(message("Congreso", player.partyName + " ha votado " + (vote === "yes" ? "a favor" : vote === "no" ? "en contra" : "abstención") + ".", "system"));
      const remaining = room.players.find(p => !game.currentBill?.votes[p.id]);
      if (remaining) {
        game.activePlayerId = remaining.id;
        room.messages.push(message("Congreso", "Ahora le toca votar a " + remaining.partyName + ".", "system"));
      } else {
        const votes = room.players.map(p => ({ playerId: p.id, partyName: p.partyName, vote: game.currentBill?.votes[p.id] as Vote, seats: p.seats }));
        const yes = votes.filter(v => v.vote === "yes").reduce((n, v) => n + v.seats, 0);
        const no = votes.filter(v => v.vote === "no").reduce((n, v) => n + v.seats, 0);
        const abstain = votes.filter(v => v.vote === "abstain").reduce((n, v) => n + v.seats, 0);
        const passed = yes >= Math.ceil(game.seatsTotal / 2);
        game.lastResult = { title: game.currentBill.title, yes, no, abstain, total: yes + no + abstain, passed, votes };
        game.history.push(game.lastResult);
        room.messages.push(message("Congreso", "Resultado de «" + game.currentBill.title + "»: " + (passed ? "APROBADA" : "RECHAZADA") + " · " + yes + " a favor · " + no + " en contra · " + abstain + " abstenciones. Se necesitan " + Math.ceil(game.seatsTotal / 2) + " de " + game.seatsTotal + ".", "system"));
        const nextGovernment = nextGovernmentPlayer(room, game.currentBill.authorId);
        game.currentBill = null; game.phase = "government"; game.activePlayerId = nextGovernment;
        if (nextGovernment) room.messages.push(message("Sistema", "Ahora le toca presentar la siguiente propuesta a " + (room.players.find(p => p.id === nextGovernment)?.partyName || "el siguiente socio de Gobierno") + ".", "system"));
      }
    } else if (data.type === "game:new-election") {
      if (player.id !== room.hostId || (game.phase !== "government" && game.phase !== "coalition")) { this.error(ws, "Solo el anfitrión puede convocar elecciones desde el Gobierno o si no se forma una mayoría."); return; }
      game.phase = "campaign"; game.electionNumber += 1; game.activePlayerId = room.players[0].id;
      game.coalitionIds = []; game.coalitionActions = {}; game.governmentIds = []; game.governmentFormed = false; game.offers = []; game.currentBill = null; game.lastResult = null;
      for (const p of room.players) p.campaignActions = 0;
      room.messages.push(message("Sistema", "Se convocan nuevas elecciones. Comienza otra campaña.", "system"));
    } else {
      return;
    }

    room.updatedAt = Date.now();
    room.messages = room.messages.slice(-150);
    await this.ctx.storage.put(key, room);
    this.broadcast(room.code, { type: "room:update", room: this.publicRoom(room) });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as { code?: string; playerId?: string } | null;
    if (!attachment?.code || !attachment.playerId) return;
    const key = ROOM_PREFIX + attachment.code;
    const room = await this.ctx.storage.get<Room>(key);
    if (!room) return;
    const player = room.players.find(p => p.id === attachment.playerId);
    if (player) {
      player.online = false; room.updatedAt = Date.now();
      room.messages.push(message("Sistema", player.name + " se ha desconectado.", "system"));
      await this.ctx.storage.put(key, room);
      this.broadcast(room.code, { type: "room:update", room: this.publicRoom(room) });
    }
  }
  private broadcast(code: string, payload: unknown): void {
    const encoded = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets("room:" + code)) {
      try { socket.send(encoded); } catch { /* Ignora conexiones cerradas. */ }
    }
  }
}

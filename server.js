const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: true, // reflect the request origin (dev server, LAN IPs, tunnels)
    methods: ['GET', 'POST'],
  },
});

app.use(cors());

// Serve the built React app so the whole game (page + websocket) lives on
// this one port — run `npm run build` in client/ to create/update it
const buildDir = path.join(__dirname, '..', 'client', 'build');
app.use(express.static(buildDir));
app.get('*', (req, res, next) => {
  res.sendFile(path.join(buildDir, 'index.html'), (err) => {
    if (err) next(); // no build yet: fall through instead of crashing
  });
});

// rooms[code] = {
//   players: { [sessionId]: { nickname, socketId, connected, ready, moves } },
//   firstPlayerId: sessionId of the lobby leader,
//   spawns: last spawn layout sent by the leader,
//   props: { [sessionId]: [numericId, 'R'|'L', 'B'|'T', 'A'|'D'] },
//   started: whether a game is in progress,
// }
const rooms = {};

const DISCONNECT_GRACE_MS = 60000; // how long a player can be gone before losing their slot
const MAX_PLAYERS = 6; // lobby size cap
// No 0/O/1/I to keep codes easy to read out loud
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const generateRoomCode = () => {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms[code]);
  return code;
};

// Fisher-Yates shuffle, in place
const shuffle = (arr) => {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

const createRoom = (code) => {
  rooms[code] = { players: {}, firstPlayerId: null, spawns: null, topSpawns: null, props: {}, started: false, password: null, creatorSessionId: null };
  return rooms[code];
};

const buildPlayerList = (room) =>
  Object.entries(room.players).map(([id, p]) => ({
    id,
    nickname: p.nickname,
    ready: !!p.ready,
    connected: p.connected,
    dead: !!p.dead,
    // In-game numeric id, known once the game starts
    number: room.props[id] && typeof room.props[id][0] === 'number' ? room.props[id][0] : null,
    // Cowboy skin assigned at join (random unused, 0-5)
    skin: typeof p.skin === 'number' ? p.skin : null,
    // Wins in this room (persists across "Play again"s)
    wins: p.wins || 0,
  }));

// Connection happenings (join/leave/kick/...) shown in the clients' event log
const emitRoomEvent = (code, detail) => io.to(code).emit('roomEvent', detail);

// Last cowboy standing takes the win for the room scoreboard
const awardWinIfDecided = (room) => {
  const alive = Object.values(room.players).filter((p) => !p.dead);
  if (alive.length === 1) {
    alive[0].wins = (alive[0].wins || 0) + 1;
  }
};

// Remove a player from a room, reassigning the leader role if needed
const removePlayer = (code, sessionId) => {
  const room = rooms[code];
  if (!room || !room.players[sessionId]) return;
  const wasAlive = !room.players[sessionId].dead;
  const props = room.props[sessionId];
  delete room.players[sessionId];
  delete room.props[sessionId];
  if (Object.keys(room.players).length === 0) {
    delete rooms[code];
    console.log(`Room ${code} closed`);
    return;
  }
  // Mid-game leaver: strike their cowboy from the stored board and tell
  // clients to clean it off their train too
  if (room.started && props && typeof props[0] === 'number') {
    const numericId = props[0];
    const strip = (rows) => (Array.isArray(rows) ? rows.map((p) => (Array.isArray(p) ? p.filter((id) => id !== numericId) : p)) : rows);
    room.spawns = strip(room.spawns);
    room.topSpawns = strip(room.topSpawns);
    io.to(code).emit('playerLeftGame', { numericId });
    // Their departure can decide the game
    if (wasAlive) {
      awardWinIfDecided(room);
    }
  }
  if (room.firstPlayerId === sessionId) {
    room.firstPlayerId = Object.keys(room.players)[0];
    const newFirst = room.players[room.firstPlayerId];
    console.log(`${newFirst.nickname} is the new leader of ${code}`);
    if (newFirst.socketId) {
      io.to(newFirst.socketId).emit('firstPlayer', true);
    }
  }
  broadcastRoomState(code);
};

const buildMoves = (room) => {
  const moves = {};
  Object.entries(room.players).forEach(([id, p]) => {
    moves[id] = p.moves || [];
  });
  return moves;
};

const broadcastRoomState = (code) => {
  const room = rooms[code];
  if (!room) return;
  io.to(code).emit('updatePlayerCount', Object.keys(room.players).length);
  io.to(code).emit('updatePlayerList', buildPlayerList(room));
};

io.on('connection', (socket) => {
  // Persistent id sent by the client so the same person keeps their slot across reconnects
  const sessionId = socket.handshake.auth && socket.handshake.auth.sessionId
    ? socket.handshake.auth.sessionId
    : socket.id;
  let joinedRoomId = null;

  console.log('A user connected:', socket.id, '(session:', sessionId + ')');

  socket.on('createRoom', ({ nickname, password }, ack) => {
    const code = generateRoomCode();
    const room = createRoom(code);
    // Optional private lobby: joiners must present this password; the
    // creator is exempt (they join right after creating, password-less)
    room.password = typeof password === 'string' && password.trim() ? password.trim() : null;
    room.creatorSessionId = sessionId;
    console.log(`${nickname} created room ${code}${room.password ? ' (password-protected)' : ''}`);
    if (typeof ack === 'function') ack(code);
  });

  socket.on('joinRoom', ({ roomId, nickname, hasState, password }) => {
    if (!roomId) return;
    const code = String(roomId).toUpperCase();
    const room = rooms[code];
    // Unknown code (typo'd URL, stale link, or server restart): bounce the
    // client back to the menu instead of conjuring an empty room
    if (!room) {
      socket.emit('lobbyNotFound');
      return;
    }
    const existing = room.players[sessionId];

    // New players can't enter a game that is already running
    if (!existing && room.started) {
      socket.emit('joinError', 'This game has already started. Ask for a new invite once it ends.');
      return;
    }

    // Full lobby (rejoining players keep their slot and don't count as new)
    if (!existing && Object.keys(room.players).length >= MAX_PLAYERS) {
      socket.emit('joinError', `This lobby is full (max ${MAX_PLAYERS} players).`);
      return;
    }

    // Password-protected lobby: new joiners must present the password;
    // the creator and returning players are exempt. The flag tells the
    // client whether an actual attempt was wrong (vs none supplied yet)
    if (!existing && room.password && sessionId !== room.creatorSessionId) {
      const supplied = typeof password === 'string' ? password.trim() : '';
      if (supplied !== room.password) {
        socket.emit('passwordRequired', supplied !== '');
        return;
      }
    }

    joinedRoomId = code;
    socket.join(code);

    if (existing) {
      // Rejoin after a refresh/disconnect: re-associate the new socket
      const wasDisconnected = !existing.connected;
      const oldName = existing.nickname;
      existing.socketId = socket.id;
      existing.connected = true;
      if (nickname) existing.nickname = nickname;
      console.log(`${existing.nickname} rejoined room ${code}`);
      socket.emit('message', `Welcome back ${existing.nickname}!`);
      if (wasDisconnected) {
        emitRoomEvent(code, { type: 'reconnected', nickname: existing.nickname });
      } else if (nickname && oldName !== nickname) {
        emitRoomEvent(code, { type: 'renamed', nickname: oldName, to: nickname });
      }
      // Restore game state only when the client lost it (fresh page load);
      // a transient reconnect keeps its local game running untouched
      if (room.started && !hasState) {
        socket.emit('setSpawns', room.spawns);
        if (room.topSpawns) socket.emit('setTopSpawns', room.topSpawns);
        socket.emit('setPlayerDirections', room.props);
      }
    } else {
      // Hand out a random skin nobody in the room is wearing (6 skins, max 5 players)
      const usedSkins = new Set(Object.values(room.players).map((p) => p.skin));
      const freeSkins = [0, 1, 2, 3, 4, 5].filter((s) => !usedSkins.has(s));
      const skin = freeSkins[Math.floor(Math.random() * freeSkins.length)];
      room.players[sessionId] = { nickname, socketId: socket.id, connected: true, ready: false, moves: [], skin };
      console.log(`${nickname} joined room ${code}`);
      io.to(code).emit('message', `${nickname} joined the room`);
      socket.emit('message', `Welcome ${nickname}! You joined room ${code}`);
      emitRoomEvent(code, { type: 'joined', nickname });
    }

    if (!room.firstPlayerId) {
      room.firstPlayerId = sessionId;
    }
    socket.emit('firstPlayer', room.firstPlayerId === sessionId);
    broadcastRoomState(code);
  });

  socket.on('leaveRoom', () => {
    const code = joinedRoomId;
    if (!code) return;
    const room = rooms[code];
    const player = room && room.players[sessionId];
    socket.leave(code);
    joinedRoomId = null;
    if (player) {
      console.log(`${player.nickname} left room ${code}`);
      io.to(code).emit('message', `${player.nickname} left the room`);
      emitRoomEvent(code, { type: 'left', nickname: player.nickname });
    }
    removePlayer(code, sessionId);
  });

  socket.on('kickPlayer', (targetId) => {
    const code = joinedRoomId;
    const room = rooms[code];
    // Only the lobby leader can kick, and not themselves
    if (!room || room.firstPlayerId !== sessionId || targetId === sessionId) return;
    const target = room.players[targetId];
    if (!target) return;
    console.log(`${target.nickname} was kicked from ${code}`);
    if (target.socketId) {
      io.to(target.socketId).emit('kicked');
      const targetSocket = io.sockets.sockets.get(target.socketId);
      if (targetSocket) targetSocket.leave(code);
    }
    io.to(code).emit('message', `${target.nickname} was kicked from the room`);
    emitRoomEvent(code, { type: 'kicked', nickname: target.nickname });
    removePlayer(code, targetId);
  });

  socket.on('getPlayerList', () => {
    const room = rooms[joinedRoomId];
    if (room) {
      socket.emit('updatePlayerList', buildPlayerList(room));
    }
  });

  socket.on('lockInMoves', (moves) => {
    const room = rooms[joinedRoomId];
    if (!room || !room.players[sessionId]) return;
    const player = room.players[sessionId];
    player.moves = moves;
    player.ready = true;
    io.to(joinedRoomId).emit('updatePlayers', buildMoves(room));
    io.to(joinedRoomId).emit('updatePlayerList', buildPlayerList(room));

    // Dead players don't take part in rounds anymore
    const activePlayers = Object.values(room.players).filter((p) => p.connected && !p.dead);
    const readyCount = activePlayers.filter((p) => p.ready).length;
    console.log(`${readyCount} out of ${activePlayers.length} are ready in ${joinedRoomId}!`);
    if (activePlayers.length > 0 && readyCount === activePlayers.length) {
      console.log(`All players in ${joinedRoomId} are ready!`);
      io.to(joinedRoomId).emit('StartRound', buildMoves(room));
      // Reset ready states for the next round
      Object.values(room.players).forEach((p) => {
        p.ready = false;
      });
      io.to(joinedRoomId).emit('updatePlayerList', buildPlayerList(room));
    }
  });

  // Clients report the board state after each round so refreshers/rejoiners
  // restore current positions; every client simulates the same game, so the
  // duplicate writes all carry the same data
  socket.on('syncGameState', ({ bot, top, props } = {}) => {
    const room = rooms[joinedRoomId];
    if (!room || !room.started) return;
    if (Array.isArray(bot)) room.spawns = bot;
    if (Array.isArray(top)) room.topSpawns = top;
    if (props && typeof props === 'object') {
      room.props = props;
      // Server-tracked deaths win over a client's possibly stale copy
      Object.entries(room.players).forEach(([id, p]) => {
        if (p.dead && room.props[id]) room.props[id][3] = 'D';
      });
    }
  });

  socket.on('playerDied', (targetId) => {
    const room = rooms[joinedRoomId];
    // Ignore death reports from a game that was already reset
    if (!room || !room.started || !room.players[targetId]) return;
    // Every client simulates the same game, so this arrives multiple times
    if (room.players[targetId].dead) return;
    room.players[targetId].dead = true;
    // Keep the stored props in sync so rejoiners see them as dead too
    if (room.props[targetId]) {
      room.props[targetId][3] = 'D';
    }
    console.log(`${room.players[targetId].nickname} died in ${joinedRoomId}`);
    awardWinIfDecided(room);
    io.to(joinedRoomId).emit('updatePlayerList', buildPlayerList(room));
  });

  socket.on('resetGame', () => {
    const room = rooms[joinedRoomId];
    if (!room) return;
    console.log(`Room ${joinedRoomId} reset for a new game`);
    room.started = false;
    room.spawns = null;
    room.topSpawns = null;
    room.props = {};
    Object.values(room.players).forEach((p) => {
      p.dead = false;
      p.ready = false;
      p.moves = [];
    });
    io.to(joinedRoomId).emit('gameReset');
    broadcastRoomState(joinedRoomId);
  });

  // The leader presses Start; the server builds the whole layout from its own
  // authoritative roster. Doing it here (rather than trusting a client-built
  // array) means the player count and the character assignment can never
  // disagree — the bug where a player joining near game start desynced the
  // board. Node runs this handler atomically, so a join is either fully before
  // (included) or fully after (bounced by the room.started guard in joinRoom).
  socket.on('startGame', () => {
    const room = rooms[joinedRoomId];
    if (!room || room.started) return;
    const keys = Object.keys(room.players);
    if (keys.length === 0) return;
    room.started = true;
    console.log(`Game started in ${joinedRoomId} (${keys.length} players)`);

    // Randomize turn order for this game: rounds play moves in the players-map
    // insertion order, so rebuilding it shuffled means turn order isn't simply
    // join order every game
    shuffle(keys);
    const shuffledPlayers = {};
    keys.forEach((key) => {
      shuffledPlayers[key] = room.players[key];
    });
    room.players = shuffledPlayers;

    // Build the spawn layout: numeric ids 1..N (one per player, in turn order)
    // each dropped onto a distinct random platform. Indices 0 and N+1 are the
    // empty end roofs the client expects.
    const n = keys.length;
    const spawns = Array.from({ length: n + 2 }, () => []);
    const platforms = shuffle(Array.from({ length: n }, (_, i) => i + 1));
    room.props = {};
    keys.forEach((key, i) => {
      const numericId = i + 1;
      spawns[platforms[i]].push(numericId);
      // Carry the player's skin into the props so every client draws the same
      // cowboy for this numeric id (slot 4); first half of the turn order
      // starts facing right, the rest left
      const skin = typeof room.players[key].skin === 'number' ? room.players[key].skin : i;
      const facing = i < Math.floor(n / 2) ? 'R' : 'L';
      room.props[key] = [numericId, facing, 'B', 'A', skin];
    });

    room.spawns = spawns;
    room.topSpawns = spawns.map(() => []); // roofs start empty

    io.to(joinedRoomId).emit('setSpawns', room.spawns);
    io.to(joinedRoomId).emit('setPlayerDirections', room.props);
    // Player numbers (and the shuffled order) just got assigned; push the
    // refreshed list so the in-game panel shows them right away
    broadcastRoomState(joinedRoomId);
  });

  socket.on('disconnect', () => {
    const code = joinedRoomId;
    const room = rooms[code];
    if (!room) return;
    const player = room.players[sessionId];
    // Ignore if a newer socket already took over this session
    if (!player || player.socketId !== socket.id) return;

    player.connected = false;
    player.socketId = null;
    console.log(`${player.nickname} disconnected from ${code} (grace period started)`);
    emitRoomEvent(code, { type: 'disconnected', nickname: player.nickname });
    broadcastRoomState(code);

    // Drop the player for real only if they don't come back in time
    setTimeout(() => {
      const r = rooms[code];
      if (!r) return;
      const p = r.players[sessionId];
      if (!p || p.connected) return;
      console.log(`${p.nickname} removed from ${code} after grace period`);
      emitRoomEvent(code, { type: 'left', nickname: p.nickname });
      removePlayer(code, sessionId);
    }, DISCONNECT_GRACE_MS);
  });
});

server.listen(4000, () => {
  console.log('Server is running on port 4000');
});

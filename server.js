const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

// ---------------------------------------------------------------------------
// CORS — reads allowed origin from environment variable.
// On Render: set FRONTEND_URL = https://your-app.vercel.app in the dashboard.
// Locally:   set FRONTEND_URL = http://localhost:5173 (or whatever Vite uses).
// Fallback "*" is kept so first-run local testing still works without .env.
// ---------------------------------------------------------------------------
const ALLOWED_ORIGIN = process.env.FRONTEND_URL || "*";

const io = new Server(server, {
    cors: {
        origin: ALLOWED_ORIGIN,
        methods: ["GET", "POST"],
        credentials: true
    }
});

// ---------------------------------------------------------------------------
// Health-check route — Render pings GET / every 30 s.
// Without this it gets a 404, marks the service unhealthy, and restarts it.
// ---------------------------------------------------------------------------
app.get("/", (req, res) => {
    res.status(200).json({ status: "ok", uptime: process.uptime() });
});

// ---------------------------------------------------------------------------
// Game state
// ---------------------------------------------------------------------------
let rooms = {};
const WORDS = ["FIGHT", "POWER", "RUSH", "BLOCK", "COMBO", "PUNCH", "ATTACK", "DODGE", "SHADOW", "STRIKE"];

function getNextWord() {
    return WORDS[Math.floor(Math.random() * WORDS.length)];
}

// ---------------------------------------------------------------------------
// Socket.io
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    socket.on('joinRoom', (roomId) => {
        socket.join(roomId);

        if (!rooms[roomId]) {
            rooms[roomId] = {
                players: [],
                currentWord: getNextWord(),
                loopStarted: false,
                loopInterval: null,
                health: { p1: 100, p2: 100 },
                gameEnded: false,
                pendingDodge: null
            };
        }

        const room = rooms[roomId];

        if (room.players.length < 2) {
            const role = room.players.length === 0 ? 'p1' : 'p2';
            room.players.push({ id: socket.id, role });
            socket.emit('assignedRole', role);

            if (room.players.length === 2) {
                io.to(roomId).emit('startMatch', { currentWord: room.currentWord });
                if (!room.loopStarted) {
                    room.loopStarted = true;
                    startEnemyAttackLoop(roomId);
                }
            }
        } else {
            socket.emit('roomFull');
        }
    });

    socket.on('wordCompleted', ({ roomId, role, comboCount, isUltimate }) => {
        const room = rooms[roomId];
        if (!room || room.gameEnded) return;

        let damage = 10;
        if (isUltimate) {
            damage = 40;
        } else if (comboCount >= 3) {
            damage = 25;
        } else if (comboCount === 2) {
            damage = 15;
        }

        const victim = role === 'p1' ? 'p2' : 'p1';
        room.health[victim] = Math.max(0, room.health[victim] - damage);
        room.currentWord = getNextWord();

        io.to(roomId).emit('playerAttacked', {
            attacker: role,
            victim,
            nextWord: room.currentWord,
            comboCount: comboCount || 0,
            isUltimate: isUltimate || false,
            damage,
            health: { ...room.health }
        });

        checkWinCondition(roomId);
    });

    socket.on('playerDodged', ({ roomId, role }) => {
        const room = rooms[roomId];
        if (!room) return;

        if (room.pendingDodge) {
            clearTimeout(room.pendingDodge.timeout);
            room.pendingDodge = null;
        }

        io.to(roomId).emit('dodgeSuccess', {
            dodger: role,
            health: { ...room.health }
        });
    });

    socket.on('disconnect', () => {
        for (const roomId in rooms) {
            const room = rooms[roomId];
            const wasInRoom = room.players.some(p => p.id === socket.id);
            room.players = room.players.filter(p => p.id !== socket.id);

            if (wasInRoom) {
                if (room.players.length === 0) {
                    if (room.loopInterval) clearInterval(room.loopInterval);
                    if (room.pendingDodge) clearTimeout(room.pendingDodge.timeout);
                    delete rooms[roomId];
                } else {
                    if (room.loopInterval) clearInterval(room.loopInterval);
                    if (room.pendingDodge) clearTimeout(room.pendingDodge.timeout);
                    io.to(roomId).emit('opponentLeft');
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------
// Dodge attack loop
// ---------------------------------------------------------------------------
function startEnemyAttackLoop(roomId) {
    const keys = ["SHIFT", "LEFT", "RIGHT", "UP", "DOWN"];

    const interval = setInterval(() => {
        const room = rooms[roomId];
        if (!room || room.players.length < 2 || room.gameEnded) {
            clearInterval(interval);
            return;
        }

        if (room.pendingDodge) return;

        const randomKey = keys[Math.floor(Math.random() * keys.length)];
        io.to(roomId).emit('dodgePrompt', randomKey);

        room.pendingDodge = {
            key: randomKey,
            timeout: setTimeout(() => {
                if (!rooms[roomId] || rooms[roomId].gameEnded) {
                    if (rooms[roomId]) rooms[roomId].pendingDodge = null;
                    return;
                }

                rooms[roomId].pendingDodge = null;

                const dodgeDamage = 10;
                rooms[roomId].health.p1 = Math.max(0, rooms[roomId].health.p1 - dodgeDamage);
                rooms[roomId].health.p2 = Math.max(0, rooms[roomId].health.p2 - dodgeDamage);

                io.to(roomId).emit('dodgeFailed', {
                    damage: dodgeDamage,
                    health: { ...rooms[roomId].health }
                });

                checkWinCondition(roomId);
            }, 1800)
        };
    }, 4500);

    rooms[roomId].loopInterval = interval;
}

// ---------------------------------------------------------------------------
// Win condition — runs on server, result broadcast to both clients identically
// ---------------------------------------------------------------------------
function checkWinCondition(roomId) {
    const room = rooms[roomId];
    if (!room || room.gameEnded) return;

    if (room.health.p1 <= 0 || room.health.p2 <= 0) {
        room.gameEnded = true;

        if (room.loopInterval) {
            clearInterval(room.loopInterval);
            room.loopInterval = null;
        }
        if (room.pendingDodge) {
            clearTimeout(room.pendingDodge.timeout);
            room.pendingDodge = null;
        }

        let winner;
        if (room.health.p1 <= 0 && room.health.p2 <= 0) {
            winner = 'draw';
        } else if (room.health.p1 <= 0) {
            winner = 'p2';
        } else {
            winner = 'p1';
        }

        io.to(roomId).emit('gameOver', {
            winner,
            health: { ...room.health }
        });
    }
}


// Keeps Render free tier awake — pings itself every 10 minutes
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
if (SELF_URL) {
  setInterval(() => {
    fetch(`${SELF_URL}/`)
      .then(() => console.log("Keep-alive ping sent"))
      .catch((err) => console.log("Keep-alive failed:", err.message));
  }, 10 * 60 * 1000);
}
// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT} — CORS origin: ${ALLOWED_ORIGIN}`));
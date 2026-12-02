const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_ROOMS = 5000;

const app = express();
const server = http.createServer(app);

app.set('trust proxy', 1);

app.use(helmet({
  referrerPolicy: { policy: 'no-referrer' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'", "ws:", "wss:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: null
    }
  }
}));

app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false
}));

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: '5m'
}));

const iceLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20 });
app.get('/api/ice-servers', iceLimiter, async (req, res) => {
  const defaultIce = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  const keyId = process.env.CF_TURN_KEY_ID;
  const apiToken = process.env.CF_TURN_API_TOKEN;

  if (!keyId || !apiToken) {
    return res.json({ iceServers: defaultIce });
  }

  try {
    const resp = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ttl: 1800 })
      }
    );
    if (!resp.ok) throw new Error('TURN API error');
    const data = await resp.json();
    return res.json({ iceServers: data.iceServers || defaultIce });
  } catch {
    return res.json({ iceServers: defaultIce });
  }
});

app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms.html'));
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGIN === '*' ? true : ALLOWED_ORIGIN.split(','),
    methods: ['GET', 'POST']
  },
  maxHttpBufferSize: 64 * 1024,
  pingTimeout: 20000,
  pingInterval: 25000
});

const rooms = new Map();
const joinAttempts = new Map();

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function generateRoomCode() {
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function isValidRoomCode(code) {
  return typeof code === 'string' && /^[23456789A-HJ-NP-Z]{6}$/.test(code);
}

function checkJoinRateLimit(ip) {
  const now = Date.now();
  const record = joinAttempts.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + 60_000;
  }
  record.count++;
  joinAttempts.set(ip, record);
  return record.count <= 15;
}

function destroyRoom(roomId, reason = 'ended', exceptSocketId = null) {
  const room = rooms.get(roomId);
  if (!room) return;
  console.log(`[room] ${roomId} destroyed: ${reason}`);
  clearTimeout(room.timer);
  const target = exceptSocketId ? io.to(roomId).except(exceptSocketId) : io.to(roomId);
  target.emit('session-ended', { reason, roomId });
  io.in(roomId).socketsLeave(roomId);
  rooms.delete(roomId);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of joinAttempts.entries()) {
    if (now > rec.resetAt) joinAttempts.delete(ip);
  }
}, 5 * 60 * 1000);

io.on('connection', (socket) => {
  const clientIp = socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim() || socket.handshake.address;
  let activeRoomId = null;

  socket.on('create-room', (cb) => {
    if (typeof cb !== 'function') return;
    try {
      if (rooms.size >= MAX_ROOMS) {
        return cb({ error: 'Server busy. Please try again in a moment.' });
      }
      if (activeRoomId) destroyRoom(activeRoomId, 'replaced', socket.id);

      let roomId;
      do {
        roomId = generateRoomCode();
      } while (rooms.has(roomId));

      const timer = setTimeout(() => destroyRoom(roomId, 'expired'), SESSION_TTL_MS);
      rooms.set(roomId, {
        host: socket.id,
        guest: null,
        locked: false,
        createdAt: Date.now(),
        timer
      });

      activeRoomId = roomId;
      socket.join(roomId);
      console.log(`[room] ${roomId} created`);
      cb({ roomId, expiresInMs: SESSION_TTL_MS });
    } catch (err) {
      console.error('create-room error:', err);
      cb({ error: 'Server error while creating the session.' });
    }
  });

  socket.on('join-room', ({ roomId, deviceLabel, hasKey } = {}, cb) => {
    if (typeof cb !== 'function') return;
    try {
      if (!checkJoinRateLimit(clientIp)) {
        return cb({ error: 'Too many join attempts. Wait 1 minute.' });
      }

      const cleanCode = String(roomId || '').trim().toUpperCase();
      if (!isValidRoomCode(cleanCode)) {
        return cb({ error: 'Invalid 6-character code.' });
      }

      const room = rooms.get(cleanCode);
      if (!room) {
        console.log(`[room] join failed, ${cleanCode} not found. Active rooms: ${[...rooms.keys()].join(', ') || 'none'}`);
        return cb({ error: 'Session not found or expired.' });
      }
      if (room.locked || room.guest) {
        console.log(`[room] join failed, ${cleanCode} is locked or has a guest.`);
        return cb({ error: 'Session is already paired and locked.' });
      }
      if (room.host === socket.id) {
        console.log(`[room] join failed, ${cleanCode} is the host.`);
        return cb({ error: 'Cannot pair a device with itself.' });
      }

      room.guest = socket.id;
      room.locked = true;
      activeRoomId = cleanCode;
      socket.join(cleanCode);

      const safeLabel = String(deviceLabel || 'Remote Device').slice(0, 40);
      const remainingMs = Math.max(0, SESSION_TTL_MS - (Date.now() - room.createdAt));

      socket.to(cleanCode).emit('peer-joined', { deviceLabel: safeLabel, hasKey: !!hasKey });
      cb({ ok: true, remainingMs });
    } catch (err) {
      console.error('join-room error:', err);
      cb({ error: 'Server error while joining.' });
    }
  });

  socket.on('signal', (payload) => {
    if (!activeRoomId || !payload || typeof payload !== 'object') return;
    const room = rooms.get(activeRoomId);
    if (!room || (room.host !== socket.id && room.guest !== socket.id)) return;
    socket.to(activeRoomId).emit('signal', payload);
  });

  socket.on('wipe-session', () => {
    if (activeRoomId) {
      destroyRoom(activeRoomId, 'wiped', socket.id);
      activeRoomId = null;
    }
  });

  socket.on('disconnect', () => {
    if (activeRoomId) {
      destroyRoom(activeRoomId, 'disconnected');
      activeRoomId = null;
    }
  });
});

process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

server.listen(PORT, () => {
  console.log(`QLink server running on port ${PORT}`);
});
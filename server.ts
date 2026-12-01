import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer, WebSocket } from 'ws';

type SeatNumber = 1 | 2;
type MessageKind = 'text' | 'voice' | 'image';

interface TokenPayload {
  roomId: string;
  seat: SeatNumber;
  memberId: string;
  sessionId: string;
  exp: number;
}

interface AuthedRequest extends Request {
  auth?: TokenPayload;
}

interface AuthedWebSocket extends WebSocket {
  roomId?: string;
  seat?: SeatNumber;
  sessionId?: string;
  isAlive?: boolean;
}

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days persistent device session
const MAX_CIPHERTEXT_CHARS = 12 * 1024 * 1024;
const COOKIE_NAME = 'ciphertwo_sid';

const rawDataDir = process.env.DATA_DIR?.trim();
const dataDir = rawDataDir ? path.resolve(rawDataDir) : path.resolve(process.cwd(), 'data');
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, 'ciphertwo.sqlite');

const db = new DatabaseSync(dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
`);

// Migrate legacy single-room tables if present without room_id
const msgCols = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;
if (msgCols.length > 0 && !msgCols.some((c) => c.name === 'room_id')) {
  db.exec(`
    DROP TABLE IF EXISTS messages;
    DROP TABLE IF EXISTS seats;
    DROP TABLE IF EXISTS vault_config;
  `);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    room_salt TEXT NOT NULL,
    auth_salt TEXT NOT NULL,
    auth_hash TEXT NOT NULL,
    wrapped_key_iv TEXT,
    wrapped_key_cipher TEXT,
    canary_iv TEXT,
    canary_ciphertext TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS seats (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
    member_id TEXT,
    claimed INTEGER NOT NULL DEFAULT 0,
    label_iv TEXT,
    label_ciphertext TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (room_id, seat)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
    kind TEXT NOT NULL CHECK (kind IN ('text', 'voice', 'image')),
    iv TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS media_blobs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    iv TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_media_room ON media_blobs(room_id);
`);

// Add newly introduced columns safely if upgrading an older v1/v2 database
const roomCols = db.prepare(`PRAGMA table_info(rooms)`).all() as Array<{ name: string }>;
if (!roomCols.some((c) => c.name === 'wrapped_key_iv')) {
  db.exec(`ALTER TABLE rooms ADD COLUMN wrapped_key_iv TEXT`);
}
if (!roomCols.some((c) => c.name === 'wrapped_key_cipher')) {
  db.exec(`ALTER TABLE rooms ADD COLUMN wrapped_key_cipher TEXT`);
}

const seatCols = db.prepare(`PRAGMA table_info(seats)`).all() as Array<{ name: string }>;
if (!seatCols.some((c) => c.name === 'member_id')) {
  db.exec(`ALTER TABLE seats ADD COLUMN member_id TEXT`);
}

const existingMessagesSchema = db
  .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'`)
  .get() as { sql: string } | undefined;
if (existingMessagesSchema && !existingMessagesSchema.sql.includes("'image'")) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    CREATE TABLE messages_v2 (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
      kind TEXT NOT NULL CHECK (kind IN ('text', 'voice', 'image')),
      iv TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO messages_v2 (id, room_id, seat, kind, iv, ciphertext, created_at)
    SELECT id, room_id, seat, kind, iv, ciphertext, created_at FROM messages;
    DROP TABLE messages;
    ALTER TABLE messages_v2 RENAME TO messages;
    CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at ASC);
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

function isValidId(val: unknown): val is string {
  return typeof val === 'string' && /^[A-Za-z0-9_-]{8,32}$/.test(val);
}

function isValidBase64(str: unknown, maxLen: number): str is string {
  if (typeof str !== 'string' || str.length === 0 || str.length > maxLen) {
    return false;
  }
  return /^[A-Za-z0-9+/]+={0,2}$/.test(str);
}

function signToken(payload: TokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken(token: string): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (
      !isValidId(parsed.roomId) ||
      (parsed.seat !== 1 && parsed.seat !== 2) ||
      !isValidId(parsed.memberId) ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function isRequestHttps(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim() === 'https') return true;
  return false;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const https = isRequestHttps(req);
  const maxAgeSec = Math.floor(TOKEN_TTL_MS / 1000);
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    attrs.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const https = isRequestHttps(req);
  const attrs = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    attrs.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function verifyCsrfForCookieAuth(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'CipherTwo') {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  if (origin && host) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return false;
}

const authAttempts = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(req: Request, res: Response, limit = 15): boolean {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const entry = authAttempts.get(ip);

  if (entry && now < entry.resetAt) {
    if (entry.count >= limit) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many attempts. Wait ${retryAfterSec}s before trying again.`,
      });
      return false;
    }
    entry.count += 1;
  } else {
    authAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  }
  return true;
}

function clearRateLimit(req: Request): void {
  authAttempts.delete(req.ip || 'unknown');
}

function extractAuthPayload(req: Request): { payload: TokenPayload | null; viaCookie: boolean } {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    return { payload: verifyToken(token), viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[COOKIE_NAME];
  if (cookieToken) {
    return { payload: verifyToken(cookieToken), viaCookie: true };
  }
  return { payload: null, viaCookie: false };
}

function requireRoomAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const { payload, viaCookie } = extractAuthPayload(req);
  if (!payload) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  if (
    viaCookie &&
    (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') &&
    !verifyCsrfForCookieAuth(req)
  ) {
    res.status(403).json({ error: 'Cross-origin request blocked.' });
    return;
  }

  const paramRoomId = req.params.roomId;
  if (paramRoomId && payload.roomId !== paramRoomId) {
    res.status(403).json({ error: 'Token does not match this chat link.' });
    return;
  }

  req.auth = payload;
  next();
}

const roomSockets = new Map<string, Map<SeatNumber, AuthedWebSocket>>();

function getRoomSocketMap(roomId: string): Map<SeatNumber, AuthedWebSocket> {
  let map = roomSockets.get(roomId);
  if (!map) {
    map = new Map();
    roomSockets.set(roomId, map);
  }
  return map;
}

function listRoomSeats(roomId: string) {
  const rows = db
    .prepare(
      `SELECT seat, claimed, label_iv as labelIv, label_ciphertext as labelCiphertext, updated_at as updatedAt
       FROM seats
       WHERE room_id = ?
       ORDER BY seat ASC`,
    )
    .all(roomId) as Array<{
    seat: SeatNumber;
    claimed: number;
    labelIv: string | null;
    labelCiphertext: string | null;
    updatedAt: number;
  }>;

  const activeMap = roomSockets.get(roomId);
  return rows.map((row) => ({
    seat: row.seat,
    claimed: Boolean(row.claimed),
    online: Boolean(
      activeMap?.has(row.seat) && activeMap.get(row.seat)?.readyState === WebSocket.OPEN,
    ),
    labelIv: row.labelIv,
    labelCiphertext: row.labelCiphertext,
    updatedAt: row.updatedAt,
  }));
}

function listRoomMessages(roomId: string) {
  return db
    .prepare(
      `SELECT id, seat, kind, iv, ciphertext, created_at as createdAt
       FROM messages
       WHERE room_id = ?
       ORDER BY created_at ASC`,
    )
    .all(roomId) as Array<{
    id: string;
    seat: SeatNumber;
    kind: MessageKind;
    iv: string;
    ciphertext: string;
    createdAt: number;
  }>;
}

function broadcastToRoom(
  roomId: string,
  payload: Record<string, unknown>,
  excludeSeat?: SeatNumber,
): void {
  const activeMap = roomSockets.get(roomId);
  if (!activeMap) return;
  const serialized = JSON.stringify(payload);
  for (const [seat, client] of activeMap.entries()) {
    if (excludeSeat && seat === excludeSeat) continue;
    if (client.readyState === WebSocket.OPEN) {
      client.send(serialized);
    }
  }
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '15mb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Create a brand-new permanent encrypted room + Seat 1 personal memberId
app.post('/api/rooms', (req, res) => {
  if (!checkRateLimit(req, res, 20)) return;

  const roomSalt = req.body?.roomSalt;
  const authVerifier = req.body?.authVerifier;
  const wrappedKeyIv = req.body?.wrappedKeyIv;
  const wrappedKeyCiphertext = req.body?.wrappedKeyCiphertext;
  const canaryIv = req.body?.canaryIv;
  const canaryCiphertext = req.body?.canaryCiphertext;
  const labelIv = req.body?.labelIv;
  const labelCiphertext = req.body?.labelCiphertext;

  if (
    !isValidBase64(roomSalt, 64) ||
    !isValidBase64(authVerifier, 128) ||
    !isValidBase64(wrappedKeyIv, 64) ||
    !isValidBase64(wrappedKeyCiphertext, 512)
  ) {
    res.status(400).json({ error: 'Invalid room key parameters.' });
    return;
  }
  if (!isValidBase64(canaryIv, 64) || !isValidBase64(canaryCiphertext, 1024)) {
    res.status(400).json({ error: 'Invalid encryption verification payload.' });
    return;
  }
  if (
    (labelIv !== undefined && !isValidBase64(labelIv, 64)) ||
    (labelCiphertext !== undefined && !isValidBase64(labelCiphertext, 2048))
  ) {
    res.status(400).json({ error: 'Invalid encrypted participant label.' });
    return;
  }

  const roomId = crypto.randomBytes(9).toString('base64url');
  const memberId = crypto.randomBytes(8).toString('base64url');
  const authSalt = crypto.randomBytes(16).toString('hex');
  const authHash = crypto.scryptSync(authVerifier, authSalt, 64).toString('hex');
  const now = Date.now();

  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(
      `INSERT INTO rooms (id, room_salt, auth_salt, auth_hash, wrapped_key_iv, wrapped_key_cipher, canary_iv, canary_ciphertext, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      roomId,
      roomSalt,
      authSalt,
      authHash,
      wrappedKeyIv,
      wrappedKeyCiphertext,
      canaryIv,
      canaryCiphertext,
      now,
    );

    db.prepare(
      `INSERT INTO seats (room_id, seat, member_id, claimed, label_iv, label_ciphertext, updated_at)
       VALUES (?, 1, ?, 1, ?, ?, ?)`,
    ).run(roomId, memberId, labelIv ?? null, labelCiphertext ?? null, now);

    db.prepare(
      `INSERT INTO seats (room_id, seat, member_id, claimed, updated_at)
       VALUES (?, 2, NULL, 0, 0)`,
    ).run(roomId);
    db.exec('COMMIT');
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    res.status(500).json({ error: 'Could not create encrypted room.' });
    return;
  }

  clearRateLimit(req);

  const sessionId = crypto.randomUUID();
  const token = signToken({
    roomId,
    seat: 1,
    memberId,
    sessionId,
    exp: Date.now() + TOKEN_TTL_MS,
  });

  setSessionCookie(req, res, token);

  res.status(201).json({
    roomId,
    memberId,
    token,
    seat: 1,
    roomSalt,
    seats: listRoomSeats(roomId),
  });
});

// Public metadata for /r/:roomId or /c/:roomId/:memberId
app.get('/api/rooms/:roomId/meta', (req, res) => {
  const { roomId } = req.params;
  const memberId = typeof req.query.memberId === 'string' ? req.query.memberId : undefined;

  if (!isValidId(roomId)) {
    res.status(404).json({ exists: false });
    return;
  }

  const room = db
    .prepare(`SELECT id, room_salt as roomSalt FROM rooms WHERE id = ?`)
    .get(roomId) as { id: string; roomSalt: string } | undefined;

  if (!room) {
    res.status(404).json({ exists: false });
    return;
  }

  const seatRows = db
    .prepare(`SELECT seat, member_id as memberId, claimed FROM seats WHERE room_id = ?`)
    .all(roomId) as Array<{ seat: SeatNumber; memberId: string | null; claimed: number }>;

  const seat1 = seatRows.find((s) => s.seat === 1);
  const seat2 = seatRows.find((s) => s.seat === 2);
  const seat1Claimed = Boolean(seat1?.claimed);
  const seat2Claimed = Boolean(seat2?.claimed);

  let knownSeat: SeatNumber | undefined;
  if (memberId) {
    if (seat1?.memberId && seat1.memberId === memberId) knownSeat = 1;
    else if (seat2?.memberId && seat2.memberId === memberId) knownSeat = 2;
    else {
      res.status(404).json({ exists: false });
      return;
    }
  }

  res.json({
    exists: true,
    roomId: room.id,
    roomSalt: room.roomSalt,
    seat1Claimed,
    seat2Claimed,
    knownSeat,
    roomFull: !memberId && seat1Claimed && seat2Claimed,
  });
});

// Restore session automatically from HttpOnly cookie when reopening a closed tab
app.get('/api/rooms/:roomId/session', (req, res) => {
  const { roomId } = req.params;
  const memberId = typeof req.query.memberId === 'string' ? req.query.memberId : undefined;
  if (!isValidId(roomId)) {
    res.status(404).json({ error: 'Room not found.' });
    return;
  }

  const { payload } = extractAuthPayload(req);
  if (!payload || payload.roomId !== roomId) {
    res.status(401).json({ error: 'No active session.' });
    return;
  }
  if (memberId && payload.memberId !== memberId) {
    res.status(401).json({ error: 'Session belongs to a different member link.' });
    return;
  }

  const room = db
    .prepare(
      `SELECT room_salt as roomSalt, canary_iv as canaryIv, canary_ciphertext as canaryCiphertext
       FROM rooms WHERE id = ?`,
    )
    .get(roomId) as
    | { roomSalt: string; canaryIv: string | null; canaryCiphertext: string | null }
    | undefined;

  const seatRow = db
    .prepare(`SELECT seat, member_id as memberId FROM seats WHERE room_id = ? AND seat = ?`)
    .get(roomId, payload.seat) as { seat: SeatNumber; memberId: string | null } | undefined;

  if (!room || !seatRow || seatRow.memberId !== payload.memberId) {
    clearSessionCookie(req, res);
    res.status(401).json({ error: 'Invalid session.' });
    return;
  }

  // Refresh sliding session cookie + issue fresh token for WebSocket auth
  const freshToken = signToken({
    roomId,
    seat: payload.seat,
    memberId: payload.memberId,
    sessionId: payload.sessionId,
    exp: Date.now() + TOKEN_TTL_MS,
  });
  setSessionCookie(req, res, freshToken);

  res.json({
    roomId,
    memberId: payload.memberId,
    seat: payload.seat,
    token: freshToken,
    roomSalt: room.roomSalt,
    canary:
      room.canaryIv && room.canaryCiphertext
        ? { iv: room.canaryIv, ciphertext: room.canaryCiphertext }
        : null,
    seats: listRoomSeats(roomId),
    messages: listRoomMessages(roomId),
  });
});

// Unlock a room URL (either guest invite /r/:roomId upgrading to Seat 2 ID, or personal /c/:roomId/:memberId)
app.post('/api/rooms/:roomId/unlock', (req, res) => {
  if (!checkRateLimit(req, res, 12)) return;

  const { roomId } = req.params;
  if (!isValidId(roomId)) {
    res.status(404).json({ error: 'Chat link not found.' });
    return;
  }

  const authVerifier = req.body?.authVerifier;
  const memberIdInput = typeof req.body?.memberId === 'string' ? req.body.memberId.trim() : undefined;

  if (!isValidBase64(authVerifier, 128)) {
    res.status(400).json({ error: 'Secret key or password is required.' });
    return;
  }

  const room = db
    .prepare(
      `SELECT id, room_salt as roomSalt, auth_salt as authSalt, auth_hash as authHash,
              wrapped_key_iv as wrappedKeyIv, wrapped_key_cipher as wrappedKeyCiphertext,
              canary_iv as canaryIv, canary_ciphertext as canaryCiphertext
       FROM rooms WHERE id = ?`,
    )
    .get(roomId) as
    | {
        id: string;
        roomSalt: string;
        authSalt: string;
        authHash: string;
        wrappedKeyIv: string | null;
        wrappedKeyCiphertext: string | null;
        canaryIv: string | null;
        canaryCiphertext: string | null;
      }
    | undefined;

  if (!room) {
    res.status(404).json({ error: 'This chat link does not exist.' });
    return;
  }

  const derived = crypto.scryptSync(authVerifier, room.authSalt, 64);
  const storedBuf = Buffer.from(room.authHash, 'hex');
  if (derived.length !== storedBuf.length || !crypto.timingSafeEqual(derived, storedBuf)) {
    res.status(401).json({ error: 'Incorrect key or password.' });
    return;
  }

  clearRateLimit(req);

  const seatRows = db
    .prepare(`SELECT seat, member_id as memberId, claimed FROM seats WHERE room_id = ?`)
    .all(roomId) as Array<{ seat: SeatNumber; memberId: string | null; claimed: number }>;

  let assignedSeat: SeatNumber;
  let assignedMemberId: string;

  if (memberIdInput) {
    const matched = seatRows.find((s) => s.memberId === memberIdInput);
    if (!matched) {
      res.status(403).json({ error: 'Invalid personal member link.' });
      return;
    }
    assignedSeat = matched.seat;
    assignedMemberId = memberIdInput;
  } else {
    // Guest invite URL (/r/:roomId) -> assign Seat 2 on first join, then lock against 3rd strangers
    const seat2 = seatRows.find((s) => s.seat === 2);
    if (seat2?.claimed && seat2.memberId) {
      res.status(403).json({
        error: 'Both seats in this private chat are already claimed. Open your personal chat URL to unlock.',
      });
      return;
    }
    assignedSeat = 2;
    assignedMemberId = crypto.randomBytes(8).toString('base64url');
    db.prepare(
      `UPDATE seats SET member_id = ?, claimed = 1, updated_at = ? WHERE room_id = ? AND seat = 2`,
    ).run(assignedMemberId, Date.now(), roomId);
  }

  const sessionId = crypto.randomUUID();
  const token = signToken({
    roomId,
    seat: assignedSeat,
    memberId: assignedMemberId,
    sessionId,
    exp: Date.now() + TOKEN_TTL_MS,
  });

  setSessionCookie(req, res, token);

  res.json({
    roomId,
    memberId: assignedMemberId,
    token,
    seat: assignedSeat,
    roomSalt: room.roomSalt,
    wrappedKeyIv: room.wrappedKeyIv,
    wrappedKeyCiphertext: room.wrappedKeyCiphertext,
    canary:
      room.canaryIv && room.canaryCiphertext
        ? { iv: room.canaryIv, ciphertext: room.canaryCiphertext }
        : null,
    seats: listRoomSeats(roomId),
    messages: listRoomMessages(roomId),
  });
});

// Explicit logout (Lock chat) clears the persistent HttpOnly cookie
app.post('/api/rooms/:roomId/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

// Change/rotate room key to a custom password chosen by the user without re-encrypting existing messages
app.post('/api/rooms/:roomId/rotate-key', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId } = req.auth!;
  const currentAuthVerifier = req.body?.currentAuthVerifier;
  const newAuthVerifier = req.body?.newAuthVerifier;
  const newWrappedKeyIv = req.body?.newWrappedKeyIv;
  const newWrappedKeyCiphertext = req.body?.newWrappedKeyCiphertext;

  if (
    !isValidBase64(currentAuthVerifier, 128) ||
    !isValidBase64(newAuthVerifier, 128) ||
    !isValidBase64(newWrappedKeyIv, 64) ||
    !isValidBase64(newWrappedKeyCiphertext, 512)
  ) {
    res.status(400).json({ error: 'Invalid password rotation parameters.' });
    return;
  }

  const room = db
    .prepare(`SELECT auth_salt as authSalt, auth_hash as authHash FROM rooms WHERE id = ?`)
    .get(roomId) as { authSalt: string; authHash: string } | undefined;

  if (!room) {
    res.status(404).json({ error: 'Room not found.' });
    return;
  }

  const derived = crypto.scryptSync(currentAuthVerifier, room.authSalt, 64);
  const storedBuf = Buffer.from(room.authHash, 'hex');
  if (derived.length !== storedBuf.length || !crypto.timingSafeEqual(derived, storedBuf)) {
    res.status(401).json({ error: 'Current key or password is incorrect.' });
    return;
  }

  const newAuthSalt = crypto.randomBytes(16).toString('hex');
  const newAuthHash = crypto.scryptSync(newAuthVerifier, newAuthSalt, 64).toString('hex');

  db.prepare(
    `UPDATE rooms
     SET auth_salt = ?, auth_hash = ?, wrapped_key_iv = ?, wrapped_key_cipher = ?
     WHERE id = ?`,
  ).run(newAuthSalt, newAuthHash, newWrappedKeyIv, newWrappedKeyCiphertext, roomId);

  broadcastToRoom(roomId, { type: 'room:key-rotated', bySeat: req.auth!.seat }, req.auth!.seat);
  res.json({ ok: true });
});

app.get('/api/rooms/:roomId/state', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId } = req.auth!;
  const room = db
    .prepare(
      `SELECT room_salt as roomSalt, canary_iv as canaryIv, canary_ciphertext as canaryCiphertext
       FROM rooms WHERE id = ?`,
    )
    .get(roomId) as
    | { roomSalt: string; canaryIv: string | null; canaryCiphertext: string | null }
    | undefined;

  if (!room) {
    res.status(404).json({ error: 'Room not found.' });
    return;
  }

  res.json({
    roomSalt: room.roomSalt,
    canary:
      room.canaryIv && room.canaryCiphertext
        ? { iv: room.canaryIv, ciphertext: room.canaryCiphertext }
        : null,
    seats: listRoomSeats(roomId),
    messages: listRoomMessages(roomId),
  });
});

app.post('/api/rooms/:roomId/seat-label', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId, seat } = req.auth!;
  const iv = req.body?.iv;
  const ciphertext = req.body?.ciphertext;

  if (!isValidBase64(iv, 64) || !isValidBase64(ciphertext, 2048)) {
    res.status(400).json({ error: 'Invalid encrypted seat label.' });
    return;
  }

  db.prepare(
    `UPDATE seats SET claimed = 1, label_iv = ?, label_ciphertext = ?, updated_at = ?
     WHERE room_id = ? AND seat = ?`,
  ).run(iv, ciphertext, Date.now(), roomId, seat);

  const seats = listRoomSeats(roomId);
  broadcastToRoom(roomId, { type: 'seats:updated', seats });
  res.json({ seats });
});

// High-speed raw binary encrypted media upload (zero base64 JSON overhead)
app.post(
  '/api/rooms/:roomId/media',
  requireRoomAuth,
  express.raw({ type: 'application/octet-stream', limit: '8mb' }),
  (req: AuthedRequest, res: Response) => {
    const { roomId } = req.auth!;
    const iv = req.headers['x-media-iv'];

    if (!isValidBase64(iv, 64)) {
      res.status(400).json({ error: 'Missing media IV.' });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Empty encrypted media payload.' });
      return;
    }

    const mediaId = crypto.randomBytes(12).toString('base64url');
    db.prepare(
      `INSERT INTO media_blobs (id, room_id, iv, data, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(mediaId, roomId, iv, req.body, Date.now());

    res.status(201).json({ mediaId });
  },
);

// High-speed raw binary encrypted media download
app.get('/api/rooms/:roomId/media/:mediaId', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId } = req.auth!;
  const { mediaId } = req.params;
  if (!isValidId(mediaId)) {
    res.status(404).json({ error: 'Media not found.' });
    return;
  }

  const row = db
    .prepare(`SELECT iv, data FROM media_blobs WHERE id = ? AND room_id = ?`)
    .get(mediaId, roomId) as { iv: string; data: Uint8Array } | undefined;

  if (!row) {
    res.status(404).json({ error: 'Media not found.' });
    return;
  }

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Media-Iv', row.iv);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(Buffer.from(row.data));
});

// Store encrypted message record (text, voice note, or image metadata+micro-thumb)
app.post('/api/rooms/:roomId/messages', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId, seat } = req.auth!;
  const id =
    typeof req.body?.id === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(req.body.id)
      ? req.body.id
      : crypto.randomUUID();
  const kind = req.body?.kind;
  const iv = req.body?.iv;
  const ciphertext = req.body?.ciphertext;

  if (kind !== 'text' && kind !== 'voice' && kind !== 'image') {
    res.status(400).json({ error: 'Invalid message kind.' });
    return;
  }
  if (!isValidBase64(iv, 64) || !isValidBase64(ciphertext, MAX_CIPHERTEXT_CHARS)) {
    res.status(400).json({ error: 'Invalid encrypted payload.' });
    return;
  }

  const createdAt = Date.now();
  try {
    db.prepare(
      `INSERT OR IGNORE INTO messages (id, room_id, seat, kind, iv, ciphertext, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, roomId, seat, kind, iv, ciphertext, createdAt);
  } catch {
    res.status(500).json({ error: 'Could not store encrypted message.' });
    return;
  }

  const record = db
    .prepare(
      `SELECT id, seat, kind, iv, ciphertext, created_at as createdAt
       FROM messages WHERE id = ? AND room_id = ?`,
    )
    .get(id, roomId) as {
    id: string;
    seat: SeatNumber;
    kind: MessageKind;
    iv: string;
    ciphertext: string;
    createdAt: number;
  };

  broadcastToRoom(roomId, { type: 'message:created', message: record });
  res.status(201).json({ message: record });
});

app.delete(
  '/api/rooms/:roomId/messages/:id',
  requireRoomAuth,
  (req: AuthedRequest, res: Response) => {
    const { roomId, seat } = req.auth!;
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
      res.status(400).json({ error: 'Invalid message ID.' });
      return;
    }

    const existing = db
      .prepare(`SELECT id, seat FROM messages WHERE id = ? AND room_id = ?`)
      .get(id, roomId) as { id: string; seat: SeatNumber } | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }
    if (existing.seat !== seat) {
      res.status(403).json({ error: 'You can only delete your own messages.' });
      return;
    }

    db.prepare(`DELETE FROM messages WHERE id = ? AND room_id = ?`).run(id, roomId);
    broadcastToRoom(roomId, { type: 'message:deleted', id });
    res.json({ ok: true, id });
  },
);

app.post('/api/rooms/:roomId/clear', requireRoomAuth, (req: AuthedRequest, res: Response) => {
  const { roomId } = req.auth!;
  db.exec('BEGIN IMMEDIATE');
  db.prepare(`DELETE FROM messages WHERE room_id = ?`).run(roomId);
  db.prepare(`DELETE FROM media_blobs WHERE room_id = ?`).run(roomId);
  db.exec('COMMIT');
  broadcastToRoom(roomId, { type: 'room:cleared' });
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws: AuthedWebSocket) => {
  ws.isAlive = true;

  const authTimeout = setTimeout(() => {
    if (!ws.roomId || !ws.seat) {
      ws.close(4001, 'Authentication timeout');
    }
  }, 5000);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === 'auth') {
      const token = typeof parsed.token === 'string' ? parsed.token : '';
      const payload = verifyToken(token);
      if (!payload) {
        clearTimeout(authTimeout);
        ws.close(4001, 'Unauthorized');
        return;
      }

      clearTimeout(authTimeout);

      const map = getRoomSocketMap(payload.roomId);
      const previous = map.get(payload.seat);
      if (previous && previous !== ws && previous.readyState === WebSocket.OPEN) {
        previous.close(4002, 'Replaced by newer session');
      }

      ws.roomId = payload.roomId;
      ws.seat = payload.seat;
      ws.sessionId = payload.sessionId;
      map.set(payload.seat, ws);

      ws.send(JSON.stringify({ type: 'auth:ok', roomId: payload.roomId, seat: payload.seat }));
      broadcastToRoom(payload.roomId, {
        type: 'seats:updated',
        seats: listRoomSeats(payload.roomId),
      });
      return;
    }

    if (!ws.roomId || !ws.seat) return;

    if (parsed.type === 'typing') {
      broadcastToRoom(
        ws.roomId,
        {
          type: 'peer:typing',
          seat: ws.seat,
          isTyping: Boolean(parsed.isTyping),
        },
        ws.seat,
      );
      return;
    }

    if (parsed.type === 'messages:seen') {
      broadcastToRoom(
        ws.roomId,
        {
          type: 'messages:seen',
          seat: ws.seat,
        },
        ws.seat,
      );
      return;
    }

    if (
      parsed.type === 'call:offer' ||
      parsed.type === 'call:answer' ||
      parsed.type === 'call:ice' ||
      parsed.type === 'call:ringing' ||
      parsed.type === 'call:decline' ||
      parsed.type === 'call:hangup'
    ) {
      broadcastToRoom(
        ws.roomId,
        {
          type: parsed.type,
          fromSeat: ws.seat,
          sdp: parsed.sdp,
          candidate: parsed.candidate,
          callerName: typeof parsed.callerName === 'string' ? parsed.callerName.slice(0, 32) : undefined,
        },
        ws.seat,
      );
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimeout);
    if (ws.roomId && ws.seat) {
      const map = roomSockets.get(ws.roomId);
      if (map && map.get(ws.seat) === ws) {
        map.delete(ws.seat);
        if (map.size === 0) {
          roomSockets.delete(ws.roomId);
        }
        broadcastToRoom(ws.roomId, {
          type: 'seats:updated',
          seats: listRoomSeats(ws.roomId),
        });
      }
    }
  });
});

const heartbeatInterval = setInterval(() => {
  for (const client of wss.clients as Set<AuthedWebSocket>) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 30000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

async function startServer() {
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CipherTwo server listening on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start CipherTwo server:', err);
  process.exit(1);
});

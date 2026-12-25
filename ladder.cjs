'use strict';

const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const kdf = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
const dummySalt = randomBytes(16);
const dummyKey = randomBytes(32);
const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
const initialRating = 1200;
const modes = new Set(['solo', 'online', 'bot']);

class LadderError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'LadderError';
    this.status = status;
  }
}

function parseUsername(raw) {
  if (typeof raw !== 'string' || raw.length > 100) return null;
  const username = raw.trim().normalize('NFKC');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{2,23}$/u.test(username)) return null;
  return { username, key: username.toLowerCase().normalize('NFKC') };
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= 8 && Buffer.byteLength(password) <= 256;
}

function tokenDigest(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return createHash('sha256').update(token).digest('hex');
}

function createLadder({ path, url, authToken, clock = Date.now } = {}) {
  if (!path && !url && !authToken) return null;
  if (url || authToken) {
    const endpoint = new URL(url || 'about:blank');
    if (!['https:', 'libsql:'].includes(endpoint.protocol) || endpoint.username ||
        endpoint.password || endpoint.search || endpoint.hash || !authToken) {
      throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for remote storage');
    }
    url = 'https://' + endpoint.host;
  } else {
    if (path === ':memory:' || /^file:/i.test(path)) throw new Error('A SQLite file path is required');
    const file = resolve(path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    url = pathToFileURL(file).href;
  }

  const { createClient } = require('@libsql/client');
  const db = createClient({ url, authToken });
  const schema = `
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY NOT NULL,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      password_salt BLOB NOT NULL,
      password_key BLOB NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS account_sessions (
      digest TEXT PRIMARY KEY NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS account_sessions_expiry ON account_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS match_results (
      id TEXT PRIMARY KEY NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('solo', 'online', 'bot')),
      player_one TEXT NOT NULL REFERENCES accounts(id),
      player_two TEXT REFERENCES accounts(id),
      winner INTEGER CHECK (winner IN (0, 1)),
      score INTEGER CHECK (score >= 0),
      finished_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS standings (
      mode TEXT NOT NULL CHECK (mode IN ('solo', 'online', 'bot')),
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL,
      best_score INTEGER NOT NULL,
      played INTEGER NOT NULL,
      wins INTEGER NOT NULL,
      draws INTEGER NOT NULL,
      PRIMARY KEY (mode, account_id)
    ) STRICT;
  `;
  const ready = db.batch(schema.split(';').map(sql => sql.trim()).filter(Boolean), 'write');
  ready.catch(() => {}); // Request handlers await initialization and report failures.
  const prepare = sql => (connection, ...args) => connection.execute({ sql, args });

  const createAccount = prepare(`
    INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(username_key) DO NOTHING
  `);
  const getCredentials = prepare('SELECT * FROM accounts WHERE username_key = ?');
  const createSession = prepare('INSERT INTO account_sessions VALUES (?, ?, ?)');
  const expireSessions = prepare('DELETE FROM account_sessions WHERE expires_at <= ?');
  const deleteSession = prepare('DELETE FROM account_sessions WHERE digest = ?');
  const renewSession = prepare('UPDATE account_sessions SET expires_at = ? WHERE digest = ? AND expires_at > ?');
  const getAccount = prepare(`
    SELECT a.id, a.username FROM account_sessions s
    JOIN accounts a ON a.id = s.account_id
    WHERE s.digest = ? AND s.expires_at > ?
  `);
  const insertResult = prepare(`
    INSERT INTO match_results VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const getRating = prepare("SELECT rating FROM standings WHERE mode = 'online' AND account_id = ?");
  const updateStanding = prepare(`
    INSERT INTO standings VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(mode, account_id) DO UPDATE SET
      rating = excluded.rating,
      best_score = MAX(standings.best_score, excluded.best_score),
      played = standings.played + 1,
      wins = standings.wins + excluded.wins,
      draws = standings.draws + excluded.draws
  `);

  const leaderQueries = Object.fromEntries(Object.entries({
    solo: 's.best_score DESC',
    online: 's.best_score DESC',
    bot: 's.wins DESC, s.played ASC'
  }).map(([mode, order]) => [mode, prepare(`
    SELECT a.id AS accountId, a.username, s.rating, s.best_score AS bestScore, s.played, s.wins, s.draws
    FROM standings s JOIN accounts a ON a.id = s.account_id
    WHERE s.mode = ?
    ORDER BY ${order}, a.username_key ASC, a.id ASC
    LIMIT ?
  `)]));
  const soloStanding = prepare(`
    SELECT rank, bestScore FROM (
      SELECT s.account_id, s.best_score AS bestScore,
        ROW_NUMBER() OVER (ORDER BY s.best_score DESC, a.username_key ASC, a.id ASC) AS rank
      FROM standings s JOIN accounts a ON a.id = s.account_id
      WHERE s.mode = 'solo'
    ) WHERE account_id = ?
  `);

  let kdfsInFlight = 0;
  async function passwordKey(password, salt) {
    if (kdfsInFlight >= 2) throw new LadderError(429, 'Слишком много попыток. Попробуй чуть позже.');
    kdfsInFlight++;
    try {
      return await derive(password, salt, 32, kdf);
    } finally {
      kdfsInFlight--;
    }
  }

  // Serialize writes in this process. libSQL owns the transaction across instances.
  let writes = Promise.resolve();
  function transaction(work) {
    const result = writes.then(async () => {
      await ready;
      const tx = await db.transaction('write');
      try {
        const value = await work(tx);
        await tx.commit();
        return value;
      } catch (error) {
        if (!tx.closed) await tx.rollback().catch(() => {});
        throw error;
      } finally {
        tx.close();
      }
    });
    writes = result.catch(() => {});
    return result;
  }

  async function sessionFor(tx, account) {
    const now = clock();
    const token = randomBytes(32).toString('base64url');
    await expireSessions(tx, now);
    await createSession(tx, tokenDigest(token), account.id, now + sessionLifetime);
    return { account, token };
  }

  async function register(rawUsername, password) {
    const user = parseUsername(rawUsername);
    if (!user) throw new LadderError(400, 'Имя: 3–24 символа. Используй буквы, цифры, дефис или подчёркивание.');
    if (!validPassword(password)) throw new LadderError(400, 'Пароль должен содержать не менее 8 символов и занимать до 256 байт.');
    const salt = randomBytes(16);
    const key = await passwordKey(password, salt);
    const account = { id: randomUUID(), username: user.username };
    return transaction(async tx => {
      const result = await createAccount(tx, account.id, account.username, user.key, salt, key, clock());
      if (!result.rowsAffected) throw new LadderError(409, 'Это имя уже занято.');
      return sessionFor(tx, account);
    });
  }

  async function login(rawUsername, password) {
    const user = parseUsername(rawUsername);
    const failure = () => new LadderError(401, 'Неверное имя или пароль.');
    if (!user || !validPassword(password)) throw failure();
    await ready;
    const row = (await getCredentials(db, user.key)).rows[0];
    const key = await passwordKey(password, row ? Buffer.from(row.password_salt) : dummySalt);
    if (!timingSafeEqual(key, row ? Buffer.from(row.password_key) : dummyKey) || !row) throw failure();
    return transaction(tx => sessionFor(tx, { id: row.id, username: row.username }));
  }

  async function lookupAccount(token) {
    const digest = tokenDigest(token);
    if (!digest) return null;
    await ready;
    return transaction(async tx => {
      const now = clock();
      const account = (await getAccount(tx, digest, now)).rows[0];
      if (!account) return null;
      await renewSession(tx, now + sessionLifetime, digest, now);
      return { id: account.id, username: account.username };
    });
  }

  async function logout(token) {
    const digest = tokenDigest(token);
    if (digest) await transaction(tx => deleteSession(tx, digest));
  }

  async function list(mode, limit = 20) {
    if (!modes.has(mode)) throw new LadderError(400, 'Неизвестный рейтинг.');
    const count = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
    await ready;
    return (await leaderQueries[mode](db, mode, count)).rows.map((row, index) => ({ rank: index + 1, ...row }));
  }

  async function record({ id, mode, accountIds, winner = null, score = null, scores = null }) {
    if (typeof id !== 'string' || !id || id.length > 128 || !modes.has(mode) ||
        !Array.isArray(accountIds) || accountIds.length !== (mode === 'online' ? 2 : 1) ||
        accountIds.some(account => typeof account !== 'string' || !account) ||
        new Set(accountIds).size !== accountIds.length) {
      throw new TypeError('Invalid ranked match identity');
    }
    if (mode === 'solo' ? !Number.isSafeInteger(score) || score < 0 : ![0, 1, null].includes(winner)) {
      throw new TypeError('Invalid ranked match outcome');
    }
    if (mode === 'online' && (!Array.isArray(scores) || scores.length !== 2 ||
        scores.some(value => !Number.isSafeInteger(value) || value < 0))) {
      throw new TypeError('Invalid online scores');
    }
    const [first, second = null] = accountIds;
    return transaction(async tx => {
      const inserted = await insertResult(tx, id, mode, first, second, mode === 'solo' ? null : winner,
        mode === 'solo' ? score : null, clock());
      if (!inserted.rowsAffected) return false;
      if (mode === 'solo') {
        await updateStanding(tx, mode, first, initialRating, score, 0, 0);
      } else if (mode === 'bot') {
        await updateStanding(tx, mode, first, initialRating, 0, Number(winner === 0), Number(winner === null));
      } else {
        const one = (await getRating(tx, first)).rows[0]?.rating ?? initialRating;
        const two = (await getRating(tx, second)).rows[0]?.rating ?? initialRating;
        const actual = winner === null ? 0.5 : Number(winner === 0);
        const expected = 1 / (1 + 10 ** ((two - one) / 400));
        const change = Math.round(32 * (actual - expected));
        const draw = Number(winner === null);
        await updateStanding(tx, mode, first, one + change, scores[0], Number(winner === 0), draw);
        await updateStanding(tx, mode, second, two - change, scores[1], Number(winner === 1), draw);
      }
      return true;
    });
  }

  async function getSoloStanding(accountId) {
    await ready;
    return (await soloStanding(db, accountId)).rows[0] ?? null;
  }

  return { ready, register, login, lookupAccount, logout, list, record, getSoloStanding, close: () => db.close() };
}

module.exports = { createLadder, LadderError };

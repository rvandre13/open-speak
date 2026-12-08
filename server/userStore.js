import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

export const VALID_ROLES = new Set(['user', 'mod', 'admin']);

export function canMoveOrModerate(actorRole, targetRole) {
  if (actorRole === 'admin') return true;
  if (actorRole === 'mod') return targetRole === 'user';
  return false;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof password !== 'string') return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function safeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeUsername(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function validateUsernameAndPassword(username, password) {
  const cleanName = normalizeUsername(username);
  if (cleanName.length < 3 || cleanName.length > 24) {
    return { ok: false, code: 'INVALID_USERNAME', error: 'O usuário deve ter entre 3 e 24 caracteres.' };
  }
  if (!/^[a-zA-Z0-9À-ÿ._ -]+$/.test(cleanName)) {
    return { ok: false, code: 'INVALID_USERNAME', error: 'Use apenas letras, números, espaço, ".", "_" ou "-".' };
  }
  if (typeof password !== 'string' || password.length < 4 || password.length > 64) {
    return { ok: false, code: 'INVALID_PASSWORD', error: 'A senha deve ter pelo menos 4 caracteres.' };
  }
  return { ok: true, cleanName, key: cleanName.toLowerCase() };
}

export class UserStore {
  constructor({
    databaseUrl = '',
    filePath = null,
    sessionSecret = '',
    adminToken = '',
    inviteCode = '',
    bootstrapAdmin = null
  } = {}) {
    this.databaseUrl = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
    this.filePath = filePath;
    this.adminToken = typeof adminToken === 'string' ? adminToken.trim() : '';
    this.inviteCode = typeof inviteCode === 'string' ? inviteCode.trim() : '';
    this.bootstrapAdmin = bootstrapAdmin;
    this.sessionSecret =
      sessionSecret ||
      crypto
        .createHash('sha256')
        .update(`openspeak-session:${this.adminToken || crypto.randomBytes(16).toString('hex')}`)
        .digest('hex');

    this.pool = null;
    this.storageType = this.databaseUrl ? 'postgresql' : this.filePath ? 'json' : 'memory';
    this.accounts = new Map(); // usernameLower -> { username, passwordHash, role, createdAt }
    this.bans = new Map(); // ip -> { ip, nickname, reason, by, bannedAt }
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;

    if (this.databaseUrl) {
      const isLocalPg = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(this.databaseUrl) && !/sslmode=require/i.test(this.databaseUrl);
      this.pool = new Pool({
        connectionString: this.databaseUrl,
        ssl: isLocalPg ? false : { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 30000
      });

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_users (
          username_lower TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          created_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_bans (
          ip TEXT PRIMARY KEY,
          nickname TEXT NOT NULL,
          reason TEXT NOT NULL,
          banned_by TEXT NOT NULL,
          banned_at BIGINT NOT NULL
        );
      `);

      const usersRes = await this.pool.query(
        'SELECT username_lower, username, password_hash, role, created_at FROM openspeak_users'
      );
      for (const row of usersRes.rows) {
        this.accounts.set(row.username_lower, {
          username: row.username,
          passwordHash: row.password_hash,
          role: VALID_ROLES.has(row.role) ? row.role : 'user',
          createdAt: Number(row.created_at) || Date.now()
        });
      }

      const bansRes = await this.pool.query(
        'SELECT ip, nickname, reason, banned_by, banned_at FROM openspeak_bans'
      );
      for (const row of bansRes.rows) {
        this.bans.set(row.ip, {
          ip: row.ip,
          nickname: row.nickname,
          reason: row.reason,
          by: row.banned_by,
          bannedAt: Number(row.banned_at) || Date.now()
        });
      }

      this.storageType = 'postgresql';
    } else {
      this.loadJson();
      this.storageType = this.filePath ? 'json' : 'memory';
    }

    if (this.bootstrapAdmin?.username && this.bootstrapAdmin?.password) {
      const clean = normalizeUsername(this.bootstrapAdmin.username);
      const key = clean.toLowerCase();
      if (key && !this.accounts.has(key)) {
        const acc = {
          username: clean.slice(0, 24),
          passwordHash: hashPassword(String(this.bootstrapAdmin.password)),
          role: 'admin',
          createdAt: Date.now()
        };
        this.accounts.set(key, acc);
        await this.persistAccount(key, acc);
      }
    }

    this.initialized = true;
  }

  async close() {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }

  loadJson() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      const list = Array.isArray(parsed?.users) ? parsed.users : [];
      for (const item of list) {
        if (!item?.username || !item?.passwordHash) continue;
        const key = String(item.username).toLowerCase();
        this.accounts.set(key, {
          username: String(item.username),
          passwordHash: String(item.passwordHash),
          role: VALID_ROLES.has(item.role) ? item.role : 'user',
          createdAt: Number(item.createdAt) || Date.now()
        });
      }
      const bans = Array.isArray(parsed?.bans) ? parsed.bans : [];
      for (const b of bans) {
        if (!b?.ip) continue;
        this.bans.set(String(b.ip), {
          ip: String(b.ip),
          nickname: String(b.nickname || 'Desconhecido'),
          reason: String(b.reason || 'Banido'),
          by: String(b.by || 'Admin'),
          bannedAt: Number(b.bannedAt) || Date.now()
        });
      }
    } catch (err) {
      console.warn('Aviso ao ler arquivo de contas:', err.message);
    }
  }

  saveJson() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      users: Array.from(this.accounts.values()),
      bans: Array.from(this.bans.values())
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.filePath);
  }

  async persistAccount(key, acc) {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_users (username_lower, username, password_hash, role, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (username_lower)
         DO UPDATE SET username = EXCLUDED.username, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role`,
        [key, acc.username, acc.passwordHash, acc.role, acc.createdAt]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteAccount(key) {
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_users WHERE username_lower = $1', [key]);
    } else {
      this.saveJson();
    }
  }

  async persistBan(entry) {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_bans (ip, nickname, reason, banned_by, banned_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (ip)
         DO UPDATE SET nickname = EXCLUDED.nickname, reason = EXCLUDED.reason, banned_by = EXCLUDED.banned_by, banned_at = EXCLUDED.banned_at`,
        [entry.ip, entry.nickname, entry.reason, entry.by, entry.bannedAt]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteBan(ip) {
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_bans WHERE ip = $1', [ip]);
    } else {
      this.saveJson();
    }
  }

  signSessionToken(usernameLower) {
    const payload = Buffer.from(
      JSON.stringify({
        u: usernameLower,
        exp: Date.now() + 1000 * 60 * 60 * 24 * 30 // 30 dias
      })
    ).toString('base64url');

    const sig = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url');

    return `${payload}.${sig}`;
  }

  verifySessionToken(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url');

    if (!safeEquals(sig, expectedSig)) return null;

    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
      if (!data?.u || typeof data.exp !== 'number' || Date.now() > data.exp) return null;
      const account = this.accounts.get(String(data.u).toLowerCase());
      if (!account) return null;
      return this.serializeAccount(account);
    } catch {
      return null;
    }
  }

  async register({ username, password, adminToken = '', inviteCode = '' }) {
    const check = validateUsernameAndPassword(username, password);
    if (!check.ok) return check;

    if (this.accounts.has(check.key)) {
      return { ok: false, code: 'USERNAME_TAKEN', error: 'Este nome de usuário já está cadastrado.' };
    }

    const validAdminToken = Boolean(adminToken && this.adminToken && safeEquals(adminToken.trim(), this.adminToken));
    if (adminToken && adminToken.trim() && !validAdminToken) {
      return { ok: false, code: 'INVALID_ADMIN_TOKEN', error: 'Código de Administrador inválido.' };
    }

    if (this.inviteCode && !validAdminToken) {
      if (!inviteCode || !safeEquals(String(inviteCode).trim(), this.inviteCode)) {
        return { ok: false, code: 'INVALID_INVITE_CODE', error: 'Código de convite inválido para este servidor.' };
      }
    }

    const account = {
      username: check.cleanName,
      passwordHash: hashPassword(password),
      role: validAdminToken ? 'admin' : 'user',
      createdAt: Date.now()
    };

    this.accounts.set(check.key, account);
    await this.persistAccount(check.key, account);

    return {
      ok: true,
      token: this.signSessionToken(check.key),
      user: this.serializeAccount(account)
    };
  }

  async adminCreateAccount({ username, password, role = 'user' }) {
    const check = validateUsernameAndPassword(username, password);
    if (!check.ok) return check;

    if (!VALID_ROLES.has(role)) {
      return { ok: false, code: 'INVALID_ROLE', error: 'Cargo inválido.' };
    }
    if (this.accounts.has(check.key)) {
      return { ok: false, code: 'USERNAME_TAKEN', error: 'Este nome de usuário já está cadastrado.' };
    }

    const account = {
      username: check.cleanName,
      passwordHash: hashPassword(password),
      role,
      createdAt: Date.now()
    };

    this.accounts.set(check.key, account);
    await this.persistAccount(check.key, account);
    return { ok: true, account: this.serializeAccount(account) };
  }

  login({ username, password }) {
    const cleanName = normalizeUsername(username);
    const key = cleanName.toLowerCase();
    const account = this.accounts.get(key);
    if (!account || !verifyPassword(password, account.passwordHash)) {
      return { ok: false, code: 'INVALID_CREDENTIALS', error: 'Usuário ou senha incorretos.' };
    }

    return {
      ok: true,
      token: this.signSessionToken(key),
      user: this.serializeAccount(account)
    };
  }

  getAccount(username) {
    if (!username) return null;
    const acc = this.accounts.get(String(username).toLowerCase());
    return acc ? this.serializeAccount(acc) : null;
  }

  async setRole(username, nextRole) {
    if (!VALID_ROLES.has(nextRole)) {
      return { ok: false, code: 'INVALID_ROLE', error: 'Cargo inválido. Use user, mod ou admin.' };
    }
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    acc.role = nextRole;
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async resetPassword(username, newPassword) {
    if (typeof newPassword !== 'string' || newPassword.length < 4 || newPassword.length > 64) {
      return { ok: false, code: 'INVALID_PASSWORD', error: 'A nova senha deve ter pelo menos 4 caracteres.' };
    }
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    acc.passwordHash = hashPassword(newPassword);
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async deleteAccount(username) {
    const key = String(username || '').toLowerCase();
    if (!this.accounts.has(key)) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    this.accounts.delete(key);
    await this.persistDeleteAccount(key);
    return { ok: true };
  }

  listAccounts() {
    const order = { admin: 0, mod: 1, user: 2 };
    return Array.from(this.accounts.values())
      .map((a) => this.serializeAccount(a))
      .sort((a, b) => {
        if (order[a.role] !== order[b.role]) return order[a.role] - order[b.role];
        return a.username.localeCompare(b.username, 'pt-BR');
      });
  }

  async addBan(ip, { nickname = 'Desconhecido', reason = 'Banido por um administrador.', by = 'Admin' } = {}) {
    if (!ip || ip === 'unknown') return null;
    const entry = {
      ip: String(ip).trim(),
      nickname: normalizeUsername(nickname).slice(0, 24) || 'Desconhecido',
      reason: normalizeUsername(reason).slice(0, 120) || 'Banido por um administrador.',
      by: normalizeUsername(by).slice(0, 24) || 'Admin',
      bannedAt: Date.now()
    };
    this.bans.set(entry.ip, entry);
    await this.persistBan(entry);
    return entry;
  }

  async removeBan(ip) {
    const existed = this.bans.delete(ip);
    if (existed) {
      await this.persistDeleteBan(ip);
    }
    return existed;
  }

  getBan(ip) {
    return this.bans.get(ip) || null;
  }

  listBans() {
    return Array.from(this.bans.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }

  serializeAccount(account) {
    return {
      username: account.username,
      role: account.role,
      createdAt: account.createdAt
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

export const VALID_ROLES = new Set(['user', 'mod', 'admin']);

export const MOD_PERMISSION_KEYS = [
  'moveUsers',
  'serverMute',
  'kickUsers',
  'banUsers',
  'deleteTempChannels',
  'manageChannels'
];

export const DEFAULT_MOD_PERMISSIONS = {
  moveUsers: true,
  serverMute: true,
  kickUsers: true,
  banUsers: false,
  deleteTempChannels: true,
  manageChannels: false
};

export function sanitizeModPermissions(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const result = {};
  for (const key of MOD_PERMISSION_KEYS) {
    result[key] = typeof src[key] === 'boolean' ? src[key] : DEFAULT_MOD_PERMISSIONS[key];
  }
  return result;
}

export function resolvePermissions(role, customPerms = null) {
  if (role === 'admin') {
    const all = {};
    for (const key of MOD_PERMISSION_KEYS) all[key] = true;
    return all;
  }
  if (role === 'mod') {
    return sanitizeModPermissions(customPerms);
  }
  const none = {};
  for (const key of MOD_PERMISSION_KEYS) none[key] = false;
  return none;
}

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
    this.accounts = new Map(); // usernameLower -> { username, passwordHash, role, permissions, createdAt }
    this.bans = new Map(); // ip -> { ip, nickname, reason, by, bannedAt }
    this.channels = new Map(); // channelId -> { id, name, description, isCategory, parentId, passwordHash, order, createdAt }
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
          permissions TEXT,
          created_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS permissions TEXT;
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

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_channels (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          is_category BOOLEAN NOT NULL DEFAULT FALSE,
          parent_id TEXT,
          password_hash TEXT,
          sort_order INT NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL
        );
      `);

      const usersRes = await this.pool.query(
        'SELECT username_lower, username, password_hash, role, permissions, created_at FROM openspeak_users'
      );
      for (const row of usersRes.rows) {
        let parsedPerms = null;
        if (row.permissions) {
          try {
            parsedPerms = JSON.parse(row.permissions);
          } catch {}
        }
        const role = VALID_ROLES.has(row.role) ? row.role : 'user';
        this.accounts.set(row.username_lower, {
          username: row.username,
          passwordHash: row.password_hash,
          role,
          permissions: role === 'mod' ? sanitizeModPermissions(parsedPerms) : null,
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

      const chRes = await this.pool.query(
        'SELECT id, name, description, is_category, parent_id, password_hash, sort_order, created_at FROM openspeak_channels ORDER BY sort_order ASC, created_at ASC'
      );
      for (const row of chRes.rows) {
        this.channels.set(row.id, {
          id: row.id,
          name: row.name,
          description: row.description || '',
          isCategory: Boolean(row.is_category),
          parentId: row.parent_id || null,
          passwordHash: row.password_hash || null,
          order: Number(row.sort_order) || 0,
          createdAt: Number(row.created_at) || Date.now()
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
        const role = VALID_ROLES.has(item.role) ? item.role : 'user';
        this.accounts.set(key, {
          username: String(item.username),
          passwordHash: String(item.passwordHash),
          role,
          permissions: role === 'mod' ? sanitizeModPermissions(item.permissions) : null,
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
      const channels = Array.isArray(parsed?.channels) ? parsed.channels : [];
      for (const ch of channels) {
        if (!ch?.id || !ch?.name) continue;
        this.channels.set(String(ch.id), {
          id: String(ch.id),
          name: String(ch.name),
          description: String(ch.description || ''),
          isCategory: Boolean(ch.isCategory),
          parentId: ch.parentId ? String(ch.parentId) : null,
          passwordHash: ch.passwordHash ? String(ch.passwordHash) : null,
          order: Number(ch.order) || 0,
          createdAt: Number(ch.createdAt) || Date.now()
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
      bans: Array.from(this.bans.values()),
      channels: Array.from(this.channels.values())
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.filePath);
  }

  async persistAccount(key, acc) {
    const permsJson = acc.role === 'mod' ? JSON.stringify(sanitizeModPermissions(acc.permissions)) : null;
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_users (username_lower, username, password_hash, role, permissions, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (username_lower)
         DO UPDATE SET username = EXCLUDED.username, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, permissions = EXCLUDED.permissions`,
        [key, acc.username, acc.passwordHash, acc.role, permsJson, acc.createdAt]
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
    if (nextRole === 'mod') {
      acc.permissions = sanitizeModPermissions(acc.permissions);
    } else {
      acc.permissions = null;
    }
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async setPermissions(username, rawPermissions) {
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    if (acc.role !== 'mod') {
      return { ok: false, code: 'NOT_A_MOD', error: 'Permissões personalizadas aplicam-se apenas a Moderadores.' };
    }
    acc.permissions = sanitizeModPermissions(rawPermissions);
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async saveChannel(channel) {
    if (!channel?.id) return;
    const record = {
      id: String(channel.id),
      name: String(channel.name),
      description: String(channel.description || ''),
      isCategory: Boolean(channel.isCategory),
      parentId: channel.parentId ? String(channel.parentId) : null,
      passwordHash: channel.passwordHash ? String(channel.passwordHash) : null,
      order: Number(channel.order) || 0,
      createdAt: Number(channel.createdAt) || Date.now()
    };
    this.channels.set(record.id, record);
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_channels (id, name, description, is_category, parent_id, password_hash, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id)
         DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, is_category = EXCLUDED.is_category,
                       parent_id = EXCLUDED.parent_id, password_hash = EXCLUDED.password_hash, sort_order = EXCLUDED.sort_order`,
        [
          record.id,
          record.name,
          record.description,
          record.isCategory,
          record.parentId,
          record.passwordHash,
          record.order,
          record.createdAt
        ]
      );
    } else {
      this.saveJson();
    }
  }

  async deletePersistedChannel(channelId) {
    this.channels.delete(channelId);
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_channels WHERE id = $1', [channelId]);
    } else {
      this.saveJson();
    }
  }

  listChannels() {
    return Array.from(this.channels.values()).sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return a.createdAt - b.createdAt;
    });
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
      permissions: resolvePermissions(account.role, account.permissions),
      createdAt: account.createdAt
    };
  }
}

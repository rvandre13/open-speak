import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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

export class UserStore {
  constructor({ filePath = null, sessionSecret = '', adminToken = '', inviteCode = '', bootstrapAdmin = null } = {}) {
    this.filePath = filePath;
    this.adminToken = adminToken || '';
    this.inviteCode = inviteCode || '';
    this.sessionSecret =
      sessionSecret ||
      crypto
        .createHash('sha256')
        .update(`openspeak-session:${adminToken || crypto.randomBytes(16).toString('hex')}`)
        .digest('hex');

    this.accounts = new Map(); // usernameLower -> { username, passwordHash, role, createdAt }
    this.load();

    if (bootstrapAdmin?.username && bootstrapAdmin?.password) {
      const key = normalizeUsername(bootstrapAdmin.username).toLowerCase();
      if (key && !this.accounts.has(key)) {
        this.accounts.set(key, {
          username: normalizeUsername(bootstrapAdmin.username).slice(0, 24),
          passwordHash: hashPassword(String(bootstrapAdmin.password)),
          role: 'admin',
          createdAt: Date.now()
        });
        this.save();
      }
    }
  }

  load() {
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
    } catch (err) {
      console.warn('Aviso ao ler arquivo de contas:', err.message);
    }
  }

  save() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      users: Array.from(this.accounts.values())
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.filePath);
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

  register({ username, password, adminToken = '', inviteCode = '' }) {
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

    const key = cleanName.toLowerCase();
    if (this.accounts.has(key)) {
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
      username: cleanName,
      passwordHash: hashPassword(password),
      role: validAdminToken ? 'admin' : 'user',
      createdAt: Date.now()
    };

    this.accounts.set(key, account);
    this.save();

    return {
      ok: true,
      token: this.signSessionToken(key),
      user: this.serializeAccount(account)
    };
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

  setRole(username, nextRole) {
    if (!VALID_ROLES.has(nextRole)) {
      return { ok: false, code: 'INVALID_ROLE', error: 'Cargo inválido. Use user, mod ou admin.' };
    }
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    acc.role = nextRole;
    this.save();
    return { ok: true, account: this.serializeAccount(acc) };
  }

  deleteAccount(username) {
    const key = String(username || '').toLowerCase();
    if (!this.accounts.has(key)) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    this.accounts.delete(key);
    this.save();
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

  serializeAccount(account) {
    return {
      username: account.username,
      role: account.role,
      createdAt: account.createdAt
    };
  }
}

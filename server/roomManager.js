import crypto from 'node:crypto';

const MAX_NICKNAME_LENGTH = 24;
const MAX_CHANNEL_NAME_LENGTH = 32;
const MAX_CHANNEL_DESC_LENGTH = 80;
const MAX_CHAT_LENGTH = 500;
const MAX_CHANNEL_HISTORY = 50;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash) return true;
  if (typeof password !== 'string' || !password.length) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function sanitizeText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLength);
}

export class RoomManager {
  constructor(config = {}) {
    this.maxUsersPerChannel = Number(config.maxUsersPerChannel) || 16;
    this.channels = new Map();
    this.users = new Map();
    this.bans = new Map(); // ip -> { ip, nickname, reason, by, bannedAt }

    const defaults =
      Array.isArray(config.defaultChannels) && config.defaultChannels.length > 0
        ? config.defaultChannels
        : [
            { id: 'lobby', name: 'Lobby', description: 'Sala principal', permanent: true },
            { id: 'squad-1', name: 'Squad 1', description: 'Partida competitiva', permanent: true }
          ];

    defaults.forEach((ch, idx) => {
      const id = sanitizeText(ch.id, 32, `channel-${idx + 1}`);
      this.channels.set(id, {
        id,
        name: sanitizeText(ch.name, MAX_CHANNEL_NAME_LENGTH, `Canal ${idx + 1}`),
        description: sanitizeText(ch.description, MAX_CHANNEL_DESC_LENGTH, ''),
        permanent: ch.permanent !== false,
        isCategory: Boolean(ch.isCategory),
        parentId: ch.parentId ? String(ch.parentId) : null,
        passwordHash: ch.password ? hashPassword(String(ch.password)) : null,
        order: idx,
        createdAt: Date.now(),
        createdBy: 'system',
        users: new Set(),
        messages: []
      });
    });

    this.defaultChannelId =
      Array.from(this.channels.values()).find((c) => !c.isCategory)?.id ||
      this.channels.keys().next().value;
  }

  loadPersistedChannels(records = []) {
    if (!Array.isArray(records) || records.length === 0) return;

    // Primeiro carrega categorias, depois salas para garantir parentId válido
    const categories = records.filter((r) => r && r.isCategory);
    const rooms = records.filter((r) => r && !r.isCategory);

    for (const rec of [...categories, ...rooms]) {
      const id = sanitizeText(rec.id, 48, '');
      const name = sanitizeText(rec.name, MAX_CHANNEL_NAME_LENGTH, '');
      if (!id || !name) continue;
      const parentId =
        !rec.isCategory && rec.parentId && this.channels.get(rec.parentId)?.isCategory
          ? rec.parentId
          : null;

      const existing = this.channels.get(id);
      if (existing) {
        existing.name = name;
        existing.description = sanitizeText(rec.description, MAX_CHANNEL_DESC_LENGTH, existing.description);
        existing.isCategory = Boolean(rec.isCategory);
        existing.parentId = parentId;
        existing.order = Number.isFinite(Number(rec.order)) ? Number(rec.order) : existing.order;
        if (rec.passwordHash !== undefined) existing.passwordHash = rec.passwordHash || null;
      } else {
        this.channels.set(id, {
          id,
          name,
          description: sanitizeText(rec.description, MAX_CHANNEL_DESC_LENGTH, ''),
          permanent: true,
          isCategory: Boolean(rec.isCategory),
          parentId,
          passwordHash: rec.passwordHash || null,
          order: Number.isFinite(Number(rec.order)) ? Number(rec.order) : 100 + this.channels.size,
          createdAt: Number(rec.createdAt) || Date.now(),
          createdBy: 'admin',
          users: new Set(),
          messages: []
        });
      }
    }
  }

  addUser(
    id,
    rawNickname,
    { ip = 'unknown', role = 'user', permissions = null, username = null, channelId = null, password = '' } = {}
  ) {
    const nickname = sanitizeText(rawNickname, MAX_NICKNAME_LENGTH, `Jogador-${id.slice(0, 4)}`);
    let targetChannelId = this.defaultChannelId;
    let passwordRequiredChannel = null;

    if (channelId && this.channels.has(channelId)) {
      const requested = this.channels.get(channelId);
      if (!requested.isCategory && requested.users.size < this.maxUsersPerChannel) {
        if (!requested.passwordHash || verifyPassword(password, requested.passwordHash)) {
          targetChannelId = channelId;
        } else {
          passwordRequiredChannel = this.serializeChannel(requested);
        }
      }
    }

    const validRole = role === 'admin' || role === 'mod' ? role : 'user';
    const user = {
      id,
      username: username || nickname,
      nickname,
      ip,
      role: validRole,
      permissions: permissions || null,
      channelId: targetChannelId,
      muted: false,
      serverMuted: false,
      deafened: false,
      speaking: false,
      joinedAt: Date.now()
    };

    this.users.set(id, user);
    const channel = this.channels.get(targetChannelId);
    if (channel) {
      channel.users.add(id);
    }

    return {
      user: this.serializeUser(user),
      channelId: user.channelId,
      peers: this.getChannelPeers(user.channelId, id),
      messages: this.getChannelMessages(channel),
      passwordRequiredChannel
    };
  }

  banIp(ip, { nickname = 'Desconhecido', reason = 'Banido por um administrador.', by = 'Admin' } = {}) {
    if (!ip || ip === 'unknown') return null;
    const entry = {
      ip,
      nickname: sanitizeText(nickname, MAX_NICKNAME_LENGTH, 'Desconhecido'),
      reason: sanitizeText(reason, 120, 'Banido por um administrador.'),
      by: sanitizeText(by, MAX_NICKNAME_LENGTH, 'Admin'),
      bannedAt: Date.now()
    };
    this.bans.set(ip, entry);
    return entry;
  }

  unbanIp(ip) {
    return this.bans.delete(ip);
  }

  getBan(ip) {
    return this.bans.get(ip) || null;
  }

  listBans() {
    return Array.from(this.bans.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }

  getUserIp(userId) {
    return this.users.get(userId)?.ip || null;
  }

  removeUser(userId) {
    const user = this.users.get(userId);
    if (!user) return null;

    const previousChannelId = user.channelId;
    const channel = this.channels.get(previousChannelId);
    let removedChannelId = null;

    if (channel) {
      channel.users.delete(userId);
      if (!channel.permanent && channel.users.size === 0) {
        this.channels.delete(channel.id);
        removedChannelId = channel.id;
      }
    }

    this.users.delete(userId);
    return {
      user: this.serializeUser(user),
      previousChannelId,
      removedChannelId
    };
  }

  createCategory({ name, description = '', createdBy = null }) {
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido para a categoria.' };
    }
    const cleanDesc = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    const slug =
      cleanName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 18) || 'cat';

    const id = `cat-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const channel = {
      id,
      name: cleanName,
      description: cleanDesc,
      permanent: true,
      isCategory: true,
      parentId: null,
      passwordHash: null,
      order: 100 + this.channels.size,
      createdAt: Date.now(),
      createdBy,
      users: new Set(),
      messages: []
    };

    this.channels.set(id, channel);
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  createChannel({ name, description = '', password = '', createdBy = null, permanent = false, parentId = null }) {
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido para a sala.' };
    }

    let validParentId = null;
    if (parentId) {
      const parent = this.channels.get(parentId);
      if (!parent || !parent.isCategory) {
        return { ok: false, code: 'INVALID_CATEGORY', error: 'Categoria selecionada não existe.' };
      }
      validParentId = parent.id;
    }

    const cleanDesc = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    const cleanPassword = typeof password === 'string' ? password.trim() : '';

    const slug = cleanName
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 18) || 'sala';

    const id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const isPermanent = Boolean(permanent);
    const channel = {
      id,
      name: cleanName,
      description: cleanDesc,
      permanent: isPermanent,
      isCategory: false,
      parentId: validParentId,
      passwordHash: cleanPassword ? hashPassword(cleanPassword) : null,
      order: isPermanent ? 200 + this.channels.size : 1000 + this.channels.size,
      createdAt: Date.now(),
      createdBy,
      users: new Set(),
      messages: []
    };

    this.channels.set(id, channel);
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  renameChannel(channelId, { name, description } = {}) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido.' };
    }
    channel.name = cleanName;
    if (typeof description === 'string') {
      channel.description = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    }
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  moveChannelToCategory(channelId, parentId = null) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    if (channel.isCategory) {
      return { ok: false, code: 'IS_CATEGORY', error: 'Categorias ficam sempre na raiz da árvore.' };
    }
    if (parentId) {
      const parent = this.channels.get(parentId);
      if (!parent || !parent.isCategory) {
        return { ok: false, code: 'INVALID_CATEGORY', error: 'Categoria inválida.' };
      }
      channel.parentId = parent.id;
    } else {
      channel.parentId = null;
    }
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  joinChannel(userId, targetChannelId, password = '', { bypassPassword = false } = {}) {
    const user = this.users.get(userId);
    if (!user) {
      return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };
    }

    const targetChannel = this.channels.get(targetChannelId);
    if (!targetChannel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }

    if (targetChannel.isCategory) {
      return {
        ok: false,
        code: 'IS_CATEGORY',
        error: 'Esta é uma categoria de organização, não uma sala de voz.'
      };
    }

    if (user.channelId === targetChannelId) {
      return {
        ok: true,
        alreadyInChannel: true,
        previousChannelId: targetChannelId,
        channelId: targetChannelId,
        peers: this.getChannelPeers(targetChannelId, userId),
        messages: this.getChannelMessages(targetChannel),
        removedChannelId: null
      };
    }

    if (targetChannel.users.size >= this.maxUsersPerChannel) {
      return { ok: false, code: 'CHANNEL_FULL', error: 'Este canal atingiu o limite de usuários.' };
    }

    if (!bypassPassword && targetChannel.passwordHash && !verifyPassword(password, targetChannel.passwordHash)) {
      return { ok: false, code: 'WRONG_PASSWORD', error: 'Senha incorreta para este canal.' };
    }

    const previousChannelId = user.channelId;
    const previousChannel = this.channels.get(previousChannelId);
    let removedChannelId = null;

    if (previousChannel) {
      previousChannel.users.delete(userId);
      if (!previousChannel.permanent && previousChannel.users.size === 0) {
        this.channels.delete(previousChannel.id);
        removedChannelId = previousChannel.id;
      }
    }

    user.channelId = targetChannelId;
    user.speaking = false;
    targetChannel.users.add(userId);

    return {
      ok: true,
      alreadyInChannel: false,
      previousChannelId,
      channelId: targetChannelId,
      peers: this.getChannelPeers(targetChannelId, userId),
      messages: this.getChannelMessages(targetChannel),
      removedChannelId
    };
  }

  updateUserState(userId, patch = {}) {
    const user = this.users.get(userId);
    if (!user) return null;

    if (typeof patch.muted === 'boolean') {
      user.muted = patch.muted;
      if (user.muted) user.speaking = false;
    }
    if (typeof patch.deafened === 'boolean') {
      user.deafened = patch.deafened;
      if (user.deafened) user.speaking = false;
    }
    if (typeof patch.speaking === 'boolean') {
      user.speaking = !user.muted && !user.serverMuted && !user.deafened && patch.speaking;
    }

    return this.serializeUser(user);
  }

  setUserRole(userId, role, permissions = null) {
    const user = this.users.get(userId);
    if (!user) return null;
    user.role = role === 'admin' || role === 'mod' ? role : 'user';
    if (permissions !== null) {
      user.permissions = permissions;
    }
    return this.serializeUser(user);
  }

  setUserPermissions(userId, permissions) {
    const user = this.users.get(userId);
    if (!user) return null;
    user.permissions = permissions;
    return this.serializeUser(user);
  }

  findUsersByUsername(username) {
    const key = String(username || '').toLowerCase();
    const matches = [];
    for (const user of this.users.values()) {
      if (String(user.username || user.nickname).toLowerCase() === key) {
        matches.push(this.serializeUser(user));
      }
    }
    return matches;
  }

  setServerMuted(userId, serverMuted) {
    const user = this.users.get(userId);
    if (!user) return null;
    user.serverMuted = Boolean(serverMuted);
    if (user.serverMuted) user.speaking = false;
    return this.serializeUser(user);
  }

  deleteChannel(channelId) {
    if (channelId === this.defaultChannelId) {
      return { ok: false, code: 'CANNOT_DELETE_DEFAULT', error: 'Não é possível remover o canal padrão.' };
    }
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }

    const fallbackChannel = this.channels.get(this.defaultChannelId);
    const movedUserIds = Array.from(channel.users);

    for (const uid of movedUserIds) {
      const user = this.users.get(uid);
      if (user) {
        user.channelId = this.defaultChannelId;
        user.speaking = false;
        fallbackChannel?.users.add(uid);
      }
    }

    const detachedChildren = [];
    if (channel.isCategory) {
      for (const ch of this.channels.values()) {
        if (ch.parentId === channelId) {
          ch.parentId = null;
          detachedChildren.push(ch);
        }
      }
    }

    this.channels.delete(channelId);
    return {
      ok: true,
      deletedChannelName: channel.name,
      wasPermanent: Boolean(channel.permanent),
      wasCategory: Boolean(channel.isCategory),
      detachedChildren,
      fallbackChannelId: this.defaultChannelId,
      fallbackChannelName: fallbackChannel?.name || this.defaultChannelId,
      movedUserIds
    };
  }

  updateNickname(userId, rawNickname) {
    const user = this.users.get(userId);
    if (!user) return null;
    const cleaned = sanitizeText(rawNickname, MAX_NICKNAME_LENGTH, '');
    if (!cleaned) return null;
    user.nickname = cleaned;
    return this.serializeUser(user);
  }

  getChannelMessages(channel) {
    if (!channel) return [];
    const now = Date.now();
    channel.messages = channel.messages.filter((m) => {
      if (m.attachment && m.attachment.expiresAt && now >= m.attachment.expiresAt) {
        return Boolean(m.text);
      }
      return true;
    });
    return channel.messages.map((m) => {
      if (m.attachment && m.attachment.expiresAt && now >= m.attachment.expiresAt) {
        return { ...m, attachment: null };
      }
      return m;
    });
  }

  pruneExpiredMedia(mediaId = null) {
    const now = Date.now();
    for (const ch of this.channels.values()) {
      ch.messages = ch.messages
        .map((m) => {
          if (!m.attachment) return m;
          const expired =
            (mediaId && m.attachment.id === mediaId) ||
            (m.attachment.expiresAt && now >= m.attachment.expiresAt);
          if (expired) {
            return m.text ? { ...m, attachment: null } : null;
          }
          return m;
        })
        .filter(Boolean);
    }
  }

  addMessage(userId, rawText, attachment = null) {
    const user = this.users.get(userId);
    if (!user) return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };

    const text = sanitizeText(rawText, MAX_CHAT_LENGTH, '');
    if (!text && !attachment) return { ok: false, code: 'EMPTY_MESSAGE', error: 'Mensagem vazia.' };

    const channel = this.channels.get(user.channelId);
    if (!channel) return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };

    const message = {
      id: crypto.randomBytes(6).toString('hex'),
      channelId: channel.id,
      userId: user.id,
      nickname: user.nickname,
      text,
      attachment: attachment || null,
      timestamp: Date.now()
    };

    channel.messages.push(message);
    if (channel.messages.length > MAX_CHANNEL_HISTORY) {
      channel.messages.shift();
    }

    return { ok: true, channelId: channel.id, message };
  }

  areUsersInSameChannel(userAId, userBId) {
    const a = this.users.get(userAId);
    const b = this.users.get(userBId);
    return Boolean(a && b && a.channelId === b.channelId);
  }

  getChannelPeers(channelId, excludeUserId = null) {
    const channel = this.channels.get(channelId);
    if (!channel) return [];
    const peers = [];
    for (const uid of channel.users) {
      if (uid !== excludeUserId) peers.push(uid);
    }
    return peers;
  }

  getUser(userId) {
    const user = this.users.get(userId);
    return user ? this.serializeUser(user) : null;
  }

  serializeUser(user) {
    return {
      id: user.id,
      username: user.username || user.nickname,
      nickname: user.nickname,
      role: user.role,
      permissions: user.permissions || null,
      channelId: user.channelId,
      muted: user.muted,
      serverMuted: user.serverMuted,
      deafened: user.deafened,
      speaking: user.speaking
    };
  }

  serializeChannel(channel) {
    const users = [];
    for (const uid of channel.users) {
      const u = this.users.get(uid);
      if (u) users.push(this.serializeUser(u));
    }
    return {
      id: channel.id,
      name: channel.name,
      description: channel.description,
      permanent: channel.permanent,
      isCategory: Boolean(channel.isCategory),
      parentId: channel.parentId || null,
      order: channel.order,
      hasPassword: Boolean(channel.passwordHash),
      userCount: users.length,
      maxUsers: this.maxUsersPerChannel,
      users
    };
  }

  getPublicState() {
    const sortedChannels = Array.from(this.channels.values()).sort((a, b) => {
      if (a.permanent !== b.permanent) return a.permanent ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      return a.createdAt - b.createdAt;
    });

    return {
      channels: sortedChannels.map((ch) => this.serializeChannel(ch)),
      totalUsers: this.users.size
    };
  }
}

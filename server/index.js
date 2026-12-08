import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager } from './roomManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  }

  const configuredToken = process.env.ADMIN_TOKEN || fileConfig.adminToken || '';
  const iceServers = Array.isArray(fileConfig.iceServers)
    ? [...fileConfig.iceServers]
    : [{ urls: 'stun:stun.l.google.com:19302' }];

  if (process.env.TURN_URLS) {
    iceServers.push({
      urls: process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined
    });
  }

  return {
    serverName: process.env.SERVER_NAME || fileConfig.serverName || 'Open Speak Server',
    host: process.env.HOST || fileConfig.host || '0.0.0.0',
    port: process.env.PORT !== undefined ? Number(process.env.PORT) : (fileConfig.port ?? 3000),
    adminToken: configuredToken || `os-${crypto.randomBytes(4).toString('hex')}`,
    maxUsersPerChannel: fileConfig.maxUsersPerChannel ?? 16,
    tls: fileConfig.tls || { enabled: false, certPath: '', keyPath: '' },
    iceServers,
    defaultChannels: fileConfig.defaultChannels
  };
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createOpenSpeakServer(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const roomManager = new RoomManager(config);
  const socketsByUserId = new Map();

  const handleHttpRequest = (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (reqUrl.pathname === '/api/health') {
      const state = roomManager.getPublicState();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'ok',
          app: 'Open Speak',
          serverName: config.serverName,
          users: state.totalUsers,
          channels: state.channels.length
        })
      );
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let relativePath = decodeURIComponent(reqUrl.pathname);
    if (relativePath === '/') relativePath = '/index.html';

    const resolvedPath = path.resolve(PUBLIC_DIR, `.${relativePath}`);
    if (!resolvedPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(resolvedPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      fs.createReadStream(resolvedPath).pipe(res);
    });
  };

  let server;
  let protocol = 'http';

  if (config.tls?.enabled && config.tls.certPath && config.tls.keyPath) {
    const cert = fs.readFileSync(path.resolve(ROOT_DIR, config.tls.certPath));
    const key = fs.readFileSync(path.resolve(ROOT_DIR, config.tls.keyPath));
    server = https.createServer({ cert, key }, handleHttpRequest);
    protocol = 'https';
  } else {
    server = http.createServer(handleHttpRequest);
  }

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  function broadcastAll(payload, excludeUserId = null) {
    const serialized = JSON.stringify(payload);
    for (const [uid, client] of socketsByUserId.entries()) {
      if (uid !== excludeUserId && client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function broadcastChannel(channelId, payload, excludeUserId = null) {
    const peers = roomManager.getChannelPeers(channelId, excludeUserId);
    const serialized = JSON.stringify(payload);
    for (const uid of peers) {
      const client = socketsByUserId.get(uid);
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function broadcastState() {
    broadcastAll({ type: 'state', state: roomManager.getPublicState() });
  }

  wss.on('connection', (ws, req) => {
    let userId = null;
    const clientIp = extractClientIp(req);
    ws.isAlive = true;
    ws.missedHeartbeats = 0;

    const existingBan = roomManager.getBan(clientIp);
    if (existingBan) {
      sendJson(ws, {
        type: 'banned',
        reason: existingBan.reason,
        by: existingBan.by
      });
      ws.close(4003, 'Banned');
      return;
    }

    ws.on('pong', () => {
      ws.isAlive = true;
      ws.missedHeartbeats = 0;
    });

    ws.on('message', (raw) => {
      ws.isAlive = true;
      ws.missedHeartbeats = 0;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf-8'));
      } catch {
        sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'Mensagem inválida.' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'ping') {
        sendJson(ws, { type: 'pong', ts: msg.ts });
        return;
      }

      if (msg.type === 'hello') {
        if (!userId) {
          userId = crypto.randomBytes(6).toString('hex');
          socketsByUserId.set(userId, ws);

          const joined = roomManager.addUser(userId, msg.nickname, {
            ip: clientIp,
            channelId: typeof msg.channelId === 'string' ? msg.channelId : null,
            password: typeof msg.password === 'string' ? msg.password : ''
          });

          sendJson(ws, {
            type: 'welcome',
            userId,
            serverName: config.serverName,
            iceServers: config.iceServers,
            currentChannelId: joined.channelId,
            peers: joined.peers,
            messages: joined.messages,
            passwordRequiredChannel: joined.passwordRequiredChannel,
            state: roomManager.getPublicState()
          });

          broadcastChannel(
            joined.channelId,
            { type: 'peer-joined', channelId: joined.channelId, user: joined.user },
            userId
          );
          broadcastState();
        } else if (msg.nickname) {
          const updated = roomManager.updateNickname(userId, msg.nickname);
          if (updated) broadcastState();
        }
        return;
      }

      if (!userId) {
        sendJson(ws, { type: 'error', code: 'NOT_AUTHENTICATED', message: 'Envie hello primeiro.' });
        return;
      }

      switch (msg.type) {
        case 'join-channel': {
          const result = roomManager.joinChannel(userId, msg.channelId, msg.password);
          if (!result.ok) {
            sendJson(ws, { type: 'error', code: result.code, message: result.error, channelId: msg.channelId });
            return;
          }

          if (!result.alreadyInChannel) {
            broadcastChannel(
              result.previousChannelId,
              { type: 'peer-left', channelId: result.previousChannelId, userId },
              userId
            );
            broadcastChannel(
              result.channelId,
              { type: 'peer-joined', channelId: result.channelId, user: roomManager.getUser(userId) },
              userId
            );
          }

          broadcastState();
          sendJson(ws, {
            type: 'channel-joined',
            channelId: result.channelId,
            channelName: roomManager.channels.get(result.channelId)?.name || result.channelId,
            peers: result.peers,
            messages: result.messages
          });
          break;
        }

        case 'create-channel': {
          const created = roomManager.createChannel({
            name: msg.name,
            description: msg.description,
            password: msg.password,
            createdBy: userId
          });

          if (!created.ok) {
            sendJson(ws, { type: 'error', code: created.code, message: created.error });
            return;
          }

          broadcastState();

          if (msg.autoJoin !== false) {
            const joinRes = roomManager.joinChannel(userId, created.channel.id, msg.password);
            if (joinRes.ok && !joinRes.alreadyInChannel) {
              broadcastChannel(
                joinRes.previousChannelId,
                { type: 'peer-left', channelId: joinRes.previousChannelId, userId },
                userId
              );
              broadcastState();
              sendJson(ws, {
                type: 'channel-joined',
                channelId: joinRes.channelId,
                channelName: created.channel.name,
                peers: joinRes.peers,
                messages: joinRes.messages
              });
            }
          }
          break;
        }

        case 'user-state': {
          const prev = roomManager.getUser(userId);
          const updated = roomManager.updateUserState(userId, msg);
          if (!updated || !prev) return;

          const onlySpeakingChanged =
            prev.muted === updated.muted &&
            prev.deafened === updated.deafened &&
            prev.speaking !== updated.speaking;

          if (onlySpeakingChanged) {
            broadcastAll({
              type: 'speaking',
              userId,
              speaking: updated.speaking
            });
          } else {
            broadcastState();
          }
          break;
        }

        case 'chat': {
          const result = roomManager.addMessage(userId, msg.text);
          if (!result.ok) {
            sendJson(ws, { type: 'error', code: result.code, message: result.error });
            return;
          }
          broadcastChannel(result.channelId, {
            type: 'chat',
            channelId: result.channelId,
            message: result.message
          });
          break;
        }

        case 'signal': {
          const targetId = msg.targetId;
          if (!targetId || !msg.data) return;
          if (!roomManager.areUsersInSameChannel(userId, targetId)) return;

          const targetWs = socketsByUserId.get(targetId);
          if (targetWs) {
            sendJson(targetWs, {
              type: 'signal',
              fromId: userId,
              data: msg.data
            });
          }
          break;
        }

        case 'auth-admin': {
          const token = typeof msg.token === 'string' ? msg.token.trim() : '';
          if (!safeTokenEquals(token, config.adminToken)) {
            sendJson(ws, {
              type: 'error',
              code: 'INVALID_ADMIN_TOKEN',
              message: 'Token de administrador inválido.'
            });
            return;
          }
          const promoted = roomManager.setUserRole(userId, 'admin');
          sendJson(ws, { type: 'admin-auth', ok: true, role: promoted?.role || 'admin' });
          broadcastState();
          break;
        }

        case 'admin-action': {
          const actor = roomManager.getUser(userId);
          if (!actor || actor.role !== 'admin') {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Apenas administradores podem executar esta ação.'
            });
            return;
          }

          const action = msg.action;

          if (action === 'kick') {
            const targetId = msg.targetUserId;
            if (!targetId || targetId === userId) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Alvo inválido para kick.' });
              return;
            }
            const targetWs = socketsByUserId.get(targetId);
            const targetUser = roomManager.getUser(targetId);
            if (!targetWs || !targetUser) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
              return;
            }
            const reason =
              typeof msg.reason === 'string' && msg.reason.trim()
                ? msg.reason.trim().slice(0, 120)
                : 'Removido por um administrador.';

            sendJson(targetWs, { type: 'kicked', reason, by: actor.nickname });
            targetWs.close(4001, 'Kicked by admin');
            break;
          }

          if (action === 'ban') {
            const targetId = msg.targetUserId;
            if (!targetId || targetId === userId) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Alvo inválido para ban.' });
              return;
            }
            const targetUser = roomManager.getUser(targetId);
            const targetIp = roomManager.getUserIp(targetId);
            if (!targetUser || !targetIp) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
              return;
            }
            const reason =
              typeof msg.reason === 'string' && msg.reason.trim()
                ? msg.reason.trim().slice(0, 120)
                : 'Banido por um administrador.';

            roomManager.banIp(targetIp, {
              nickname: targetUser.nickname,
              reason,
              by: actor.nickname
            });

            // Desconecta todas as sessões daquele IP banido (exceto o próprio admin em testes localhost)
            for (const [uid, sock] of socketsByUserId.entries()) {
              if (uid === userId) continue;
              if (roomManager.getUserIp(uid) === targetIp) {
                sendJson(sock, { type: 'banned', reason, by: actor.nickname });
                sock.close(4003, 'Banned by admin');
              }
            }
            sendJson(ws, { type: 'bans-list', bans: roomManager.listBans() });
            break;
          }

          if (action === 'list-bans') {
            sendJson(ws, { type: 'bans-list', bans: roomManager.listBans() });
            break;
          }

          if (action === 'unban') {
            const ip = typeof msg.ip === 'string' ? msg.ip.trim() : '';
            roomManager.unbanIp(ip);
            sendJson(ws, { type: 'bans-list', bans: roomManager.listBans() });
            break;
          }

          if (action === 'server-mute') {
            const targetId = msg.targetUserId;
            const targetUser = roomManager.getUser(targetId);
            if (!targetUser) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
              return;
            }
            const nextMuted = typeof msg.value === 'boolean' ? msg.value : !targetUser.serverMuted;
            roomManager.setServerMuted(targetId, nextMuted);
            const targetWs = socketsByUserId.get(targetId);
            if (targetWs) {
              sendJson(targetWs, {
                type: 'server-muted',
                serverMuted: nextMuted,
                by: actor.nickname
              });
            }
            broadcastState();
            break;
          }

          if (action === 'move') {
            const targetId = msg.targetUserId;
            const targetChannelId = msg.targetChannelId;
            const moveRes = roomManager.joinChannel(targetId, targetChannelId, '', { bypassPassword: true });
            if (!moveRes.ok) {
              sendJson(ws, { type: 'error', code: moveRes.code, message: moveRes.error });
              return;
            }
            if (!moveRes.alreadyInChannel) {
              broadcastChannel(
                moveRes.previousChannelId,
                { type: 'peer-left', channelId: moveRes.previousChannelId, userId: targetId },
                targetId
              );
              broadcastChannel(
                moveRes.channelId,
                { type: 'peer-joined', channelId: moveRes.channelId, user: roomManager.getUser(targetId) },
                targetId
              );
              broadcastState();
              const targetWs = socketsByUserId.get(targetId);
              if (targetWs) {
                sendJson(targetWs, {
                  type: 'channel-joined',
                  channelId: moveRes.channelId,
                  channelName: roomManager.channels.get(moveRes.channelId)?.name || moveRes.channelId,
                  peers: moveRes.peers,
                  messages: moveRes.messages,
                  movedBy: actor.nickname
                });
              }
            }
            break;
          }

          if (action === 'set-role') {
            const targetId = msg.targetUserId;
            if (!targetId || targetId === userId) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Alvo inválido.' });
              return;
            }
            const nextRole = msg.value === 'admin' ? 'admin' : 'user';
            const updated = roomManager.setUserRole(targetId, nextRole);
            if (!updated) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
              return;
            }
            const targetWs = socketsByUserId.get(targetId);
            if (targetWs) {
              sendJson(targetWs, {
                type: 'admin-auth',
                ok: true,
                role: updated.role,
                by: actor.nickname
              });
            }
            broadcastState();
            break;
          }

          if (action === 'delete-channel') {
            const targetChannelId = msg.targetChannelId;
            const delRes = roomManager.deleteChannel(targetChannelId);
            if (!delRes.ok) {
              sendJson(ws, { type: 'error', code: delRes.code, message: delRes.error });
              return;
            }
            broadcastState();
            const fallbackChannel = roomManager.channels.get(delRes.fallbackChannelId);
            for (const movedId of delRes.movedUserIds) {
              const movedWs = socketsByUserId.get(movedId);
              if (movedWs) {
                sendJson(movedWs, {
                  type: 'channel-joined',
                  channelId: delRes.fallbackChannelId,
                  channelName: delRes.fallbackChannelName,
                  peers: roomManager.getChannelPeers(delRes.fallbackChannelId, movedId),
                  messages: fallbackChannel ? [...fallbackChannel.messages] : [],
                  movedBy: `${actor.nickname} (sala removida)`
                });
              }
            }
            break;
          }

          sendJson(ws, { type: 'error', code: 'UNKNOWN_ADMIN_ACTION', message: `Ação inválida: ${action}` });
          break;
        }

        default:
          sendJson(ws, { type: 'error', code: 'UNKNOWN_TYPE', message: `Tipo desconhecido: ${msg.type}` });
      }
    });

    ws.on('close', (code) => {
      if (!userId) return;
      socketsByUserId.delete(userId);
      const removed = roomManager.removeUser(userId);
      if (removed) {
        if (isMainModule) {
          console.log(`[-] ${removed.user.nickname} desconectou (code=${code})`);
        }
        broadcastChannel(removed.previousChannelId, {
          type: 'peer-left',
          channelId: removed.previousChannelId,
          userId
        });
        broadcastState();
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.missedHeartbeats = (client.missedHeartbeats || 0) + 1;
        if (client.missedHeartbeats >= 4) {
          client.terminate();
          continue;
        }
      } else {
        client.missedHeartbeats = 0;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {}
    }
  }, 30000);
  heartbeatInterval.unref();

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : config.port;
    return {
      protocol,
      host: config.host,
      port: actualPort,
      url: `${protocol}://localhost:${actualPort}`
    };
  }

  async function close() {
    clearInterval(heartbeatInterval);
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, wss, roomManager, config, start, close };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  const app = createOpenSpeakServer();
  app
    .start()
    .then(({ url, host, port }) => {
      console.log(`🎙️  Open Speak rodando em ${url} (bind ${host}:${port})`);
      console.log(`🛡️  Token de Administrador: ${app.config.adminToken}`);
    })
    .catch((err) => {
      console.error('Erro ao iniciar Open Speak:', err);
      process.exit(1);
    });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createOpenSpeakServer } from '../server/index.js';

async function registerUser(baseUrl, { username, password = '1234', adminToken = '', inviteCode = '' }) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, adminToken, inviteCode })
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

async function loginUser(baseUrl, { username, password = '1234' }) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

function createClient(wsUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8'));
      const waiterIdx = waiters.findIndex((w) => w.predicate(msg));
      if (waiterIdx !== -1) {
        const [waiter] = waiters.splice(waiterIdx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        send(payload) {
          ws.send(JSON.stringify(payload));
        },
        waitFor(predicate, timeoutMs = 3000) {
          const queuedIdx = queue.findIndex(predicate);
          if (queuedIdx !== -1) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx !== -1) waiters.splice(idx, 1);
              rej(new Error('Timeout esperando mensagem WebSocket'));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        waitClose(timeoutMs = 3000) {
          return new Promise((res, rej) => {
            if (ws.readyState === WebSocket.CLOSED) return res(1000);
            const timer = setTimeout(() => rej(new Error('Timeout esperando close')), timeoutMs);
            ws.once('close', (code) => {
              clearTimeout(timer);
              res(code);
            });
          });
        },
        expectNoMessage(predicate, durationMs = 150) {
          return new Promise((res, rej) => {
            const existing = queue.find(predicate);
            if (existing) {
              rej(new Error(`Mensagem inesperada recebida: ${JSON.stringify(existing)}`));
              return;
            }
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.reject === rej);
              if (idx !== -1) waiters.splice(idx, 1);
              res();
            }, durationMs);
            waiters.push({
              predicate,
              reject: rej,
              timer,
              resolve: (msg) => {
                clearTimeout(timer);
                rej(new Error(`Mensagem inesperada recebida: ${JSON.stringify(msg)}`));
              }
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', res);
            ws.close();
          });
        }
      });
    });

    ws.once('error', reject);
  });
}

test('Open Speak: cadastro, login, WASM, canais com senha, chat e sinalização WebRTC', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'secret-admin-123',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // 1. Health, logo e RNNoise WASM
  const healthRes = await fetch(`${url}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.authRequired, true);

  const logoRes = await fetch(`${url}/assets/logo.png`);
  assert.equal(logoRes.status, 200);

  const joinRes = await fetch(`${url}/join?canal=squad-1`);
  assert.equal(joinRes.status, 200);
  const joinHtml = await joinRes.text();
  assert.match(joinHtml, /openspeak:\/\/connect/);

  const voicesRes = await fetch(`${url}/api/tts/voices`);
  assert.equal(voicesRes.status, 200);
  const voicesJson = await voicesRes.json();
  assert.ok(Array.isArray(voicesJson.voices) && voicesJson.voices.length >= 5);

  const wasmRes = await fetch(`${url}/vendor/rnnoise.wasm`);
  assert.equal(wasmRes.status, 200);
  assert.match(wasmRes.headers.get('content-type') || '', /application\/wasm/);

  // 2. Conexão sem token é rejeitada
  const anon = await createClient(wsUrl);
  anon.send({ type: 'hello', token: 'token-invalido' });
  const authErr = await anon.waitFor((m) => m.type === 'error');
  assert.equal(authErr.code, 'AUTH_REQUIRED');
  assert.equal(await anon.waitClose(), 4002);

  // 3. Cadastro e login de Alice e Bob
  const aliceReg = await registerUser(url, { username: 'Alice', password: 'pass1' });
  assert.equal(aliceReg.status, 201);
  assert.equal(aliceReg.user.role, 'user');

  const dupReg = await registerUser(url, { username: 'alice', password: 'pass2' });
  assert.equal(dupReg.status, 400);
  assert.equal(dupReg.code, 'USERNAME_TAKEN');

  const bobReg = await registerUser(url, { username: 'Bob', password: 'pass2' });
  assert.equal(bobReg.status, 201);

  const bobLogin = await loginUser(url, { username: 'Bob', password: 'pass2' });
  assert.equal(bobLogin.status, 200);

  const alice = await createClient(wsUrl);
  const bob = await createClient(wsUrl);
  t.after(async () => {
    await alice.close();
    await bob.close();
  });

  alice.send({ type: 'hello', token: aliceReg.token });
  const aliceWelcome = await alice.waitFor((m) => m.type === 'welcome');
  assert.equal(aliceWelcome.currentChannelId, 'lobby');
  assert.equal(aliceWelcome.username, 'Alice');

  bob.send({ type: 'hello', token: bobLogin.token });
  const bobWelcome = await bob.waitFor((m) => m.type === 'welcome');
  assert.deepEqual(bobWelcome.peers, [aliceWelcome.userId]);

  // 4. Sinalização WebRTC dentro do mesmo canal
  bob.send({
    type: 'signal',
    targetId: aliceWelcome.userId,
    data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } }
  });
  const signalAtAlice = await alice.waitFor((m) => m.type === 'signal');
  assert.equal(signalAtAlice.fromId, bobWelcome.userId);

  // 5. Canal temporário com senha + isolamento de chat/sinalização
  alice.send({
    type: 'create-channel',
    name: 'Squad Secreto',
    password: 'ggwp',
    autoJoin: true
  });
  const aliceJoinedTemp = await alice.waitFor((m) => m.type === 'channel-joined');
  const tempChannelId = aliceJoinedTemp.channelId;

  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'errada' });
  const wrongPassErr = await bob.waitFor((m) => m.type === 'error');
  assert.equal(wrongPassErr.code, 'WRONG_PASSWORD');

  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'ggwp' });
  const bobJoinedTemp = await bob.waitFor((m) => m.type === 'channel-joined');
  assert.equal(bobJoinedTemp.channelId, tempChannelId);
  const aliceHeardBobJoin = await alice.waitFor((m) => m.type === 'peer-joined' && m.channelId === tempChannelId);
  assert.equal(aliceHeardBobJoin.user?.nickname, 'Bob');

  // Remoção automática ao esvaziar
  alice.send({ type: 'join-channel', channelId: 'lobby' });
  await alice.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  const bobHeardAliceLeave = await bob.waitFor((m) => m.type === 'peer-left' && m.channelId === tempChannelId);
  assert.equal(bobHeardAliceLeave.nickname, 'Alice');
  bob.send({ type: 'join-channel', channelId: 'lobby' });
  await bob.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  const finalState = await alice.waitFor(
    (m) => m.type === 'state' && !m.state.channels.some((c) => c.id === tempChannelId)
  );
  assert.equal(finalState.state.channels.some((c) => c.id === tempChannelId), false);
});

test('Open Speak: hierarquia estrita Admin > Moderador > Usuário e banimento por IP', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'dono-secret',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // Criar 3 contas: Dono (admin), ModUser (será promovido a mod), Comum (user)
  const donoReg = await registerUser(url, { username: 'Dono', password: '1234', adminToken: 'dono-secret' });
  assert.equal(donoReg.user.role, 'admin');

  const modReg = await registerUser(url, { username: 'Moderador1', password: '1234' });
  const comumReg = await registerUser(url, { username: 'JogadorComum', password: '1234' });

  const dono = await createClient(wsUrl);
  const mod = await createClient(wsUrl);
  const comum = await createClient(wsUrl, { 'x-forwarded-for': '198.51.100.77' });
  t.after(async () => {
    await dono.close();
    await mod.close();
    await comum.close();
  });

  dono.send({ type: 'hello', token: donoReg.token, channelId: 'squad-1' });
  const donoWelcome = await dono.waitFor((m) => m.type === 'welcome');
  assert.equal(donoWelcome.role, 'admin');
  assert.equal(donoWelcome.currentChannelId, 'squad-1');

  mod.send({ type: 'hello', token: modReg.token });
  const modWelcome = await mod.waitFor((m) => m.type === 'welcome');

  comum.send({ type: 'hello', token: comumReg.token });
  const comumWelcome = await comum.waitFor((m) => m.type === 'welcome');

  // 1. Usuário comum NÃO pode mover ninguém
  comum.send({ type: 'admin-action', action: 'move', targetUserId: modWelcome.userId, targetChannelId: 'afk' });
  const comumErr = await comum.waitFor((m) => m.type === 'error');
  assert.equal(comumErr.code, 'FORBIDDEN');

  // 2. Admin promove Moderador1 para cargo 'mod'
  dono.send({ type: 'admin-action', action: 'set-role', username: 'Moderador1', value: 'mod' });
  const modPromoted = await mod.waitFor((m) => m.type === 'admin-auth' && m.role === 'mod');
  assert.equal(modPromoted.role, 'mod');

  const accountsList = await dono.waitFor((m) => m.type === 'accounts-list');
  assert.equal(accountsList.accounts.find((a) => a.username === 'Moderador1')?.role, 'mod');

  // 3. Moderador PODE mover e mutar usuário comum
  mod.send({ type: 'admin-action', action: 'move', targetUserId: comumWelcome.userId, targetChannelId: 'squad-2' });
  const comumMoved = await comum.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'squad-2');
  assert.equal(comumMoved.movedBy, 'Moderador1');

  mod.send({ type: 'admin-action', action: 'server-mute', targetUserId: comumWelcome.userId, value: true });
  const comumMuted = await comum.waitFor((m) => m.type === 'server-muted');
  assert.equal(comumMuted.serverMuted, true);

  // 4. Moderador NUNCA tem poder sobre o Admin (mover, mutar, kickar, alterar cargo ou banir)
  for (const forbiddenCmd of [
    { action: 'move', targetUserId: donoWelcome.userId, targetChannelId: 'afk' },
    { action: 'server-mute', targetUserId: donoWelcome.userId, value: true },
    { action: 'kick', targetUserId: donoWelcome.userId },
    { action: 'set-role', username: 'Dono', value: 'user' },
    { action: 'ban', targetUserId: donoWelcome.userId }
  ]) {
    mod.send({ type: 'admin-action', ...forbiddenCmd });
    const denied = await mod.waitFor((m) => m.type === 'error');
    assert.equal(denied.code, 'FORBIDDEN');
  }

  // 5. Admin PODE mover o Moderador e Banir/Desbanir IP do usuário comum
  dono.send({ type: 'admin-action', action: 'move', targetUserId: modWelcome.userId, targetChannelId: 'squad-1' });
  const modMoved = await mod.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'squad-1');
  assert.equal(modMoved.movedBy, 'Dono');

  const comumClosed = comum.waitClose();
  dono.send({ type: 'admin-action', action: 'ban', targetUserId: comumWelcome.userId, reason: 'Teste ban' });
  const bans = await dono.waitFor((m) => m.type === 'bans-list');
  assert.equal(bans.bans.length, 1);
  assert.equal(await comumClosed, 4003);

  // Desbanir libera novamente
  dono.send({ type: 'admin-action', action: 'unban', ip: '198.51.100.77' });
  const emptyBans = await dono.waitFor((m) => m.type === 'bans-list' && m.bans.length === 0);
  assert.equal(emptyBans.bans.length, 0);

  // 6. Admin cria conta direto no banco e redefine senha
  dono.send({
    type: 'admin-action',
    action: 'create-account',
    username: 'AmigoBanco',
    password: 'initpass',
    role: 'mod'
  });
  const afterCreate = await dono.waitFor(
    (m) => m.type === 'accounts-list' && m.accounts.some((a) => a.username === 'AmigoBanco')
  );
  assert.equal(afterCreate.accounts.find((a) => a.username === 'AmigoBanco')?.role, 'mod');

  const firstLogin = await loginUser(url, { username: 'AmigoBanco', password: 'initpass' });
  assert.equal(firstLogin.status, 200);
  assert.equal(firstLogin.user.role, 'mod');

  dono.send({
    type: 'admin-action',
    action: 'reset-password',
    username: 'AmigoBanco',
    newPassword: 'newpass99'
  });
  await dono.waitFor((m) => m.type === 'accounts-list' && /redefinida/i.test(m.notice || ''));

  const oldLoginFail = await loginUser(url, { username: 'AmigoBanco', password: 'initpass' });
  assert.equal(oldLoginFail.status, 401);

  const newLoginOk = await loginUser(url, { username: 'AmigoBanco', password: 'newpass99' });
  assert.equal(newLoginOk.status, 200);
});

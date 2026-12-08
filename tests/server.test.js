import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createOpenSpeakServer } from '../server/index.js';

function createClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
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
        expectNoMessage(predicate, durationMs = 200) {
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

test('Open Speak server: HTTP/WASM, canais, senha, chat e sinalização WebRTC', async (t) => {
  const app = createOpenSpeakServer({ port: 0, host: '127.0.0.1', adminToken: 'secret-admin-123' });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // 1. Health check, HTML e RNNoise WASM
  const healthRes = await fetch(`${url}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.app, 'Open Speak');

  const wasmRes = await fetch(`${url}/vendor/rnnoise.wasm`);
  assert.equal(wasmRes.status, 200);
  assert.match(wasmRes.headers.get('content-type') || '', /application\/wasm/);
  const wasmBytes = await wasmRes.arrayBuffer();
  assert.ok(wasmBytes.byteLength > 50000);

  // 2. Conexão de dois jogadores no Lobby
  const alice = await createClient(wsUrl);
  const bob = await createClient(wsUrl);
  t.after(async () => {
    await alice.close();
    await bob.close();
  });

  alice.send({ type: 'hello', nickname: 'Alice' });
  const aliceWelcome = await alice.waitFor((m) => m.type === 'welcome');
  assert.equal(aliceWelcome.currentChannelId, 'lobby');
  assert.equal(aliceWelcome.peers.length, 0);

  bob.send({ type: 'hello', nickname: 'Bob' });
  const bobWelcome = await bob.waitFor((m) => m.type === 'welcome');
  assert.deepEqual(bobWelcome.peers, [aliceWelcome.userId]);

  const peerJoinedOnAlice = await alice.waitFor((m) => m.type === 'peer-joined');
  assert.equal(peerJoinedOnAlice.user.nickname, 'Bob');

  // 3. Ping / Pong
  alice.send({ type: 'ping', ts: 12345 });
  const pong = await alice.waitFor((m) => m.type === 'pong');
  assert.equal(pong.ts, 12345);

  // 4. Sinalização WebRTC dentro do mesmo canal
  bob.send({
    type: 'signal',
    targetId: aliceWelcome.userId,
    data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } }
  });
  const signalAtAlice = await alice.waitFor((m) => m.type === 'signal');
  assert.equal(signalAtAlice.fromId, bobWelcome.userId);
  assert.equal(signalAtAlice.data.kind, 'offer');

  // 5. Criação de canal temporário protegido por senha
  alice.send({
    type: 'create-channel',
    name: 'Squad Secreto',
    description: 'Ranked',
    password: 'ggwp',
    autoJoin: true
  });
  const aliceJoinedTemp = await alice.waitFor((m) => m.type === 'channel-joined');
  const tempChannelId = aliceJoinedTemp.channelId;
  assert.equal(aliceJoinedTemp.channelName, 'Squad Secreto');
  assert.notEqual(tempChannelId, 'lobby');

  // Sinalização entre canais diferentes deve ser bloqueada
  bob.send({
    type: 'signal',
    targetId: aliceWelcome.userId,
    data: { kind: 'ice', candidate: { candidate: 'fake' } }
  });
  await alice.expectNoMessage((m) => m.type === 'signal', 150);

  // Chat deve ficar isolado ao canal atual
  alice.send({ type: 'chat', text: 'Mensagem secreta' });
  const chatAtAlice = await alice.waitFor((m) => m.type === 'chat');
  assert.equal(chatAtAlice.message.text, 'Mensagem secreta');
  await bob.expectNoMessage((m) => m.type === 'chat', 150);

  // Senha errada é rejeitada
  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'errada' });
  const wrongPassErr = await bob.waitFor((m) => m.type === 'error');
  assert.equal(wrongPassErr.code, 'WRONG_PASSWORD');

  // Senha correta permite entrada
  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'ggwp' });
  const bobJoinedTemp = await bob.waitFor((m) => m.type === 'channel-joined');
  assert.equal(bobJoinedTemp.channelId, tempChannelId);
  assert.deepEqual(bobJoinedTemp.peers, [aliceWelcome.userId]);

  // 6. Remoção automática da sala temporária quando ambos saem
  alice.send({ type: 'join-channel', channelId: 'lobby' });
  await alice.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  bob.send({ type: 'join-channel', channelId: 'lobby' });
  await bob.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  const finalState = await alice.waitFor(
    (m) => m.type === 'state' && !m.state.channels.some((c) => c.id === tempChannelId)
  );
  assert.equal(
    finalState.state.channels.some((c) => c.id === tempChannelId),
    false
  );
});

test('Open Speak server: cargos de administrador, server-mute, mover, apagar sala e kick', async (t) => {
  const app = createOpenSpeakServer({ port: 0, host: '127.0.0.1', adminToken: 'admin-xyz' });
  const { port } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  const admin = await createClient(wsUrl);
  const player = await createClient(wsUrl);
  t.after(async () => {
    await admin.close();
    await player.close();
  });

  admin.send({ type: 'hello', nickname: 'Host' });
  const adminWelcome = await admin.waitFor((m) => m.type === 'welcome');

  player.send({ type: 'hello', nickname: 'Convidado' });
  const playerWelcome = await player.waitFor((m) => m.type === 'welcome');

  // Usuário comum não pode executar ações de admin
  player.send({ type: 'admin-action', action: 'kick', targetUserId: adminWelcome.userId });
  const forbidden = await player.waitFor((m) => m.type === 'error');
  assert.equal(forbidden.code, 'FORBIDDEN');

  // Token errado falha
  admin.send({ type: 'auth-admin', token: 'token-errado' });
  const badToken = await admin.waitFor((m) => m.type === 'error');
  assert.equal(badToken.code, 'INVALID_ADMIN_TOKEN');

  // Token correto autentica como admin
  admin.send({ type: 'auth-admin', token: 'admin-xyz' });
  const authed = await admin.waitFor((m) => m.type === 'admin-auth');
  assert.equal(authed.ok, true);
  assert.equal(authed.role, 'admin');

  // Server mute
  admin.send({ type: 'admin-action', action: 'server-mute', targetUserId: playerWelcome.userId, value: true });
  const srvMuted = await player.waitFor((m) => m.type === 'server-muted');
  assert.equal(srvMuted.serverMuted, true);

  // Mover usuário para outro canal
  admin.send({ type: 'admin-action', action: 'move', targetUserId: playerWelcome.userId, targetChannelId: 'squad-1' });
  const movedMsg = await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'squad-1');
  assert.equal(movedMsg.movedBy, 'Host');

  // Apagar sala move ocupantes de volta para o Lobby
  admin.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: 'squad-1' });
  const returnedToLobby = await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  assert.match(returnedToLobby.movedBy, /Host/);

  // Kick desconecta o jogador com código 4001
  admin.send({ type: 'admin-action', action: 'kick', targetUserId: playerWelcome.userId, reason: 'AFK na partida' });
  const kickedMsg = await player.waitFor((m) => m.type === 'kicked');
  assert.equal(kickedMsg.reason, 'AFK na partida');
  const closeCode = await player.waitClose();
  assert.equal(closeCode, 4001);
});

test('Open Speak server: link direto de canal (?canal=) e banimento/desbanimento por IP', async (t) => {
  const app = createOpenSpeakServer({ port: 0, host: '127.0.0.1', adminToken: 'admin-ban' });
  const { port } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // 1. Entrada direta em squad-2 via channelId no hello
  const admin = await createClient(wsUrl);
  t.after(async () => {
    await admin.close();
  });

  admin.send({ type: 'hello', nickname: 'AdminHost', channelId: 'squad-2' });
  const adminWelcome = await admin.waitFor((m) => m.type === 'welcome');
  assert.equal(adminWelcome.currentChannelId, 'squad-2');

  admin.send({ type: 'auth-admin', token: 'admin-ban' });
  await admin.waitFor((m) => m.type === 'admin-auth');

  // 2. Simula jogador com IP diferente via header X-Forwarded-For
  const trollWs = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.42' } });
  const trollMessages = [];
  await new Promise((res) => trollWs.once('open', res));
  trollWs.on('message', (raw) => trollMessages.push(JSON.parse(raw.toString('utf-8'))));
  trollWs.send(JSON.stringify({ type: 'hello', nickname: 'Troll' }));

  const stateWithTroll = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.users.some((u) => u.nickname === 'Troll'))
  );
  const trollUser = stateWithTroll.state.channels
    .flatMap((c) => c.users)
    .find((u) => u.nickname === 'Troll');

  // Banir Troll por IP
  const trollClosePromise = new Promise((res) => trollWs.once('close', (code) => res(code)));
  admin.send({ type: 'admin-action', action: 'ban', targetUserId: trollUser.id, reason: 'Spam' });

  const bansList = await admin.waitFor((m) => m.type === 'bans-list');
  assert.equal(bansList.bans.length, 1);
  assert.equal(bansList.bans[0].ip, '203.0.113.42');
  assert.equal(await trollClosePromise, 4003);

  // Reconexão do mesmo IP banido deve ser rejeitada com código 4003
  const blockedWs = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.42' } });
  const blockedCode = await new Promise((res) => blockedWs.once('close', (code) => res(code)));
  assert.equal(blockedCode, 4003);

  // Desbanir IP libera reconexão
  admin.send({ type: 'admin-action', action: 'unban', ip: '203.0.113.42' });
  const emptyBans = await admin.waitFor((m) => m.type === 'bans-list' && m.bans.length === 0);
  assert.equal(emptyBans.bans.length, 0);

  const allowedWs = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.42' } });
  await new Promise((res) => allowedWs.once('open', res));
  allowedWs.close();
});

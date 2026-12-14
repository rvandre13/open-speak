function optimizeOpusSdp(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const lines = sdp.split('\r\n');
  let opusPayload = null;

  for (const line of lines) {
    const match = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
    if (match) {
      opusPayload = match[1];
      break;
    }
  }

  if (!opusPayload) return sdp;

  const desiredParams = [
    ['useinbandfec', '1'],
    ['usedtx', '1'],
    ['stereo', '0'],
    ['sprop-stereo', '0'],
    ['maxaveragebitrate', '40000']
  ];

  const fmtpPrefix = `a=fmtp:${opusPayload} `;
  let foundFmtp = false;

  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    foundFmtp = true;
    const rawParams = line.slice(fmtpPrefix.length).split(';').filter(Boolean);
    const paramMap = new Map();
    for (const pair of rawParams) {
      const [k, v] = pair.split('=');
      if (k) paramMap.set(k.trim(), (v ?? '').trim());
    }
    for (const [k, v] of desiredParams) {
      paramMap.set(k, v);
    }
    const serialized = Array.from(paramMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(';');
    return `${fmtpPrefix}${serialized}`;
  });

  if (!foundFmtp) {
    const rtpmapIndex = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
    if (rtpmapIndex !== -1) {
      const serialized = desiredParams.map(([k, v]) => `${k}=${v}`).join(';');
      updated.splice(rtpmapIndex + 1, 0, `${fmtpPrefix}${serialized}`);
    }
  }

  return updated.join('\r\n');
}

export class RtcManager {
  constructor({
    iceServers = [],
    getLocalStream,
    sendSignal,
    onRemoteStream,
    onRemoteScreenStream,
    onRemoteScreenEnded,
    onPeerRemoved,
    onPeerStateChange,
    onPeerStats
  }) {
    this.iceServers = iceServers;
    this.getLocalStream = getLocalStream;
    this.sendSignal = sendSignal;
    this.onRemoteStream = onRemoteStream || (() => {});
    this.onRemoteScreenStream = onRemoteScreenStream || (() => {});
    this.onRemoteScreenEnded = onRemoteScreenEnded || (() => {});
    this.onPeerRemoved = onPeerRemoved || (() => {});
    this.onPeerStateChange = onPeerStateChange || (() => {});
    this.onPeerStats = onPeerStats || (() => {});
    this.peers = new Map(); // peerId -> { pc, iceQueue, remoteStream, remoteScreenStream, screenSenders, ... }
    this.statsTimer = null;
  }

  setIceServers(iceServers) {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = iceServers;
    }
  }

  createPeerConnection(peerId, isInitiator = false) {
    this.removePeer(peerId);

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    });

    const entry = {
      pc,
      isInitiator,
      iceQueue: [],
      remoteStream: null,
      remoteScreenStream: null,
      screenSenders: [],
      negotiating: false,
      pendingNegotiate: false,
      state: 'connecting',
      rttMs: null,
      relayed: false,
      restartAttempts: 0,
      restartTimer: null
    };

    const localStream = this.getLocalStream();
    const audioTracks = localStream ? localStream.getAudioTracks() : [];

    if (audioTracks.length > 0) {
      for (const track of audioTracks) {
        pc.addTrack(track, localStream);
      }
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(peerId, {
          kind: 'ice',
          candidate: event.candidate
        });
      }
    };

    pc.ontrack = (event) => {
      const incomingStream = event.streams && event.streams[0] ? event.streams[0] : null;
      const isScreenTrack =
        event.track.kind === 'video' ||
        Boolean(incomingStream && incomingStream.getVideoTracks().length > 0) ||
        Boolean(
          entry.remoteStream &&
            incomingStream &&
            incomingStream.id &&
            incomingStream.id !== entry.remoteStream.id
        );

      if (isScreenTrack) {
        if (!entry.remoteScreenStream) {
          entry.remoteScreenStream = new MediaStream();
        }
        const alreadyHas = entry.remoteScreenStream.getTracks().some((t) => t.id === event.track.id);
        if (!alreadyHas) {
          // Substitui track antigo do mesmo tipo se houver renegociação
          for (const oldTrack of entry.remoteScreenStream.getTracks()) {
            if (oldTrack.kind === event.track.kind && oldTrack.id !== event.track.id) {
              entry.remoteScreenStream.removeTrack(oldTrack);
            }
          }
          entry.remoteScreenStream.addTrack(event.track);
        }

        if (event.track.kind === 'video') {
          event.track.onended = () => {
            if (!entry.remoteScreenStream) return;
            entry.remoteScreenStream.removeTrack(event.track);
            if (entry.remoteScreenStream.getVideoTracks().length === 0) {
              entry.remoteScreenStream = null;
              this.onRemoteScreenEnded(peerId);
            }
          };
        }

        if (entry.remoteScreenStream.getVideoTracks().length > 0) {
          this.onRemoteScreenStream(peerId, entry.remoteScreenStream);
        }
        return;
      }

      const stream = incomingStream || new MediaStream([event.track]);
      entry.remoteStream = stream;
      this.onRemoteStream(peerId, stream);
    };

    const emitState = () => {
      const s = pc.connectionState || pc.iceConnectionState || 'connecting';
      entry.state = s;
      this.onPeerStateChange(peerId, s);

      if (s === 'connected' || s === 'completed') {
        entry.restartAttempts = 0;
        clearTimeout(entry.restartTimer);
        entry.restartTimer = null;
      } else if (s === 'failed' || s === 'disconnected') {
        this.scheduleIceRestart(peerId, s === 'failed' ? 1200 : 3500);
      }
    };

    pc.onconnectionstatechange = emitState;
    pc.oniceconnectionstatechange = emitState;

    this.peers.set(peerId, entry);
    this.onPeerStateChange(peerId, 'connecting');
    this.ensureStatsLoop();
    return entry;
  }

  ensureStatsLoop() {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      if (this.peers.size === 0) {
        clearInterval(this.statsTimer);
        this.statsTimer = null;
        return;
      }
      this.pollPeerStats();
    }, 2500);
  }

  async pollPeerStats() {
    for (const [peerId, entry] of this.peers.entries()) {
      if (!entry.pc || entry.pc.connectionState === 'closed') continue;
      try {
        const stats = await entry.pc.getStats();
        let activePair = null;

        stats.forEach((report) => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            const pair = stats.get(report.selectedCandidatePairId);
            if (pair) activePair = pair;
          }
        });

        if (!activePair) {
          stats.forEach((report) => {
            if (
              report.type === 'candidate-pair' &&
              (report.nominated || report.state === 'succeeded') &&
              typeof report.currentRoundTripTime === 'number'
            ) {
              activePair = report;
            }
          });
        }

        if (activePair && typeof activePair.currentRoundTripTime === 'number') {
          const rttMs = Math.max(1, Math.round(activePair.currentRoundTripTime * 1000));
          const localCand = activePair.localCandidateId ? stats.get(activePair.localCandidateId) : null;
          const remoteCand = activePair.remoteCandidateId ? stats.get(activePair.remoteCandidateId) : null;
          const relayed =
            localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay';

          entry.rttMs = rttMs;
          entry.relayed = relayed;
          this.onPeerStats(peerId, { rttMs, relayed });
        }
      } catch {}
    }
  }

  getPeerStats(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry || entry.rttMs === null) return null;
    return { rttMs: entry.rttMs, relayed: entry.relayed };
  }

  getAverageVoiceRtt() {
    let sum = 0;
    let count = 0;
    for (const entry of this.peers.values()) {
      if (typeof entry.rttMs === 'number') {
        sum += entry.rttMs;
        count++;
      }
    }
    return count > 0 ? Math.round(sum / count) : null;
  }

  scheduleIceRestart(peerId, delayMs) {
    const entry = this.peers.get(peerId);
    if (!entry || entry.restartTimer || entry.restartAttempts >= 3) return;
    // Evita colisão de ofertas: quem iniciou tenta antes; quem respondeu aguarda um pouco mais
    const stagger = entry.isInitiator ? delayMs : delayMs + 2200;
    entry.restartTimer = setTimeout(async () => {
      entry.restartTimer = null;
      const current = this.peers.get(peerId);
      if (!current) return;
      const st = current.pc.connectionState || current.pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') return;
      current.restartAttempts++;
      try {
        const offer = await current.pc.createOffer({
          iceRestart: true,
          offerToReceiveAudio: true
        });
        const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
        await current.pc.setLocalDescription(tuned);
        this.sendSignal(peerId, { kind: 'offer', sdp: current.pc.localDescription });
      } catch (err) {
        console.warn(`Falha no ICE restart com ${peerId}:`, err);
      }
    }, stagger);
  }

  async connectToPeers(peerIds) {
    this.closeAll();
    for (const peerId of peerIds) {
      await this.initiateOffer(peerId);
    }
  }

  async initiateOffer(peerId) {
    const entry = this.createPeerConnection(peerId, true);
    try {
      const offer = await entry.pc.createOffer({
        offerToReceiveAudio: true
      });
      const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
      await entry.pc.setLocalDescription(tuned);
      this.sendSignal(peerId, { kind: 'offer', sdp: entry.pc.localDescription });
    } catch (err) {
      console.error(`Erro ao criar oferta WebRTC para ${peerId}:`, err);
    }
  }

  async handleSignal(fromId, data) {
    if (!data || !data.kind) return;

    try {
      if (data.kind === 'offer') {
        const entry = this.peers.get(fromId) || this.createPeerConnection(fromId);
        await entry.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await this.flushIceQueue(entry);

        const answer = await entry.pc.createAnswer();
        const tuned = { type: answer.type, sdp: optimizeOpusSdp(answer.sdp) };
        await entry.pc.setLocalDescription(tuned);
        this.sendSignal(fromId, { kind: 'answer', sdp: entry.pc.localDescription });
      } else if (data.kind === 'answer') {
        const entry = this.peers.get(fromId);
        if (!entry) return;
        await entry.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await this.flushIceQueue(entry);
      } else if (data.kind === 'ice') {
        const entry = this.peers.get(fromId);
        if (!entry || !data.candidate) return;
        if (entry.pc.remoteDescription) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } else {
          entry.iceQueue.push(data.candidate);
        }
      }
    } catch (err) {
      console.error(`Erro de sinalização WebRTC com ${fromId}:`, err);
    }
  }

  async flushIceQueue(entry) {
    while (entry.iceQueue.length > 0) {
      const candidate = entry.iceQueue.shift();
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  }

  async attachLocalStreamToExistingPeers() {
    const localStream = this.getLocalStream();
    const audioTrack = localStream?.getAudioTracks()[0];
    if (!audioTrack) return;

    for (const [peerId, entry] of this.peers.entries()) {
      const audioTransceiver = entry.pc
        .getTransceivers()
        .find((t) => t.sender?.track?.kind === 'audio' || t.receiver?.track?.kind === 'audio');
      const audioSender =
        audioTransceiver?.sender || entry.pc.getSenders().find((s) => s.track?.kind === 'audio');

      if (audioSender) {
        if (audioTransceiver && audioTransceiver.direction === 'recvonly') {
          audioTransceiver.direction = 'sendrecv';
          await audioSender.replaceTrack(audioTrack);
          try {
            const offer = await entry.pc.createOffer({ offerToReceiveAudio: true });
            const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
            await entry.pc.setLocalDescription(tuned);
            this.sendSignal(peerId, { kind: 'offer', sdp: entry.pc.localDescription });
          } catch (err) {
            console.error(`Erro ao renegociar microfone com ${peerId}:`, err);
          }
        } else {
          await audioSender.replaceTrack(audioTrack);
        }
      } else {
        entry.pc.addTrack(audioTrack, localStream);
        try {
          const offer = await entry.pc.createOffer({ offerToReceiveAudio: true });
          const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
          await entry.pc.setLocalDescription(tuned);
          this.sendSignal(peerId, { kind: 'offer', sdp: entry.pc.localDescription });
        } catch (err) {
          console.error(`Erro ao renegociar microfone com ${peerId}:`, err);
        }
      }
    }
  }

  async renegotiateAll() {
    for (const [peerId, entry] of this.peers.entries()) {
      try {
        const offer = await entry.pc.createOffer({
          iceRestart: true,
          offerToReceiveAudio: true
        });
        const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
        await entry.pc.setLocalDescription(tuned);
        this.sendSignal(peerId, { kind: 'offer', sdp: entry.pc.localDescription });
      } catch (err) {
        console.warn(`Erro ao renegociar peer ${peerId}:`, err);
      }
    }
  }

  async applyVideoSenderParams(sender, { maxBitrate, maxFramerate } = {}) {
    if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      if (Number.isFinite(maxBitrate) && maxBitrate > 0) {
        params.encodings[0].maxBitrate = Math.round(maxBitrate);
      }
      if (Number.isFinite(maxFramerate) && maxFramerate > 0) {
        params.encodings[0].maxFramerate = Math.round(maxFramerate);
      }
      await sender.setParameters(params);
    } catch (err) {
      console.warn('Aviso ao configurar bitrate/FPS da live:', err);
    }
  }

  async negotiatePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry || !entry.pc || entry.pc.connectionState === 'closed') return;
    if (entry.negotiating) {
      entry.pendingNegotiate = true;
      return;
    }
    entry.negotiating = true;
    try {
      const offer = await entry.pc.createOffer();
      const tuned = { type: offer.type, sdp: optimizeOpusSdp(offer.sdp) };
      await entry.pc.setLocalDescription(tuned);
      this.sendSignal(peerId, { kind: 'offer', sdp: entry.pc.localDescription });
    } catch (err) {
      console.warn(`Erro ao renegociar live com ${peerId}:`, err);
    } finally {
      entry.negotiating = false;
      if (entry.pendingNegotiate) {
        entry.pendingNegotiate = false;
        this.negotiatePeer(peerId);
      }
    }
  }

  async attachScreenToPeer(peerId, screenStream, { maxBitrate, maxFramerate } = {}) {
    const entry = this.peers.get(peerId);
    if (!entry || !entry.pc || !screenStream) return false;

    // Remove senders antigos se já estava enviando para este peer
    if (entry.screenSenders.length > 0) {
      for (const sender of entry.screenSenders) {
        try {
          entry.pc.removeTrack(sender);
        } catch {}
      }
      entry.screenSenders = [];
    }

    const videoTracks = screenStream.getVideoTracks();
    const audioTracks = screenStream.getAudioTracks();
    const orderedTracks = [...videoTracks, ...audioTracks];
    if (orderedTracks.length === 0) return false;

    for (const track of orderedTracks) {
      const sender = entry.pc.addTrack(track, screenStream);
      entry.screenSenders.push(sender);
      if (track.kind === 'video') {
        await this.applyVideoSenderParams(sender, { maxBitrate, maxFramerate });
      }
    }

    await this.negotiatePeer(peerId);
    return true;
  }

  async detachScreenFromPeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry || !entry.pc || entry.screenSenders.length === 0) return;

    for (const sender of entry.screenSenders) {
      try {
        entry.pc.removeTrack(sender);
      } catch {}
    }
    entry.screenSenders = [];
    await this.negotiatePeer(peerId);
  }

  async detachScreenFromAll() {
    const tasks = [];
    for (const [peerId, entry] of this.peers.entries()) {
      if (entry.screenSenders && entry.screenSenders.length > 0) {
        tasks.push(this.detachScreenFromPeer(peerId));
      }
    }
    await Promise.allSettled(tasks);
  }

  async updateScreenEncoding({ maxBitrate, maxFramerate } = {}) {
    const tasks = [];
    for (const entry of this.peers.values()) {
      for (const sender of entry.screenSenders || []) {
        if (sender.track?.kind === 'video') {
          tasks.push(this.applyVideoSenderParams(sender, { maxBitrate, maxFramerate }));
        }
      }
    }
    await Promise.allSettled(tasks);
  }

  clearRemoteScreen(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.remoteScreenStream = null;
  }

  getPeerState(peerId) {
    return this.peers.get(peerId)?.state || null;
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    const hadRemoteScreen = Boolean(entry.remoteScreenStream);
    clearTimeout(entry.restartTimer);
    entry.restartTimer = null;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.oniceconnectionstatechange = null;
    entry.screenSenders = [];
    entry.remoteScreenStream = null;
    try {
      entry.pc.close();
    } catch {}
    this.peers.delete(peerId);
    if (hadRemoteScreen) {
      this.onRemoteScreenEnded(peerId);
    }
    this.onPeerRemoved(peerId);
  }

  closeAll() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
  }
}

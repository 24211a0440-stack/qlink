(() => {
  'use strict';

  const el = {
    pairingView: document.getElementById('pairing-view'),
    workspaceView: document.getElementById('workspace-view'),
    qrBox: document.getElementById('qr-box'),
    pairingStatus: document.getElementById('pairing-status'),
    roomCode: document.getElementById('room-code'),
    copyLinkBtn: document.getElementById('copy-link-btn'),
    joinForm: document.getElementById('join-form'),
    joinInput: document.getElementById('join-input'),
    joinError: document.getElementById('join-error'),
    peerName: document.getElementById('peer-name'),
    safetyCode: document.getElementById('safety-code'),
    timerDisplay: document.getElementById('timer-display'),
    wipeBtn: document.getElementById('wipe-btn'),
    dropzone: document.getElementById('dropzone'),
    fileInput: document.getElementById('file-input'),
    progressWrap: document.getElementById('transfer-progress'),
    progressLabel: document.getElementById('progress-label'),
    progressPct: document.getElementById('progress-pct'),
    progressFill: document.getElementById('progress-fill'),
    feedList: document.getElementById('feed-list'),
    joinStatus: document.getElementById('join-status'),
    toast: document.getElementById('toast'),
    passwordForm: document.getElementById('password-form'),
    passwordInput: document.getElementById('password-input'),
    textForm: document.getElementById('text-form'),
    textInput: document.getElementById('text-input'),
  };

  const CHUNK_SIZE = 64 * 1024;
  const FRAME_JSON = 0x01;
  const FRAME_FILE_CHUNK = 0x02;

  let socket = null;
  let pc = null;
  let dc = null;
  let aesKey = null;
  let ecdhKeyPair = null;
  let isHost = false;
  let currentRoomId = null;
  let shareUrl = '';
  let countdownTimer = null;
  let expiresAt = 0;
  let incomingFile = null;
    const isJoinMode = new URLSearchParams(window.location.search).has('s');
  if (isJoinMode) document.body.classList.add('join-mode');

  function setJoinStatus(text) {
    if (el.joinStatus) el.joinStatus.textContent = text;
  }

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.toast.classList.add('hidden'), 2800);
  }

  function getDeviceLabel() {
    const ua = navigator.userAgent;
    if (/iPhone|iPad/i.test(ua)) return 'iOS Device';
    if (/Android/i.test(ua)) return 'Android Device';
    if (/Mac/i.test(ua)) return 'macOS Browser';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Linux/i.test(ua)) return 'Linux PC';
    return 'Browser Device';
  }

  function toBase64Url(bytes) {
    let bin = '';
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(str) {
    const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function generateAesKey() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
    return { key, raw };
  }

  async function importAesKey(rawBytes) {
    return crypto.subtle.importKey('raw', rawBytes, 'AES-GCM', true, ['encrypt', 'decrypt']);
  }

  async function computeSafetyCode(key) {
    const raw = await crypto.subtle.exportKey('raw', key);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
    return Array.from(hash.slice(0, 2))
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join('');
  }

  async function encryptFrame(typeByte, plainBytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plainBytes);
    const cipher = new Uint8Array(cipherBuf);
    const frame = new Uint8Array(1 + 12 + cipher.length);
    frame[0] = typeByte;
    frame.set(iv, 1);
    frame.set(cipher, 13);
    return frame;
  }

  async function decryptFrame(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const typeByte = bytes[0];
    const iv = bytes.slice(1, 13);
    const cipher = bytes.slice(13);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipher);
    return { typeByte, plainBytes: new Uint8Array(plainBuf) };
  }

  async function fetchIceServers() {
    try {
      const res = await fetch('/api/ice-servers');
      const data = await res.json();
      return data.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }];
    } catch {
      return [{ urls: 'stun:stun.l.google.com:19302' }];
    }
  }

    let signalChain = Promise.resolve();

  async function setupPeerConnection(initiator) {
    const iceServers = await fetchIceServers();
    pc = new RTCPeerConnection({ iceServers });

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        socket.emit('signal', { type: 'ice', candidate: e.candidate });
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log('ICE state:', pc && pc.iceConnectionState);
      if (pc) setJoinStatus(`Connecting... (${pc.iceConnectionState})`);
    };

    pc.onconnectionstatechange = () => {
      console.log('Connection state:', pc && pc.connectionState);
      if (pc && ['failed', 'closed'].includes(pc.connectionState)) {
        handleSessionEnd('Connection closed.');
      }
    };

    if (initiator) {
      dc = pc.createDataChannel('qlink', { ordered: true });
      bindDataChannel(dc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit('signal', { type: 'sdp', description: pc.localDescription });
    } else {
      pc.ondatachannel = (e) => {
        dc = e.channel;
        bindDataChannel(dc);
      };
    }
  }

  async function handleSignal(msg) {
    if (msg.type === 'ecdh-pub') {
      if (!ecdhKeyPair) {
        ecdhKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
        const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ecdhKeyPair.publicKey));
        socket.emit('signal', { type: 'ecdh-pub', key: toBase64Url(pubRaw) });
      }
      const peerPub = await crypto.subtle.importKey(
        'raw',
        fromBase64Url(msg.key),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      aesKey = await crypto.subtle.deriveKey(
        { name: 'ECDH', public: peerPub },
        ecdhKeyPair.privateKey,
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      );
      if (isHost) await setupPeerConnection(true);
    } else if (msg.type === 'sdp') {
      if (!pc) await setupPeerConnection(false);
      await pc.setRemoteDescription(new RTCSessionDescription(msg.description));
      if (msg.description.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('signal', { type: 'sdp', description: pc.localDescription });
      }
    } else if (msg.type === 'ice' && pc) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } catch (err) {
        console.warn('ICE candidate failed:', err);
      }
    }
  }
  function bindDataChannel(channel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 64 * 1024;

    channel.onopen = async () => {
      if (aesKey) {
        el.safetyCode.textContent = await computeSafetyCode(aesKey);
      }
      el.pairingView.classList.add('hidden');
      el.workspaceView.classList.remove('hidden');
      startCountdown();
      toast('Encrypted link established');
    };

    channel.onclose = () => handleSessionEnd('Peer disconnected.');
    channel.onmessage = (e) => handleEncryptedMessage(e.data);
  }

  async function sendJson(obj) {
    if (!dc || dc.readyState !== 'open' || !aesKey) return;
    const encoded = new TextEncoder().encode(JSON.stringify(obj));
    const frame = await encryptFrame(FRAME_JSON, encoded);
    dc.send(frame);
  }

  async function handleEncryptedMessage(data) {
    try {
      const { typeByte, plainBytes } = await decryptFrame(data);
      if (typeByte === FRAME_JSON) {
        const msg = JSON.parse(new TextDecoder().decode(plainBytes));
        if (msg.kind === 'file-start') {
          incomingFile = { name: msg.name, size: msg.size, mime: msg.mime, received: 0, chunks: [] };
          updateProgress(`Receiving ${msg.name}`, 0);
        } else if (msg.kind === 'file-end' && incomingFile) {
          const blob = new Blob(incomingFile.chunks, { type: incomingFile.mime || 'application/octet-stream' });
          addFileFeedItem(incomingFile.name, incomingFile.size, blob, true);
          incomingFile = null;
          el.progressWrap.classList.add('hidden');
        } else if (msg.kind === 'text') {
          const variant = msg.variant === 'password' ? 'password' : 'text';
          addTextFeedItem(variant, String(msg.value || '').slice(0, 10000), true);
          toast(variant === 'password' ? 'Password received' : 'Text received');
        }
      } else if (typeByte === FRAME_FILE_CHUNK && incomingFile) {
        incomingFile.chunks.push(plainBytes);
        incomingFile.received += plainBytes.byteLength;
        const pct = Math.min(100, Math.round((incomingFile.received / incomingFile.size) * 100));
        updateProgress(`Receiving ${incomingFile.name}`, pct);
      }
    } catch {
      toast('Decryption failed. Key mismatch.');
    }
  }

  async function sendFile(file) {
    if (!dc || dc.readyState !== 'open' || !aesKey) return toast('Not connected yet.');
    await sendJson({ kind: 'file-start', name: file.name, size: file.size, mime: file.type });

    let offset = 0;
    while (offset < file.size) {
      if (dc.bufferedAmount > 256 * 1024) {
        await new Promise((r) => dc.addEventListener('bufferedamountlow', r, { once: true }));
      }
      const slice = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      const frame = await encryptFrame(FRAME_FILE_CHUNK, new Uint8Array(slice));
      dc.send(frame);
      offset += slice.byteLength;
      const pct = Math.min(100, Math.round((offset / file.size) * 100));
      updateProgress(`Sending ${file.name}`, pct);
    }

    await sendJson({ kind: 'file-end' });
    el.progressWrap.classList.add('hidden');
    addFileFeedItem(file.name, file.size, null, false);
    toast('File sent.');
  }

  function updateProgress(label, pct) {
    el.progressWrap.classList.remove('hidden');
    el.progressLabel.textContent = label;
    el.progressPct.textContent = `${pct}%`;
    el.progressFill.style.width = `${pct}%`;
  }

  function addFileFeedItem(name, size, blob, incoming) {
    const empty = el.feedList.querySelector('.empty-feed');
    if (empty) empty.remove();

    const item = document.createElement('div');
    item.className = 'feed-item';

    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'body-4';
    title.textContent = name;
    const meta = document.createElement('div');
    meta.className = 'caption-2';
    meta.style.color = 'var(--text-secondary)';
    meta.textContent = `${incoming ? 'Received' : 'Sent'} · ${formatBytes(size)}`;
    info.append(title, meta);
    item.appendChild(info);

    if (incoming && blob) {
      const dlBtn = document.createElement('button');
      dlBtn.className = 'btn btn-primary button-sm';
      dlBtn.type = 'button';
      dlBtn.textContent = 'Save';
      dlBtn.addEventListener('click', () => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      });
      item.appendChild(dlBtn);
    }

    el.feedList.prepend(item);
  }
    async function sendText(variant, value) {
    if (!dc || dc.readyState !== 'open' || !aesKey) return toast('Not connected yet.');
    if (!value) return;
    await sendJson({ kind: 'text', variant, value });
    addTextFeedItem(variant, value, false);
    toast(variant === 'password' ? 'Password sent.' : 'Text sent.');
  }

  function addTextFeedItem(variant, value, incoming) {
    const empty = el.feedList.querySelector('.empty-feed');
    if (empty) empty.remove();

    const isPassword = variant === 'password';
    let revealed = !isPassword;

    const item = document.createElement('div');
    item.className = 'feed-item';

    const info = document.createElement('div');
    info.className = 'feed-main';
    const title = document.createElement('div');
    title.className = 'caption-3';
    title.style.color = 'var(--text-tertiary)';
    title.textContent = `${incoming ? 'Received' : 'Sent'} · ${isPassword ? 'Password' : 'Text'}`;
    const body = document.createElement('div');
    body.className = 'feed-value body-5';
    const render = () => {
      body.textContent = revealed ? value : '•'.repeat(Math.min(value.length, 12));
    };
    render();
    info.append(title, body);

    const actions = document.createElement('div');
    actions.className = 'feed-actions';

    if (isPassword) {
      const showBtn = document.createElement('button');
      showBtn.type = 'button';
      showBtn.className = 'btn btn-secondary button-sm';
      showBtn.textContent = 'Show';
      showBtn.addEventListener('click', () => {
        revealed = !revealed;
        showBtn.textContent = revealed ? 'Hide' : 'Show';
        render();
      });
      actions.appendChild(showBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-primary button-sm';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast('Copied.');
      } catch {
        toast('Copy failed. Select the text manually.');
      }
    });
    actions.appendChild(copyBtn);

    item.append(info, actions);
    el.feedList.prepend(item);
  }
  function startCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
      const left = Math.max(0, expiresAt - Date.now());
      const mins = String(Math.floor(left / 60000)).padStart(2, '0');
      const secs = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
      el.timerDisplay.textContent = `${mins}:${secs}`;
      if (left <= 0) handleSessionEnd('Session expired.');
    }, 1000);
  }

  function handleSessionEnd(reason) {
    document.body.classList.remove('join-mode');
    clearInterval(countdownTimer);
    if (dc) { dc.onclose = null; dc.close(); dc = null; }
    if (pc) { pc.onconnectionstatechange = null; pc.close(); pc = null; }
    aesKey = null;
    ecdhKeyPair = null;
    incomingFile = null;
    el.feedList.innerHTML = '<div class="empty-feed body-6">No files transferred yet. Drop a file above to send it directly.</div>';
    el.workspaceView.classList.add('hidden');
    el.pairingView.classList.remove('hidden');
    toast(reason || 'Session wiped.');
    if (socket && socket.connected) initHostSession();
  }

  function initSocket() {
    if (typeof io === 'undefined') {
      el.pairingStatus.textContent = 'Open http://localhost:3000 (not the HTML file directly).';
      return;
    }

    socket = io();

    socket.on('connect_error', (err) => {
      el.pairingStatus.textContent = `Server connection failed: ${err.message}`;
    });

       socket.on('peer-joined', async ({ deviceLabel, hasKey }) => {
      el.peerName.textContent = deviceLabel;
      el.pairingStatus.textContent = 'Device connected. Setting up encrypted link...';

      if (!hasKey) {
        aesKey = null;
        ecdhKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
        const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ecdhKeyPair.publicKey));
        socket.emit('signal', { type: 'ecdh-pub', key: toBase64Url(pubRaw) });
      } else {
        await setupPeerConnection(true);
      }
    });

       socket.on('signal', (msg) => {
      signalChain = signalChain
        .then(() => handleSignal(msg))
        .catch((err) => console.error('Signal error:', err));
    });

    socket.on('session-ended', ({ reason, roomId }) => {
      if (roomId && currentRoomId && roomId !== currentRoomId) return;
      handleSessionEnd(`Session ${reason}.`);
    });

       const initialParams = new URLSearchParams(window.location.search);
    const initialRoomId = initialParams.get('s');
    const initialKey = window.location.hash.slice(1);
    if (initialRoomId || initialKey) {
      history.replaceState(null, '', window.location.pathname);
    }
    let joinAttempted = false;

    socket.on('disconnect', () => {
      if (!initialRoomId) el.pairingStatus.textContent = 'Connection lost. Reconnecting...';
    });

    socket.on('connect', () => {
      if (initialRoomId) {
        if (joinAttempted) {
          setJoinStatus('Connection dropped. On the other device, refresh the page and scan the new QR code.');
          return;
        }
        joinAttempted = true;
        joinExistingSession(initialRoomId, initialKey);
      } else {
        initHostSession();
      }
    });
  }

  async function initHostSession() {
    try {
      isHost = true;

      if (!window.crypto || !window.crypto.subtle) {
        el.pairingStatus.textContent = 'Use http://localhost:3000 or HTTPS to enable encryption.';
        return;
      }

      const { key, raw } = await generateAesKey();
      aesKey = key;

           const failTimer = setTimeout(() => {
        el.pairingStatus.textContent = 'Server did not respond. Check the terminal, then refresh.';
      }, 6000);

      socket.emit('create-room', (res) => {
        clearTimeout(failTimer);
        if (!res || res.error) {
          el.pairingStatus.textContent = res?.error || 'Could not create room.';
          return;
        }

        currentRoomId = res.roomId;
        expiresAt = Date.now() + res.expiresInMs;
        el.roomCode.textContent = currentRoomId;
        shareUrl = `${window.location.origin}/?s=${currentRoomId}#${toBase64Url(raw)}`;

        if (typeof QRCode === 'undefined') {
          el.qrBox.innerHTML = '<div class="caption-2" style="padding:12px;text-align:center;color:var(--text-secondary);">QR library blocked. Use Manual code or Invite link.</div>';
          el.pairingStatus.textContent = 'Ready (Manual / Invite)';
          return;
        }

        el.qrBox.innerHTML = '';
        new QRCode(el.qrBox, {
          text: shareUrl,
          width: 196,
          height: 196,
          colorDark: '#09090b',
          colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.M
        });
        el.pairingStatus.textContent = 'Waiting for second device';
      });
    } catch (err) {
      console.error('QLink init error:', err);
      el.pairingStatus.textContent = `Init error: ${err.message}`;
    }
  }

    async function joinExistingSession(roomId, hashKey) {
    isHost = false;
    el.joinError.textContent = '';

    if (hashKey) {
      try {
        aesKey = await importAesKey(fromBase64Url(hashKey));
      } catch {
        aesKey = null;
      }
    } else {
      aesKey = null;
    }

    socket.emit('join-room', { roomId, deviceLabel: getDeviceLabel(), hasKey: !!aesKey }, (res) => {
       if (res.error) {
        el.joinError.textContent = res.error;
        toast(res.error);
        if (document.body.classList.contains('join-mode')) {
          setJoinStatus(`${res.error} On the other device, refresh the page and scan the new QR code.`);
        }
        return;
      }
      currentRoomId = roomId.toUpperCase();
      expiresAt = Date.now() + res.remainingMs;
      el.peerName.textContent = 'Host Device';
      el.pairingStatus.textContent = 'Connected. Setting up encryption...';
      setJoinStatus('Paired. Setting up secure link...');

      setTimeout(() => {
        if (el.workspaceView.classList.contains('hidden') && document.body.classList.contains('join-mode')) {
          setJoinStatus('Still connecting. Refresh both devices and scan again. If it keeps failing, the two networks may be blocking direct links.');
        }
      }, 20000);
    });
  }
  // Pairing Mode Switcher (Scan / Manual / Invite)
  const modeBtns = document.querySelectorAll('.mode-btn');
  const modePanels = {
    scan: document.getElementById('mode-scan'),
    manual: document.getElementById('mode-manual'),
    invite: document.getElementById('mode-invite')
  };

  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      modeBtns.forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      Object.entries(modePanels).forEach(([key, panel]) => {
        panel.classList.toggle('hidden', key !== btn.dataset.mode);
      });
    });
  });

  el.copyLinkBtn.addEventListener('click', async () => {
    if (!shareUrl) return toast('Link not ready yet.');
    await navigator.clipboard.writeText(shareUrl);
    toast('Encrypted link copied.');
  });

  el.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = el.joinInput.value.trim().toUpperCase();
    if (code.length !== 6) {
      el.joinError.textContent = 'Enter a valid 6 character code.';
      return;
    }
    joinExistingSession(code, '');
  });

  el.wipeBtn.addEventListener('click', () => {
    if (socket) socket.emit('wipe-session');
    handleSessionEnd('Session wiped.');
  });

  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dropzone.classList.add('dragover');
  });
  el.dropzone.addEventListener('dragleave', () => el.dropzone.classList.remove('dragover'));
  el.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropzone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) sendFile(e.dataTransfer.files[0]);
  });
  el.fileInput.addEventListener('change', () => {
    if (el.fileInput.files[0]) {
      sendFile(el.fileInput.files[0]);
      el.fileInput.value = '';
    }
  });

  initSocket();
    // Send tabs (Password / Text / File)
  const sendTabs = document.querySelectorAll('.send-tab');
  const sendPanels = {
    password: document.getElementById('send-password'),
    text: document.getElementById('send-text'),
    file: document.getElementById('send-file')
  };

  sendTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      sendTabs.forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      Object.entries(sendPanels).forEach(([key, panel]) => {
        panel.classList.toggle('hidden', key !== tab.dataset.send);
      });
    });
  });

  el.passwordForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = el.passwordInput.value;
    if (!value) return;
    await sendText('password', value);
    el.passwordInput.value = '';
  });

  el.textForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = el.textInput.value.trim();
    if (!value) return;
    await sendText('text', value);
    el.textInput.value = '';
  });
})();
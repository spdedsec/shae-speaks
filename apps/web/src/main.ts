import type {
  ApiErrorResponse,
  ClientSignalMessage,
  CreateRoomResponse,
  IceCandidatePayload,
  IceConfigResponse,
  IceServer,
  ServerSignalMessage,
  SessionDescriptionPayload,
} from "../../../packages/shared/src/protocol.js";
import {
  checkCompatibility,
  formatCallTimer,
  parseManualJoin,
  parseRoomFromUrl,
  resolveRemoteStream,
} from "./helpers.js";

type AppView = "home" | "invite" | "call";
type StatusTone = "waiting" | "connecting" | "connected" | "error";

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error("Missing required DOM element: #" + id);
  }
  return el as T;
}

const compatBanner = getEl<HTMLDivElement>("compat-banner");
const viewHome = getEl<HTMLElement>("view-home");
const viewInvite = getEl<HTMLElement>("view-invite");
const viewCall = getEl<HTMLElement>("view-call");

const homeError = getEl<HTMLDivElement>("home-error");
const inviteError = getEl<HTMLDivElement>("invite-error");
const callError = getEl<HTMLDivElement>("call-error");

const btnCreate = getEl<HTMLButtonElement>("btn-create");
const manualJoinForm = getEl<HTMLFormElement>("manual-join-form");
const joinRoomInput = getEl<HTMLInputElement>("join-room-input");
const joinTokenInput = getEl<HTMLInputElement>("join-token-input");
const btnJoinManual = getEl<HTMLButtonElement>("btn-join-manual");

const inviteRoomIdEl = getEl<HTMLElement>("invite-room-id");
const btnJoinInvite = getEl<HTMLButtonElement>("btn-join-invite");
const btnInviteHome = getEl<HTMLButtonElement>("btn-invite-home");

const statusDot = getEl<HTMLSpanElement>("status-dot");
const callStatusEl = getEl<HTMLSpanElement>("call-status");
const callTimerEl = getEl<HTMLDivElement>("call-timer");
const callRoomIdEl = getEl<HTMLElement>("call-room-id");
const btnUnlockAudio = getEl<HTMLButtonElement>("btn-unlock-audio");
const shareBox = getEl<HTMLDivElement>("share-box");
const shareUrlInput = getEl<HTMLInputElement>("share-url");
const btnCopy = getEl<HTMLButtonElement>("btn-copy");
const copyFeedback = getEl<HTMLParagraphElement>("copy-feedback");
const btnMute = getEl<HTMLButtonElement>("btn-mute");
const btnHangup = getEl<HTMLButtonElement>("btn-hangup");
const debugLogEl = getEl<HTMLDivElement>("debug-log");
const remoteAudio = getEl<HTMLAudioElement>("remote-audio");

let activeGeneration = 0;
let ws: WebSocket | null = null;
let pc: RTCPeerConnection | null = null;
let localStream: MediaStream | null = null;
let iceServersCache: IceServer[] = [];
let pendingIceCandidates: IceCandidatePayload[] = [];
let remoteDescriptionSet = false;
let hasJoinedRoom = false;
let isMuted = false;
let isStarting = false;
let callTimerInterval: number | null = null;
let callStartTimeMs = 0;
let inviteTarget: { roomId: string; token: string } | null = null;
let lastJoinSourceView: "home" | "invite" = "home";

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === "string" && err) {
    return err;
  }
  return "Unknown error";
}

function logDebug(message: string): void {
  const now = new Date();
  const hh = now.getHours() < 10 ? "0" + String(now.getHours()) : String(now.getHours());
  const mm = now.getMinutes() < 10 ? "0" + String(now.getMinutes()) : String(now.getMinutes());
  const ss = now.getSeconds() < 10 ? "0" + String(now.getSeconds()) : String(now.getSeconds());
  const line = "[" + hh + ":" + mm + ":" + ss + "] " + message;
  const entry = document.createElement("div");
  entry.textContent = line;
  debugLogEl.appendChild(entry);
  while (debugLogEl.childNodes.length > 100 && debugLogEl.firstChild) {
    debugLogEl.removeChild(debugLogEl.firstChild);
  }
  debugLogEl.scrollTop = debugLogEl.scrollHeight;
}

function showElement(el: HTMLElement): void {
  el.classList.remove("hidden");
}

function hideElement(el: HTMLElement): void {
  el.classList.add("hidden");
}

function showAlert(el: HTMLElement, message: string): void {
  el.textContent = message;
  showElement(el);
}

function clearAlerts(): void {
  homeError.textContent = "";
  inviteError.textContent = "";
  callError.textContent = "";
  hideElement(homeError);
  hideElement(inviteError);
  hideElement(callError);
}

function setView(view: AppView): void {
  hideElement(viewHome);
  hideElement(viewInvite);
  hideElement(viewCall);
  if (view === "home") {
    showElement(viewHome);
  } else if (view === "invite") {
    showElement(viewInvite);
  } else {
    showElement(viewCall);
  }
}

function setCallStatus(text: string, tone: StatusTone): void {
  callStatusEl.textContent = text;
  statusDot.className = "status-dot status-" + tone;
}

function setBusy(busy: boolean): void {
  isStarting = busy;
  btnCreate.disabled = busy;
  btnJoinManual.disabled = busy;
  btnJoinInvite.disabled = busy;
}

function stopCallTimer(): void {
  if (callTimerInterval !== null) {
    window.clearInterval(callTimerInterval);
    callTimerInterval = null;
  }
  callStartTimeMs = 0;
  callTimerEl.textContent = "00:00";
}

function startCallTimer(): void {
  if (callTimerInterval !== null) {
    return;
  }
  callStartTimeMs = Date.now();
  callTimerEl.textContent = "00:00";
  callTimerInterval = window.setInterval(function () {
    const elapsedSec = Math.floor((Date.now() - callStartTimeMs) / 1000);
    callTimerEl.textContent = formatCallTimer(elapsedSec);
  }, 1000);
}

function updateMuteUi(): void {
  btnMute.textContent = isMuted ? "Unmute Mic" : "Mute Mic";
  btnMute.setAttribute("aria-pressed", isMuted ? "true" : "false");
  if (isMuted) {
    btnMute.classList.add("is-active");
  } else {
    btnMute.classList.remove("is-active");
  }
}

/**
 * Safari 12.5.8 / iOS 12.1 requires unlocking HTMLAudioElement synchronously inside
 * the user tap handler before any async boundary (`await`, `fetch`, `getUserMedia`).
 */
function unlockAudioSync(): void {
  try {
    remoteAudio.muted = false;
    remoteAudio.load();
    const playPromise = remoteAudio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(function () {
        // Expected before srcObject is assigned; load() primes iOS audio playback.
      });
    }
    logDebug("Audio element unlocked synchronously");
  } catch (err) {
    logDebug("Audio unlock notice: " + errorMessage(err));
  }
}

function tryPlayRemoteAudio(): void {
  try {
    remoteAudio.muted = false;
    const playPromise = remoteAudio.play();
    if (playPromise && typeof playPromise.then === "function") {
      playPromise.then(
        function () {
          hideElement(btnUnlockAudio);
          logDebug("Remote audio playback started");
        },
        function (err) {
          showElement(btnUnlockAudio);
          logDebug("Remote audio play blocked: " + errorMessage(err));
        },
      );
    } else {
      hideElement(btnUnlockAudio);
    }
  } catch (err) {
    showElement(btnUnlockAudio);
    logDebug("Remote audio play error: " + errorMessage(err));
  }
}

function sendWsMessage(payload: ClientSignalMessage): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(JSON.stringify(payload));
}

function clearRemoteAudio(): void {
  try {
    remoteAudio.pause();
  } catch (_err) {
    // Ignore pause errors on unattached element.
  }
  try {
    remoteAudio.srcObject = null;
  } catch (_err) {
    remoteAudio.removeAttribute("src");
  }
  hideElement(btnUnlockAudio);
}

function cleanupPeerConnection(): void {
  pendingIceCandidates = [];
  remoteDescriptionSet = false;
  stopCallTimer();
  clearRemoteAudio();

  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    try {
      pc.close();
    } catch (_err) {
      // Ignore close errors.
    }
    pc = null;
  }
}

function stopLocalStream(): void {
  if (!localStream) {
    return;
  }
  const tracks = localStream.getTracks();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (track) {
      try {
        track.stop();
      } catch (_err) {
        // Ignore stop errors.
      }
    }
  }
  localStream = null;
}

function endCall(options?: { keepError?: boolean; targetView?: AppView }): void {
  activeGeneration += 1;
  hasJoinedRoom = false;
  setBusy(false);

  cleanupPeerConnection();
  stopLocalStream();

  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Call ended");
      }
    } catch (_err) {
      // Ignore close errors.
    }
    ws = null;
  }

  isMuted = false;
  updateMuteUi();
  hideElement(shareBox);
  shareUrlInput.value = "";
  hideElement(copyFeedback);
  copyFeedback.textContent = "";

  if (!options || !options.keepError) {
    clearAlerts();
  }

  const nextView = options && options.targetView ? options.targetView : "home";
  setView(nextView);
  if (nextView === "home" && window.location.pathname.indexOf("/r/") === 0) {
    try {
      window.history.replaceState(null, "", "/");
    } catch (_err) {
      // Ignore history errors.
    }
    inviteTarget = null;
  }
}

async function flushPendingIceCandidates(generation: number): Promise<void> {
  if (generation !== activeGeneration || !pc || !remoteDescriptionSet) {
    return;
  }
  if (pendingIceCandidates.length === 0) {
    return;
  }
  const queued = pendingIceCandidates.splice(0, pendingIceCandidates.length);
  for (let i = 0; i < queued.length; i += 1) {
    if (generation !== activeGeneration || !pc) {
      return;
    }
    const candidate = queued[i];
    if (!candidate || !candidate.candidate) {
      continue;
    }
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      logDebug("Buffered ICE candidate failed: " + errorMessage(err));
    }
  }
}

function createPeerConnection(generation: number): RTCPeerConnection {
  cleanupPeerConnection();

  const peer = new RTCPeerConnection({
    iceServers: iceServersCache,
  });
  pc = peer;

  if (localStream) {
    const tracks = localStream.getTracks();
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      if (track) {
        peer.addTrack(track, localStream);
      }
    }
  }

  peer.onicecandidate = function (event: RTCPeerConnectionIceEvent): void {
    if (generation !== activeGeneration) {
      return;
    }
    if (!event.candidate || !event.candidate.candidate) {
      return;
    }
    const payload: IceCandidatePayload = {
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid,
      sdpMLineIndex: event.candidate.sdpMLineIndex,
    };
    if (typeof event.candidate.usernameFragment === "string") {
      payload.usernameFragment = event.candidate.usernameFragment;
    }
    sendWsMessage({
      type: "ice:candidate",
      candidate: payload,
    });
  };

  peer.ontrack = function (event: RTCTrackEvent): void {
    if (generation !== activeGeneration) {
      return;
    }
    const stream = resolveRemoteStream(event);
    remoteAudio.srcObject = stream;
    logDebug("Remote audio track attached (streams=" + String(event.streams ? event.streams.length : 0) + ")");
    tryPlayRemoteAudio();
  };

  const handleIceStateChange = function (): void {
    if (generation !== activeGeneration || pc !== peer) {
      return;
    }
    const state = peer.iceConnectionState;
    logDebug("ICE connection state: " + state);
    if (state === "connected" || state === "completed") {
      setCallStatus("Connected", "connected");
      startCallTimer();
    } else if (state === "checking") {
      setCallStatus("Connecting...", "connecting");
    } else if (state === "disconnected") {
      setCallStatus("Reconnecting...", "connecting");
    } else if (state === "failed") {
      setCallStatus("Connection failed", "error");
      showAlert(callError, "Voice connection failed. Check network or firewall and try again.");
    }
  };

  peer.oniceconnectionstatechange = handleIceStateChange;
  peer.onconnectionstatechange = function (): void {
    if (generation !== activeGeneration || pc !== peer) {
      return;
    }
    const state = peer.connectionState;
    logDebug("Peer connection state: " + state);
    if (state === "connected") {
      setCallStatus("Connected", "connected");
      startCallTimer();
    } else if (state === "failed") {
      setCallStatus("Connection failed", "error");
      showAlert(callError, "Voice connection failed.");
    }
  };

  return peer;
}

async function handlePeerJoined(generation: number): Promise<void> {
  if (generation !== activeGeneration) {
    return;
  }
  setCallStatus("Connecting...", "connecting");
  const peer = createPeerConnection(generation);
  const offer = await peer.createOffer();
  if (generation !== activeGeneration || pc !== peer) {
    return;
  }
  await peer.setLocalDescription(offer);
  if (generation !== activeGeneration || !offer.sdp) {
    return;
  }
  sendWsMessage({
    type: "webrtc:offer",
    sdp: {
      type: "offer",
      sdp: offer.sdp,
    },
  });
  logDebug("Sent WebRTC offer");
}

async function handleIncomingOffer(
  generation: number,
  sdp: SessionDescriptionPayload,
): Promise<void> {
  if (generation !== activeGeneration) {
    return;
  }
  setCallStatus("Connecting...", "connecting");
  const peer = pc || createPeerConnection(generation);
  await peer.setRemoteDescription(new RTCSessionDescription(sdp));
  if (generation !== activeGeneration || pc !== peer) {
    return;
  }
  remoteDescriptionSet = true;
  await flushPendingIceCandidates(generation);

  const answer = await peer.createAnswer();
  if (generation !== activeGeneration || pc !== peer) {
    return;
  }
  await peer.setLocalDescription(answer);
  if (generation !== activeGeneration || !answer.sdp) {
    return;
  }
  sendWsMessage({
    type: "webrtc:answer",
    sdp: {
      type: "answer",
      sdp: answer.sdp,
    },
  });
  logDebug("Sent WebRTC answer");
}

async function handleIncomingAnswer(
  generation: number,
  sdp: SessionDescriptionPayload,
): Promise<void> {
  if (generation !== activeGeneration || !pc) {
    return;
  }
  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  if (generation !== activeGeneration || !pc) {
    return;
  }
  remoteDescriptionSet = true;
  await flushPendingIceCandidates(generation);
  logDebug("Applied WebRTC answer");
}

async function handleIncomingIceCandidate(
  generation: number,
  candidate: IceCandidatePayload,
): Promise<void> {
  if (generation !== activeGeneration) {
    return;
  }
  if (!candidate || !candidate.candidate) {
    return;
  }
  if (!pc || !remoteDescriptionSet) {
    pendingIceCandidates.push(candidate);
    return;
  }
  await pc.addIceCandidate(new RTCIceCandidate(candidate));
}

function handleServerSignal(generation: number, msg: ServerSignalMessage): void {
  if (generation !== activeGeneration) {
    return;
  }

  switch (msg.type) {
    case "room:joined": {
      hasJoinedRoom = true;
      setBusy(false);
      callRoomIdEl.textContent = msg.roomId;
      setView("call");
      if (msg.peerCount <= 1) {
        setCallStatus("Waiting for peer...", "waiting");
      } else {
        setCallStatus("Connecting...", "connecting");
      }
      logDebug("Joined room " + msg.roomId + " as " + msg.peerId + " (peers=" + String(msg.peerCount) + ")");
      break;
    }

    case "peer:joined": {
      logDebug("Peer joined: " + msg.peerId);
      if (msg.shouldOffer) {
        handlePeerJoined(generation).catch(function (err) {
          logDebug("Offer negotiation error: " + errorMessage(err));
          showAlert(callError, "Failed to start WebRTC offer: " + errorMessage(err));
        });
      }
      break;
    }

    case "webrtc:offer": {
      logDebug("Received WebRTC offer from " + msg.from);
      handleIncomingOffer(generation, msg.sdp).catch(function (err) {
        logDebug("Offer handling error: " + errorMessage(err));
        showAlert(callError, "Failed to handle WebRTC offer: " + errorMessage(err));
      });
      break;
    }

    case "webrtc:answer": {
      logDebug("Received WebRTC answer from " + msg.from);
      handleIncomingAnswer(generation, msg.sdp).catch(function (err) {
        logDebug("Answer handling error: " + errorMessage(err));
        showAlert(callError, "Failed to handle WebRTC answer: " + errorMessage(err));
      });
      break;
    }

    case "ice:candidate": {
      handleIncomingIceCandidate(generation, msg.candidate).catch(function (err) {
        logDebug("ICE add error: " + errorMessage(err));
      });
      break;
    }

    case "peer:left": {
      logDebug("Peer left: " + msg.peerId);
      cleanupPeerConnection();
      setCallStatus("Peer left — waiting for peer...", "waiting");
      break;
    }

    case "error": {
      logDebug("Signaling error (" + msg.code + "): " + msg.message);
      const returnView: AppView = hasJoinedRoom ? "home" : lastJoinSourceView;
      const targetAlert = returnView === "invite" ? inviteError : homeError;
      const fatal =
        msg.code === "ROOM_NOT_FOUND" ||
        msg.code === "INVALID_TOKEN" ||
        msg.code === "ROOM_FULL" ||
        msg.code === "ROOM_EXPIRED" ||
        !hasJoinedRoom;

      if (fatal) {
        endCall({ keepError: true, targetView: returnView });
        showAlert(targetAlert, msg.message + " (" + msg.code + ")");
      } else {
        showAlert(callError, msg.message + " (" + msg.code + ")");
      }
      break;
    }
  }
}

async function fetchIceServers(): Promise<IceServer[]> {
  const res = await fetch("/api/ice", {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error("Failed to load ICE configuration (HTTP " + String(res.status) + ")");
  }
  const data = (await res.json()) as IceConfigResponse;
  if (!data || !Array.isArray(data.iceServers)) {
    throw new Error("Invalid ICE configuration response");
  }
  return data.iceServers;
}

async function requestRoomCreation(): Promise<CreateRoomResponse> {
  const res = await fetch("/api/rooms", {
    method: "POST",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    let message = "Unable to create room (HTTP " + String(res.status) + ")";
    try {
      const errBody = (await res.json()) as Partial<ApiErrorResponse>;
      if (errBody && typeof errBody.message === "string" && errBody.message) {
        message = errBody.message;
      }
    } catch (_err) {
      // Keep fallback message.
    }
    throw new Error(message);
  }
  return (await res.json()) as CreateRoomResponse;
}

function openSignalingSocket(
  generation: number,
  roomId: string,
  token: string,
  sourceView: "home" | "invite",
): Promise<void> {
  return new Promise(function (resolve, reject) {
    const protocol = window.location.protocol === "https:" ? "wss://" : "ws://";
    const wsUrl = protocol + window.location.host + "/ws?roomId=" + encodeURIComponent(roomId);
    const socket = new WebSocket(wsUrl);
    ws = socket;
    let settled = false;

    socket.onopen = function (): void {
      if (generation !== activeGeneration) {
        socket.close();
        return;
      }
      settled = true;
      logDebug("WebSocket connected");
      sendWsMessage({
        type: "room:join",
        roomId,
        token,
      });
      resolve();
    };

    socket.onmessage = function (event: MessageEvent): void {
      if (generation !== activeGeneration) {
        return;
      }
      if (typeof event.data !== "string") {
        return;
      }
      let parsed: ServerSignalMessage;
      try {
        parsed = JSON.parse(event.data) as ServerSignalMessage;
      } catch (_err) {
        logDebug("Ignored malformed server JSON");
        return;
      }
      handleServerSignal(generation, parsed);
    };

    socket.onerror = function (): void {
      if (generation !== activeGeneration) {
        return;
      }
      logDebug("WebSocket error");
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket signaling connection failed"));
      }
    };

    socket.onclose = function (event: CloseEvent): void {
      if (generation !== activeGeneration) {
        return;
      }
      logDebug("WebSocket closed (code=" + String(event.code) + ")");
      if (!settled) {
        settled = true;
        reject(new Error("Signaling connection closed before joining room"));
        return;
      }
      if (hasJoinedRoom) {
        const targetAlert = callError;
        setCallStatus("Disconnected", "error");
        showAlert(targetAlert, "Signaling connection closed. Tap End Call to leave.");
        cleanupPeerConnection();
      } else {
        const targetAlert = sourceView === "invite" ? inviteError : homeError;
        endCall({ keepError: true, targetView: sourceView });
        showAlert(targetAlert, "Disconnected from signaling server.");
      }
    };
  });
}

async function beginCallSession(params: {
  roomId: string;
  token: string;
  shareUrl: string | null;
  sourceView: "home" | "invite";
}): Promise<void> {
  const compat = checkCompatibility();
  const targetAlert = params.sourceView === "invite" ? inviteError : homeError;
  if (!compat.supported) {
    showAlert(targetAlert, compat.issues.join(" "));
    return;
  }

  clearAlerts();
  lastJoinSourceView = params.sourceView;
  const generation = ++activeGeneration;
  hasJoinedRoom = false;
  setBusy(true);

  try {
    logDebug("Requesting microphone access");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: false,
    });
    if (generation !== activeGeneration) {
      const staleTracks = stream.getTracks();
      for (let i = 0; i < staleTracks.length; i += 1) {
        const staleTrack = staleTracks[i];
        if (staleTrack) {
          staleTrack.stop();
        }
      }
      return;
    }
    localStream = stream;
    isMuted = false;
    updateMuteUi();

    iceServersCache = await fetchIceServers();
    if (generation !== activeGeneration) {
      return;
    }
    logDebug("Loaded " + String(iceServersCache.length) + " ICE server entries");

    if (params.shareUrl) {
      shareUrlInput.value = params.shareUrl;
      showElement(shareBox);
    } else {
      shareUrlInput.value = "";
      hideElement(shareBox);
    }

    await openSignalingSocket(generation, params.roomId, params.token, params.sourceView);
  } catch (err) {
    if (generation !== activeGeneration) {
      return;
    }
    const msg = errorMessage(err);
    logDebug("Join session failed: " + msg);
    endCall({ keepError: true, targetView: params.sourceView });
    showAlert(targetAlert, msg);
  }
}

async function handleCreateRoomClick(): Promise<void> {
  if (isStarting) {
    return;
  }
  unlockAudioSync();
  clearAlerts();

  const compat = checkCompatibility();
  if (!compat.supported) {
    showAlert(homeError, compat.issues.join(" "));
    return;
  }

  setBusy(true);
  try {
    const created = await requestRoomCreation();
    const fullShareUrl = window.location.origin + created.joinPath;
    logDebug("Created room " + created.roomId);
    setBusy(false);
    await beginCallSession({
      roomId: created.roomId,
      token: created.token,
      shareUrl: fullShareUrl,
      sourceView: "home",
    });
  } catch (err) {
    setBusy(false);
    const msg = errorMessage(err);
    logDebug("Create room failed: " + msg);
    showAlert(homeError, msg);
  }
}

function handleManualJoinSubmit(event: Event): void {
  event.preventDefault();
  if (isStarting) {
    return;
  }
  unlockAudioSync();
  clearAlerts();

  const parsed = parseManualJoin(joinRoomInput.value, joinTokenInput.value);
  if (!parsed) {
    showAlert(homeError, "Enter a valid invite link or both a Room ID and Token.");
    return;
  }

  const shareUrl = window.location.origin + "/r/" + parsed.roomId + "#t=" + encodeURIComponent(parsed.token);
  beginCallSession({
    roomId: parsed.roomId,
    token: parsed.token,
    shareUrl,
    sourceView: "home",
  }).catch(function (err) {
    showAlert(homeError, errorMessage(err));
  });
}

function handleInviteJoinClick(): void {
  if (isStarting || !inviteTarget) {
    return;
  }
  unlockAudioSync();
  clearAlerts();

  beginCallSession({
    roomId: inviteTarget.roomId,
    token: inviteTarget.token,
    shareUrl: null,
    sourceView: "invite",
  }).catch(function (err) {
    showAlert(inviteError, errorMessage(err));
  });
}

function copyViaExecCommand(text: string): boolean {
  try {
    shareUrlInput.focus();
    shareUrlInput.select();
    if (typeof shareUrlInput.setSelectionRange === "function") {
      shareUrlInput.setSelectionRange(0, text.length);
    }
    if (document.execCommand("copy")) {
      return true;
    }
  } catch (_err) {
    // Fall back to temporary textarea selection below.
  }

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.contentEditable = "true";
    textarea.readOnly = false;
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "-9999px";
    textarea.style.fontSize = "16px";
    document.body.appendChild(textarea);

    textarea.focus();
    textarea.select();
    if (typeof textarea.setSelectionRange === "function") {
      textarea.setSelectionRange(0, text.length);
    }

    const range = document.createRange();
    range.selectNodeContents(textarea);
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    return document.execCommand("copy");
  } catch (_err) {
    return false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

function showCopyStatus(copied: boolean): void {
  copyFeedback.textContent = copied
    ? "Invite link copied to clipboard."
    : "Tap and hold the link above to copy.";
  showElement(copyFeedback);
}

function handleCopyClick(): void {
  const text = shareUrlInput.value;
  if (!text) {
    return;
  }

  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    navigator.clipboard.writeText(text).then(
      function () {
        showCopyStatus(true);
      },
      function () {
        showCopyStatus(copyViaExecCommand(text));
      },
    );
    return;
  }

  showCopyStatus(copyViaExecCommand(text));
}

function handleMuteClick(): void {
  if (!localStream) {
    return;
  }
  isMuted = !isMuted;
  const audioTracks = localStream.getAudioTracks();
  for (let i = 0; i < audioTracks.length; i += 1) {
    const track = audioTracks[i];
    if (track) {
      track.enabled = !isMuted;
    }
  }
  updateMuteUi();
  logDebug(isMuted ? "Microphone muted" : "Microphone unmuted");
}

function init(): void {
  const compat = checkCompatibility();
  if (!compat.supported) {
    showAlert(compatBanner, compat.issues.join(" "));
  }

  const parsedInvite = parseRoomFromUrl(window.location.href);
  if (parsedInvite) {
    inviteTarget = parsedInvite;
    inviteRoomIdEl.textContent = parsedInvite.roomId;
    setView("invite");
    logDebug("Loaded invite for room " + parsedInvite.roomId);
  } else {
    setView("home");
    if (window.location.pathname.indexOf("/r/") === 0) {
      showAlert(homeError, "Invite link is missing its access token.");
    }
  }

  btnCreate.addEventListener("click", function () {
    handleCreateRoomClick().catch(function (err) {
      showAlert(homeError, errorMessage(err));
    });
  });

  btnJoinManual.addEventListener("click", unlockAudioSync);
  manualJoinForm.addEventListener("submit", handleManualJoinSubmit);

  btnJoinInvite.addEventListener("click", handleInviteJoinClick);

  btnInviteHome.addEventListener("click", function () {
    endCall({ targetView: "home" });
  });

  btnCopy.addEventListener("click", handleCopyClick);

  btnMute.addEventListener("click", handleMuteClick);

  btnHangup.addEventListener("click", function () {
    logDebug("Call ended by user");
    endCall({ targetView: "home" });
  });

  btnUnlockAudio.addEventListener("click", function () {
    try {
      remoteAudio.muted = false;
      const playPromise = remoteAudio.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise.then(
          function () {
            hideElement(btnUnlockAudio);
            logDebug("Remote audio enabled manually");
          },
          function (err) {
            showAlert(callError, "Unable to play audio: " + errorMessage(err));
          },
        );
      } else {
        hideElement(btnUnlockAudio);
      }
    } catch (err) {
      showAlert(callError, "Unable to play audio: " + errorMessage(err));
    }
  });

  window.addEventListener("pagehide", function () {
    endCall({ keepError: true });
  });
}

init();

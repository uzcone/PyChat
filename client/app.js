const WS_URL = "wss://pychat-8gdk.onrender.com/ws";
const SESSION_KEY = "pychat_session_token";

const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");

const authView = document.getElementById("authView");
const authForm = document.getElementById("authForm");
const authTitle = document.getElementById("authTitle");
const authSub = document.getElementById("authSub");
const usernameInput = document.getElementById("usernameInput");
const passwordInput = document.getElementById("passwordInput");
const confirmField = document.getElementById("confirmField");
const confirmPasswordInput = document.getElementById("confirmPasswordInput");
const authError = document.getElementById("authError");
const submitAuthBtn = document.getElementById("submitAuthBtn");
const switchText = document.getElementById("switchText");
const switchModeBtn = document.getElementById("switchModeBtn");

const chatView = document.getElementById("chatView");
const meName = document.getElementById("meName");
const logoutBtn = document.getElementById("logoutBtn");
const generalBtn = document.getElementById("generalBtn");
const onlineUsersList = document.getElementById("onlineUsersList");
const chatTargetTitle = document.getElementById("chatTargetTitle");
const messagesBox = document.getElementById("messagesBox");
const messageForm = document.getElementById("messageForm");
const messageInput = document.getElementById("messageInput");

let socket = null;
let reconnectTimer = null;
let isRegisterMode = false;
let currentUser = null;
let activeRecipient = null;
let allMessages = [];
let onlineUsers = [];

function setConnectionState(state, label) {
  statusPill.classList.remove("connected", "disconnected");
  if (state === "connected") statusPill.classList.add("connected");
  if (state === "disconnected") statusPill.classList.add("disconnected");
  statusText.textContent = label;
}

function setAuthError(msg) {
  authError.textContent = msg || "";
}

function setMode(register) {
  isRegisterMode = register;
  setAuthError("");
  if (register) {
    authTitle.textContent = "Create account";
    authSub.textContent = "Register a new PyChat account";
    confirmField.style.display = "block";
    passwordInput.autocomplete = "new-password";
    submitAuthBtn.textContent = "Create Account";
    switchText.textContent = "Already have an account?";
    switchModeBtn.textContent = "Sign in";
  } else {
    authTitle.textContent = "Welcome back";
    authSub.textContent = "Sign in to continue to PyChat";
    confirmField.style.display = "none";
    passwordInput.autocomplete = "current-password";
    submitAuthBtn.textContent = "Sign In";
    switchText.textContent = "Don't have an account?";
    switchModeBtn.textContent = "Create account";
  }
}

function showChatUI(username) {
  currentUser = username;
  meName.textContent = username;
  authView.style.display = "none";
  chatView.classList.add("active");
  renderOnlineUsers();
  renderMessages();
}

function showAuthUI() {
  currentUser = null;
  activeRecipient = null;
  chatView.classList.remove("active");
  authView.style.display = "grid";
}

function sendJson(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  socket.send(JSON.stringify(payload));
  return true;
}

function renderOnlineUsers() {
  generalBtn.classList.toggle("active", !activeRecipient);
  onlineUsersList.innerHTML = "";

  const others = onlineUsers.filter((u) => u && u !== currentUser);
  for (const user of others) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "user-btn" + (activeRecipient === user ? " active" : "");
    btn.textContent = user;
    btn.addEventListener("click", () => {
      activeRecipient = user;
      chatTargetTitle.textContent = user;
      renderOnlineUsers();
      renderMessages();
    });
    onlineUsersList.appendChild(btn);
  }
}

function renderMessages() {
  messagesBox.innerHTML = "";
  const visible = allMessages.filter((m) => {
    if (!activeRecipient) return !m.to;
    return (
      (m.sender === currentUser && m.to === activeRecipient) ||
      (m.sender === activeRecipient && m.to === currentUser)
    );
  });

  for (const m of visible) {
    const el = document.createElement("div");
    el.className = "msg" + (m.sender === currentUser ? " mine" : "");

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const timeStr = m.time
      ? new Date(m.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    meta.textContent = `${m.sender}${timeStr ? " · " + timeStr : ""}`;

    const text = document.createElement("div");
    text.className = "msg-text";
    text.textContent = m.text;

    el.appendChild(meta);
    el.appendChild(text);
    messagesBox.appendChild(el);
  }
  messagesBox.scrollTop = messagesBox.scrollHeight;
}

function handleServerPacket(data) {
  switch (data.type) {
    case "AUTH_OK":
      if (data.token) localStorage.setItem(SESSION_KEY, data.token);
      setAuthError("");
      showChatUI(data.username);
      break;
    case "AUTH_ERROR":
      setAuthError(data.message || "Xatolik yuz berdi.");
      break;
    case "SESSION_EXPIRED":
      localStorage.removeItem(SESSION_KEY);
      showAuthUI();
      break;
    case "HISTORY":
      allMessages = Array.isArray(data.messages) ? data.messages : [];
      renderMessages();
      break;
    case "MESSAGE":
      if (!allMessages.some((item) => item.id && item.id === data.id)) {
        allMessages.push(data);
        renderMessages();
      }
      break;
    case "ONLINE_USERS":
      onlineUsers = Array.isArray(data.users) ? data.users : [];
      renderOnlineUsers();
      break;
    default:
      break;
  }
}

function connectSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  setConnectionState("", "Connecting...");
  const ws = new WebSocket(WS_URL);
  socket = ws;

  ws.addEventListener("open", () => {
    if (socket !== ws) return;
    setConnectionState("connected", "Connected");
    setAuthError("");
    const savedToken = localStorage.getItem(SESSION_KEY);
    if (savedToken) {
      sendJson({ type: "RESUME_SESSION", token: savedToken });
    }
  });

  ws.addEventListener("message", (event) => {
    if (socket !== ws) return;
    try {
      handleServerPacket(JSON.parse(event.data));
    } catch (_) {}
  });

  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    setConnectionState("disconnected", "Disconnected");
    reconnectTimer = setTimeout(connectSocket, 2500);
  });

  ws.addEventListener("error", () => {
    if (socket !== ws) return;
    setConnectionState("disconnected", "Disconnected");
  });
}

switchModeBtn.addEventListener("click", () => {
  setMode(!isRegisterMode);
});

authForm.addEventListener("submit", (e) => {
  e.preventDefault();
  setAuthError("");

  const username = (usernameInput.value || "").trim().toLowerCase();
  const password = passwordInput.value || "";

  if (!username || !password) {
    setAuthError("Username va parolni kiriting.");
    return;
  }

  if (isRegisterMode) {
    const confirmPw = confirmPasswordInput.value || "";
    if (password !== confirmPw) {
      setAuthError("Parollar bir xil emas.");
      return;
    }
    if (!sendJson({ type: "REGISTER", username, password })) {
      setAuthError("Server bilan aloqa yo'q. Qayta ulanilmoqda...");
      connectSocket();
    }
  } else {
    if (!sendJson({ type: "LOGIN", username, password })) {
      setAuthError("Server bilan aloqa yo'q. Qayta ulanilmoqda...");
      connectSocket();
    }
  }
});

generalBtn.addEventListener("click", () => {
  activeRecipient = null;
  chatTargetTitle.textContent = "General Chat";
  renderOnlineUsers();
  renderMessages();
});

messageForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = (messageInput.value || "").trim();
  if (!text) return;

  if (sendJson({ type: "MESSAGE", to: activeRecipient || "general", text })) {
    messageInput.value = "";
  }
});

logoutBtn.addEventListener("click", () => {
  const token = localStorage.getItem(SESSION_KEY);
  sendJson({ type: "LOGOUT", token });
  localStorage.removeItem(SESSION_KEY);
  showAuthUI();
});

connectSocket();
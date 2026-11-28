
"use strict";

// ============================================
// PYCHAT — FRONTEND MATCHED TO CURRENT HTML
// FastAPI WebSocket + 30-day session
// ============================================

const WS_URL = "wss://pychat-8gdk.onrender.com/ws";
const SESSION_KEY = "pychat_session_token";

const $ = (id) => document.getElementById(id);

// HTML elements
const statusPill = $("statusPill");
const statusText = $("statusText");

const authView = $("authView");
const authForm = $("authForm");
const authTitle = $("authTitle");
const authSub = $("authSub");
const usernameInput = $("usernameInput");
const passwordInput = $("passwordInput");
const confirmPasswordInput = $("confirmPasswordInput");
const confirmField = $("confirmField");
const authError = $("authError");
const submitAuthBtn = $("submitAuthBtn");
const switchText = $("switchText");
const switchModeBtn = $("switchModeBtn");
const togglePwBtn = $("togglePwBtn");

const chatView = $("chatView");
const meName = $("meName");
const logoutBtn = $("logoutBtn");
const generalBtn = $("generalBtn");
const onlineUsersList = $("onlineUsersList");
const chatTargetTitle = $("chatTargetTitle");
const chatTargetSub = $("chatTargetSub");
const messagesBox = $("messagesBox");
const messageForm = $("messageForm");
const messageInput = $("messageInput");

// State
let socket = null;
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelay = 2000;

let currentUser = null;
let joined = false;
let authMode = "login";
let pendingAuth = null;
let resumeAttempted = false;

let onlineUsers = [];
let activeChat = "general";

let conversations = {
    general: []
};

// ============================================
// HELPERS
// ============================================

function normalizeUser(value) {
    return String(value || "").trim().toLowerCase();
}

function formatTime(value) {
    if (!value) return "";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";

    return date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
    });
}

function setStatus(state, label) {
    if (statusText) {
        statusText.textContent = label;
    }

    if (statusPill) {
        statusPill.classList.remove(
            "connected",
            "disconnected"
        );

        if (state === "online") {
            statusPill.classList.add("connected");
        } else if (state === "offline") {
            statusPill.classList.add("disconnected");
        }
    }
}

function sendJson(data) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
        return false;
    }

    try {
        socket.send(JSON.stringify(data));
        return true;
    } catch (error) {
        console.error("Send error:", error);
        return false;
    }
}

function getConversation(key) {
    if (!conversations[key]) {
        conversations[key] = [];
    }

    return conversations[key];
}

function showAuthError(message) {
    if (authError) {
        authError.textContent = message || "Xatolik yuz berdi.";
    }

    if (submitAuthBtn) {
        submitAuthBtn.disabled = false;
    }
}

function clearAuthError() {
    if (authError) {
        authError.textContent = "";
    }
}

// ============================================
// AUTH SCREEN
// ============================================

function setAuthMode(mode) {
    authMode = mode;
    clearAuthError();

    if (authMode === "register") {
        if (authTitle) {
            authTitle.textContent = "Create account";
        }

        if (authSub) {
            authSub.textContent = "Create your PyChat account";
        }

        if (confirmField) {
            confirmField.style.display = "block";
        }

        if (passwordInput) {
            passwordInput.autocomplete = "new-password";
        }

        if (submitAuthBtn) {
            submitAuthBtn.textContent = "Create Account";
        }

        if (switchText) {
            switchText.textContent = "Already have an account?";
        }

        if (switchModeBtn) {
            switchModeBtn.textContent = "Sign in";
        }
    } else {
        if (authTitle) {
            authTitle.textContent = "Welcome back";
        }

        if (authSub) {
            authSub.textContent = "Sign in to continue to PyChat";
        }

        if (confirmField) {
            confirmField.style.display = "none";
        }

        if (passwordInput) {
            passwordInput.autocomplete = "current-password";
        }

        if (submitAuthBtn) {
            submitAuthBtn.textContent = "Sign In";
        }

        if (switchText) {
            switchText.textContent = "Don't have an account?";
        }

        if (switchModeBtn) {
            switchModeBtn.textContent = "Create account";
        }
    }
}

function showAuthScreen() {
    joined = false;
    currentUser = null;

    if (authView) {
        authView.style.display = "grid";
    }

    if (chatView) {
        chatView.classList.remove("active");
    }

    if (messageInput) {
        messageInput.disabled = true;
    }

    clearAuthError();

    if (submitAuthBtn) {
        submitAuthBtn.disabled = false;
    }
}

function showChatScreen(username) {
    if (!username) return;

    currentUser = username;
    joined = true;

    if (authView) {
        authView.style.display = "none";
    }

    if (chatView) {
        chatView.classList.add("active");
    }

    if (meName) {
        meName.textContent = username;
    }

    if (messageInput) {
        messageInput.disabled = false;
    }

    if (submitAuthBtn) {
        submitAuthBtn.disabled = false;
    }

    clearAuthError();
    switchChat("general");
}

// ============================================
// CHAT NAVIGATION
// ============================================

function switchChat(target) {
    activeChat = normalizeUser(target) || "general";

    getConversation(activeChat);

    if (activeChat === "general") {
        if (chatTargetTitle) {
            chatTargetTitle.textContent = "General Chat";
        }

        if (chatTargetSub) {
            chatTargetSub.textContent = "Public channel";
        }

        if (generalBtn) {
            generalBtn.classList.add("active");
        }
    } else {
        const originalName =
            onlineUsers.find(
                (u) => normalizeUser(u) === activeChat
            ) || activeChat;

        if (chatTargetTitle) {
            chatTargetTitle.textContent = originalName;
        }

        const isOnline = onlineUsers.some(
            (u) => normalizeUser(u) === activeChat
        );

        if (chatTargetSub) {
            chatTargetSub.textContent = isOnline
                ? "Private chat • Online"
                : "Private chat • Offline";
        }

        if (generalBtn) {
            generalBtn.classList.remove("active");
        }
    }

    renderOnlineUsers();
    renderMessages();
}

function getMessageConversationKey(message) {
    const sender = normalizeUser(message.sender);
    const recipient = normalizeUser(message.to);
    const me = normalizeUser(currentUser);

    if (!recipient) {
        return "general";
    }

    return sender === me ? recipient : sender;
}

// ============================================
// ONLINE USERS
// ============================================

function renderOnlineUsers() {
    if (!onlineUsersList) return;

    onlineUsersList.innerHTML = "";

    const others = onlineUsers.filter(
        (name) => normalizeUser(name) !== normalizeUser(currentUser)
    );

    if (!others.length) {
        const empty = document.createElement("div");
        empty.textContent = "No other users online";
        empty.style.color = "#777";
        empty.style.fontSize = "13px";
        empty.style.padding = "8px";
        onlineUsersList.appendChild(empty);
        return;
    }

    others.forEach((username) => {
        const name = String(username);
        const key = normalizeUser(name);

        const button = document.createElement("button");
        button.type = "button";
        button.className = "user-btn";

        if (activeChat === key) {
            button.classList.add("active");
        }

        const label = document.createElement("span");
        label.textContent = name;

        const dot = document.createElement("span");
        dot.textContent = "●";
        dot.style.color = "#16a34a";

        button.appendChild(label);
        button.appendChild(dot);

        button.addEventListener("click", () => {
            switchChat(key);
        });

        onlineUsersList.appendChild(button);
    });
}

function updateOnlineUsers(users) {
    onlineUsers = Array.isArray(users)
        ? users.filter((u) => typeof u === "string")
        : [];

    renderOnlineUsers();

    if (activeChat !== "general" && chatTargetSub) {
        const isOnline = onlineUsers.some(
            (u) => normalizeUser(u) === activeChat
        );

        chatTargetSub.textContent = isOnline
            ? "Private chat • Online"
            : "Private chat • Offline";
    }
}

// ============================================
// MESSAGE DISPLAY
// ============================================

function renderMessages() {
    if (!messagesBox) return;

    messagesBox.innerHTML = "";

    const messages = getConversation(activeChat);

    if (!messages.length) {
        const empty = document.createElement("div");
        empty.textContent = "No messages yet. Start a conversation!";
        empty.style.color = "#777";
        empty.style.textAlign = "center";
        empty.style.padding = "24px 8px";

        messagesBox.appendChild(empty);
        return;
    }

    messages.forEach((message) => {
        renderOneMessage(message);
    });

    messagesBox.scrollTop = messagesBox.scrollHeight;
}

function renderOneMessage(message) {
    if (!messagesBox) return;

    const mine =
        normalizeUser(message.sender) === normalizeUser(currentUser);

    const wrapper = document.createElement("div");
    wrapper.className = "msg";

    if (mine) {
        wrapper.classList.add("mine");
    }

    const meta = document.createElement("div");
    meta.className = "msg-meta";

    const time = formatTime(message.time);

    meta.textContent = time
        ? `${message.sender} • ${time}`
        : String(message.sender || "");

    if (mine && Number.isInteger(message.id)) {
        const deleteButton = document.createElement("button");

        deleteButton.type = "button";
        deleteButton.textContent = " ×";
        deleteButton.title = "Delete message";
        deleteButton.style.background = "transparent";
        deleteButton.style.border = "none";
        deleteButton.style.color = "inherit";
        deleteButton.style.cursor = "pointer";

        deleteButton.addEventListener("click", () => {
            sendJson({
                type: "DELETE_MESSAGE",
                id: message.id
            });
        });

        meta.appendChild(deleteButton);
    }

    const textElement = document.createElement("div");
    textElement.className = "msg-text";

    const content = String(message.text || "");

    if (content.startsWith("data:image/")) {
        const img = document.createElement("img");

        img.src = content;
        img.alt = "Shared image";
        img.style.maxWidth = "220px";
        img.style.maxHeight = "220px";
        img.style.borderRadius = "10px";
        img.style.display = "block";

        textElement.appendChild(img);
    } else {
        textElement.textContent = content;
    }

    wrapper.appendChild(meta);
    wrapper.appendChild(textElement);

    messagesBox.appendChild(wrapper);
}

function receiveMessage(message) {
    if (!message || typeof message !== "object") return;

    const key = getMessageConversationKey(message);
    const list = getConversation(key);

    if (
        message.id &&
        list.some((item) => item.id === message.id)
    ) {
        return;
    }

    list.push(message);

    if (key === activeChat) {
        renderMessages();
    }

    renderOnlineUsers();
}

function receiveHistory(messages) {
    conversations = {
        general: []
    };

    if (Array.isArray(messages)) {
        messages.forEach((message) => {
            const key = getMessageConversationKey(message);
            getConversation(key).push(message);
        });
    }

    renderMessages();
    renderOnlineUsers();
}

function deleteMessage(messageId) {
    Object.keys(conversations).forEach((key) => {
        conversations[key] = conversations[key].filter(
            (message) => message.id !== messageId
        );
    });

    renderMessages();
}

// ============================================
// AUTHENTICATION
// ============================================

function submitAuthentication(event) {
    event.preventDefault();

    clearAuthError();

    const username = (usernameInput?.value || "").trim();
    const password = passwordInput?.value || "";

    if (!username || !password) {
        showAuthError("Username va parolni kiriting.");
        return;
    }

    if (authMode === "register") {
        const confirm = confirmPasswordInput?.value || "";

        if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
            showAuthError(
                "Username 3-20 belgi: harf, raqam yoki _ bo'lishi kerak."
            );
            return;
        }

        if (password.length < 8) {
            showAuthError("Parol kamida 8 belgidan iborat bo'lsin.");
            return;
        }

        if (password !== confirm) {
            showAuthError("Parollar bir xil emas.");
            return;
        }
    }

    const packet = {
        type: authMode === "register" ? "REGISTER" : "LOGIN",
        username,
        password
    };

    pendingAuth = packet;

    if (submitAuthBtn) {
        submitAuthBtn.disabled = true;
        submitAuthBtn.textContent =
            authMode === "register" ? "Creating..." : "Signing in...";
    }

    if (socket && socket.readyState === WebSocket.OPEN) {
        const sent = sendJson(pendingAuth);

        if (sent) {
            pendingAuth = null;
            return;
        }
    }

    connectSocket();
}

function handleAuthSuccess(data) {
    if (data.token) {
        localStorage.setItem(SESSION_KEY, data.token);
    }

    if (data.username) {
        showChatScreen(data.username);
    }

    pendingAuth = null;
    resumeAttempted = true;

    if (submitAuthBtn) {
        submitAuthBtn.disabled = false;
    }
}

// ============================================
// WEBSOCKET
// ============================================

function connectSocket() {
    if (
        socket &&
        (
            socket.readyState === WebSocket.OPEN ||
            socket.readyState === WebSocket.CONNECTING
        )
    ) {
        return;
    }

    clearTimeout(reconnectTimer);

    setStatus("connecting", "Connecting...");

    try {
        socket = new WebSocket(WS_URL);
    } catch (error) {
        console.error("WebSocket error:", error);
        setStatus("offline", "Disconnected");
        scheduleReconnect();
        return;
    }

    const thisSocket = socket;
    resumeAttempted = false;

    thisSocket.addEventListener("open", () => {
        if (socket !== thisSocket) return;

        reconnectDelay = 2000;
        setStatus("online", "Connected");

        clearInterval(pingTimer);

        pingTimer = setInterval(() => {
            if (socket === thisSocket) {
                sendJson({ type: "PING" });
            }
        }, 25000);

        // Pending login/register takes priority.
        if (pendingAuth) {
            const sent = sendJson(pendingAuth);

            if (sent) {
                pendingAuth = null;
            }

            return;
        }

        // Try to restore the previous session.
        const token = localStorage.getItem(SESSION_KEY);

        if (token && !resumeAttempted) {
            resumeAttempted = true;

            sendJson({
                type: "RESUME_SESSION",
                token
            });

            return;
        }

        if (!joined) {
            showAuthScreen();
        }
    });

    thisSocket.addEventListener("message", (event) => {
        if (socket !== thisSocket) return;

        let data;

        try {
            data = JSON.parse(event.data);
        } catch (error) {
            console.error("Invalid server response:", event.data);
            return;
        }

        switch (data.type) {
            case "AUTH_OK":
                handleAuthSuccess(data);
                break;

            case "AUTH_ERROR":
                pendingAuth = null;
                showAuthError(data.message || "Authentication failed.");

                if (submitAuthBtn) {
                    submitAuthBtn.disabled = false;
                    submitAuthBtn.textContent =
                        authMode === "register"
                            ? "Create Account"
                            : "Sign In";
                }
                break;

            case "SESSION_EXPIRED":
                localStorage.removeItem(SESSION_KEY);
                joined = false;
                currentUser = null;
                showAuthScreen();
                break;

            case "WELCOME":
                if (data.username) {
                    showChatScreen(data.username);
                }
                break;

            case "ONLINE_USERS":
                updateOnlineUsers(data.users || []);
                break;

            case "HISTORY":
                receiveHistory(data.messages || []);
                break;

            case "MESSAGE":
                receiveMessage(data);
                break;

            case "MESSAGE_DELETED":
                deleteMessage(data.id);
                break;

            case "ERROR":
                console.error("Server error:", data.message);

                if (!joined) {
                    showAuthError(data.message);
                }
                break;

            case "PONG":
                break;

            default:
                console.log("Unknown server packet:", data);
        }
    });

    thisSocket.addEventListener("close", () => {
        if (socket !== thisSocket) return;

        clearInterval(pingTimer);

        joined = false;

        setStatus("offline", "Reconnecting...");
        scheduleReconnect();
    });

    thisSocket.addEventListener("error", (error) => {
        console.error("WebSocket connection error:", error);
        setStatus("offline", "Connection error");
    });
}

function scheduleReconnect() {
    clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(() => {
        if (
            !socket ||
            (
                socket.readyState !== WebSocket.OPEN &&
                socket.readyState !== WebSocket.CONNECTING
            )
        ) {
            connectSocket();
        }
    }, reconnectDelay);

    reconnectDelay = Math.min(reconnectDelay * 1.5, 10000);
}

// ============================================
// EVENT LISTENERS
// ============================================

authForm?.addEventListener("submit", submitAuthentication);

switchModeBtn?.addEventListener("click", () => {
    setAuthMode(
        authMode === "login" ? "register" : "login"
    );
});

togglePwBtn?.addEventListener("click", () => {
    if (!passwordInput) return;

    const show = passwordInput.type === "password";

    passwordInput.type = show ? "text" : "password";
    togglePwBtn.textContent = show ? "Hide" : "Show";
});

generalBtn?.addEventListener("click", () => {
    switchChat("general");
});

messageForm?.addEventListener("submit", (event) => {
    event.preventDefault();

    if (!joined || !currentUser) return;

    const text = (messageInput?.value || "").trim();

    if (!text) return;

    const sent = sendJson({
        type: "MESSAGE",
        text,
        to: activeChat === "general" ? null : activeChat
    });

    if (sent && messageInput) {
        messageInput.value = "";
        messageInput.focus();
    }
});

logoutBtn?.addEventListener("click", () => {
    const token = localStorage.getItem(SESSION_KEY);

    sendJson({
        type: "LOGOUT",
        token
    });

    localStorage.removeItem(SESSION_KEY);

    pendingAuth = null;
    joined = false;
    currentUser = null;

    conversations = {
        general: []
    };

    onlineUsers = [];
    activeChat = "general";

    if (messageInput) {
        messageInput.value = "";
    }

    if (usernameInput) {
        usernameInput.value = "";
    }

    if (passwordInput) {
        passwordInput.value = "";
    }

    if (confirmPasswordInput) {
        confirmPasswordInput.value = "";
    }

    setAuthMode("login");
    showAuthScreen();
});

// ============================================
// START
// ============================================

setAuthMode("login");
showAuthScreen();
connectSocket();

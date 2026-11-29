"use strict";

// =====================================
// PYCHAT CLIENT — SERVER COMPATIBLE
// =====================================

const SERVER_URL = "wss://pychat-8gdk.onrender.com";
const SESSION_KEY = "pychat_session_token";
const USER_KEY = "pychat_username";

let socket = null;
let username = "";
let joined = false;
let intentionalClose = false;
let authTimer = null;
let pendingAuth = null;
let selectedRecipient = null;

const $ = (id) => document.getElementById(id);

const loginScreen = $("loginScreen");
const chatScreen = $("chatScreen");
const loginForm = $("loginForm");
const registerForm = $("registerForm");

const loginUsername = $("loginUsername");
const loginPassword = $("loginPassword");
const registerUsername = $("registerUsername");
const registerPassword = $("registerPassword");
const confirmPassword = $("confirmPassword");

const loginButton = $("loginButton");
const registerButton = $("registerButton");
const loginError = $("loginError");
const registerError = $("registerError");

const showRegister = $("showRegister");
const showLoginButton = $("showLogin");
const authTitle = $("authTitle");
const authSubtitle = $("authSubtitle");

const toggleLoginPassword = $("toggleLoginPassword");
const toggleRegisterPassword = $("toggleRegisterPassword");

const messages = $("messages");
const messageInput = $("messageInput");
const sendButton = $("sendButton");

const userList = $("userList");
const userCount = $("userCount");

const statusDot = $("statusDot");
const connectionStatus = $("connectionStatus");

const myUsername = $("myUsername");
const myAvatar = $("myAvatar");
const myAvatarImage = $("myAvatarImage");

const leaveButton = $("leaveButton");
const logoutButton = $("logoutButton");

const profileMenuButton = $("profileMenuButton");
const profileMenu = $("profileMenu");
const changeAvatarButton = $("changeAvatarButton");
const avatarUpload = $("avatarUpload");

const chatTitle = $("chatTitle");
const chatSubtitle = $("chatSubtitle");


// =====================================
// SAFE TEXT & NAME EXTRACTORS
// =====================================

function extractText(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    if (typeof value === "object") {
        const candidate =
            value.text ??
            value.message ??
            value.content ??
            value.body ??
            value.msg ??
            value.data;

        if (typeof candidate === "string") return candidate;
        if (candidate != null && typeof candidate === "object") {
            return extractText(candidate);
        }

        try {
            return JSON.stringify(value);
        } catch {
            return "";
        }
    }
    return String(value);
}

function extractName(value, fallback = "User") {
    if (typeof value === "string" && value.trim()) return value;
    if (value && typeof value === "object") {
        if (typeof value.username === "string" && value.username.trim()) return value.username;
        if (typeof value.name === "string" && value.name.trim()) return value.name;
        if (typeof value.sender === "string" && value.sender.trim()) return value.sender;
    }
    return fallback;
}

function parseIncomingItem(item) {
    if (typeof item === "string") {
        return {
            sender: "User",
            body: item,
            recipient: "",
            id: undefined
        };
    }

    if (!item || typeof item !== "object") {
        return {
            sender: "User",
            body: "",
            recipient: "",
            id: undefined
        };
    }

    const senderName = extractName(
        item.sender ?? item.username ?? item.user ?? item.from,
        "User"
    );

    const rawBody =
        item.content ??
        item.message ??
        item.text ??
        item.body ??
        item.msg ??
        "";

    const bodyText = extractText(rawBody);
    const recipientName = item.recipient ? extractName(item.recipient, "") : "";

    return {
        sender: senderName,
        body: bodyText,
        recipient: recipientName,
        id: item.id
    };
}


// =====================================
// STATUS
// =====================================

function setStatus(online, text) {
    statusDot?.classList.toggle("online", Boolean(online));
    if (connectionStatus) connectionStatus.textContent = text;
}


// =====================================
// AUTH SCREEN
// =====================================

function showLoginForm() {
    loginForm?.classList.remove("hidden");
    registerForm?.classList.add("hidden");

    if (authTitle) authTitle.textContent = "Welcome back";
    if (authSubtitle) authSubtitle.textContent = "Sign in to continue to PyChat";

    if (loginError) loginError.textContent = "";
    if (registerError) registerError.textContent = "";
}

function showRegisterForm() {
    loginForm?.classList.add("hidden");
    registerForm?.classList.remove("hidden");

    if (authTitle) authTitle.textContent = "Create account";
    if (authSubtitle) authSubtitle.textContent = "Join the PyChat community";

    if (loginError) loginError.textContent = "";
    if (registerError) registerError.textContent = "";
}

function showChat() {
    loginScreen?.classList.add("hidden");
    chatScreen?.classList.remove("hidden");

    if (myUsername) myUsername.textContent = username || "User";
    if (myAvatar) {
        myAvatar.textContent = (username || "U").charAt(0).toUpperCase();
    }

    if (chatTitle) chatTitle.textContent = "General Chat";
    if (chatSubtitle) chatSubtitle.textContent = "Welcome to the PyChat community";
}

function showLogin() {
    joined = false;
    loginScreen?.classList.remove("hidden");
    chatScreen?.classList.add("hidden");
    setStatus(false, "Offline");
}


// =====================================
// PASSWORD VISIBILITY
// =====================================

function togglePassword(input, button) {
    if (!input || !button) return;

    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.textContent = visible ? "Hide" : "Show";
    button.setAttribute(
        "aria-label",
        visible ? "Hide password" : "Show password"
    );
}


// =====================================
// WEBSOCKET CONNECTION
// =====================================

function connect() {
    return new Promise((resolve, reject) => {
        if (socket) {
            try {
                intentionalClose = true;
                socket.close();
            } catch {
                // Ignore close errors
            }
            socket = null;
        }

        intentionalClose = false;
        let settled = false;

        const ws = new WebSocket(SERVER_URL);
        socket = ws;

        function finishError(error) {
            if (settled) return;
            settled = true;
            clearTimeout(authTimer);
            reject(error);
        }

        function finishSuccess() {
            if (settled) return;
            settled = true;
            clearTimeout(authTimer);
            resolve(true);
        }

        authTimer = setTimeout(() => {
            finishError(new Error("Server did not respond. Try again."));
            try {
                ws.close();
            } catch {
                // Ignore
            }
        }, 15000);

        ws.onopen = () => {
            setStatus(true, "Connected");

            if (pendingAuth) {
                ws.send(JSON.stringify(pendingAuth));
            }
        };

        ws.onmessage = (event) => {
            let packet;

            try {
                packet = JSON.parse(event.data);
            } catch {
                return;
            }

            handlePacket(packet, finishSuccess, finishError);
        };

        ws.onerror = () => {
            setStatus(false, "Connection error");
            finishError(new Error("Cannot connect to PyChat server."));
        };

        ws.onclose = () => {
            clearTimeout(authTimer);
            setStatus(false, "Offline");

            if (!settled) {
                finishError(new Error("Connection closed. Please try again."));
            }

            if (socket === ws) {
                socket = null;
            }

            if (joined && !intentionalClose) {
                joined = false;
                showLogin();
                addLoginError("Connection lost. Please sign in again.");
            }
        };
    });
}

function addLoginError(text) {
    if (loginError) loginError.textContent = text;
}


// =====================================
// LOGIN / REGISTER / RESUME
// =====================================

async function authenticate(type, credentials) {
    pendingAuth = { type, ...credentials };

    try {
        await connect();
    } finally {
        pendingAuth = null;
    }
}

async function login() {
    const name = loginUsername?.value.trim() || "";
    const password = loginPassword?.value || "";

    if (loginError) loginError.textContent = "";

    if (!name || !password) {
        if (loginError) loginError.textContent = "Enter your username and password.";
        return;
    }

    username = name;

    if (loginButton) {
        loginButton.disabled = true;
        loginButton.textContent = "Signing in...";
    }

    try {
        await authenticate("LOGIN", {
            username: name,
            password
        });

        if (loginPassword) loginPassword.value = "";
    } catch (error) {
        if (loginError) loginError.textContent = error.message;
    } finally {
        if (loginButton) {
            loginButton.disabled = false;
            loginButton.textContent = "Sign In";
        }
    }
}

async function register() {
    const name = registerUsername?.value.trim() || "";
    const password = registerPassword?.value || "";
    const confirmation = confirmPassword?.value || "";

    if (registerError) registerError.textContent = "";

    if (!/^[a-zA-Z0-9_]{3,30}$/.test(name)) {
        if (registerError) {
            registerError.textContent = "Use 3–30 letters, numbers or underscores.";
        }
        return;
    }

    if (password.length < 8) {
        if (registerError) {
            registerError.textContent = "Password must contain at least 8 characters.";
        }
        return;
    }

    if (password !== confirmation) {
        if (registerError) {
            registerError.textContent = "Passwords do not match.";
        }
        return;
    }

    username = name;

    if (registerButton) {
        registerButton.disabled = true;
        registerButton.textContent = "Creating account...";
    }

    try {
        await authenticate("REGISTER", {
            username: name,
            password
        });

        if (registerPassword) registerPassword.value = "";
        if (confirmPassword) confirmPassword.value = "";
    } catch (error) {
        if (registerError) registerError.textContent = error.message;
    } finally {
        if (registerButton) {
            registerButton.disabled = false;
            registerButton.textContent = "Create Account";
        }
    }
}

async function resumeSession() {
    const token = localStorage.getItem(SESSION_KEY);
    if (!token) return;

    username = localStorage.getItem(USER_KEY) || "";

    try {
        await authenticate("RESUME_SESSION", { token });
    } catch {
        localStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(USER_KEY);
        showLogin();
    }
}


// =====================================
// SERVER PACKETS
// =====================================

function handlePacket(packet, onSuccess, onError) {
    if (!packet || !packet.type) return;

    switch (packet.type) {
        case "AUTH_OK": {
            username = extractName(packet.username, username);
            const token = packet.session_token || packet.token;

            if (token) {
                localStorage.setItem(SESSION_KEY, token);
                localStorage.setItem(USER_KEY, username);
            }

            joined = true;
            showChat();
            onSuccess?.();
            break;
        }

        case "WELCOME": {
            username = extractName(packet.username, username);
            joined = true;
            showChat();
            addNotice(extractText(packet.message) || "Welcome to PyChat!");
            onSuccess?.();
            break;
        }

        case "HISTORY": {
            messages?.replaceChildren();

            const history = Array.isArray(packet.messages)
                ? packet.messages
                : [];

            history.forEach((item) => {
                if (!item) return;
                const parsed = parseIncomingItem(item);
                addMessage(parsed.sender, parsed.body, parsed.recipient, parsed.id);
            });

            if (history.length === 0) {
                showEmptyState();
            }
            break;
        }

        case "MESSAGE": {
            const parsed = parseIncomingItem(packet);
            addMessage(parsed.sender, parsed.body, parsed.recipient, parsed.id);
            break;
        }

        case "ONLINE_USERS":
        case "USERS": {
            const users = Array.isArray(packet.users) ? packet.users : [];
            updateUsers(users);

            if (userCount) {
                userCount.textContent = String(packet.count ?? users.length);
            }
            break;
        }

        case "MESSAGE_DELETED": {
            const item = messages?.querySelector(
                `[data-message-id="${Number(packet.id)}"]`
            );
            item?.remove();
            break;
        }

        case "NOTICE":
            addNotice(extractText(packet.message));
            break;

        case "AUTH_ERROR":
        case "ERROR": {
            const error = new Error(extractText(packet.message) || "An error occurred.");

            if (!joined) {
                onError?.(error);
            } else {
                addNotice(error.message);
            }
            break;
        }

        case "LOGOUT_OK":
        case "PONG":
            break;
    }
}


// =====================================
// MESSAGES
// =====================================

function showEmptyState() {
    if (!messages || messages.children.length) return;

    const empty = document.createElement("div");
    empty.className = "empty-state";

    const icon = document.createElement("div");
    icon.className = "empty-icon";
    icon.textContent = "P";

    const title = document.createElement("h3");
    title.textContent = "Welcome to PyChat!";

    const description = document.createElement("p");
    description.textContent = "Send your first message.";

    empty.append(icon, title, description);
    messages.appendChild(empty);
}

function addMessage(sender, content, recipient, id) {
    if (!messages) return;

    messages.querySelector(".empty-state")?.remove();

    const senderText = extractName(sender, "User");
    const bodyText = extractText(content);

    const message = document.createElement("div");
    message.className = "message" + (senderText === username ? " mine" : "");

    if (id) message.dataset.messageId = String(id);

    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = recipient
        ? `${senderText} -> ${recipient}`
        : senderText;

    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    bubble.textContent = bodyText;

    message.append(meta, bubble);
    messages.appendChild(message);

    messages.scrollTop = messages.scrollHeight;
}

function addNotice(text) {
    const cleanText = extractText(text);
    if (!messages || !cleanText) return;

    messages.querySelector(".empty-state")?.remove();

    const notice = document.createElement("div");
    notice.className = "notice";
    notice.textContent = cleanText;

    messages.appendChild(notice);
    messages.scrollTop = messages.scrollHeight;
}

function sendMessage() {
    const content = messageInput?.value.trim() || "";

    if (!content) return;

    if (!joined) {
        addNotice("Please sign in first.");
        return;
    }

    if (!socket || socket.readyState !== WebSocket.OPEN) {
        addNotice("Connection is not available.");
        return;
    }

    socket.send(JSON.stringify({
        type: "MESSAGE",
        message: content,
        content,
        recipient: selectedRecipient
    }));

    if (messageInput) {
        messageInput.value = "";
        messageInput.focus();
    }
}


// =====================================
// ONLINE USERS
// =====================================

function updateUsers(users) {
    if (!userList) return;

    userList.replaceChildren();

    users.forEach((entry) => {
        const name = extractName(entry, "");
        if (!name) return;

        const li = document.createElement("li");

        const avatar = document.createElement("div");
        avatar.className = "user-avatar";
        avatar.textContent = name.charAt(0).toUpperCase();

        const label = document.createElement("span");
        label.textContent = name;

        const dot = document.createElement("span");
        dot.className = "online-indicator";

        li.append(avatar, label, dot);
        userList.appendChild(li);
    });
}


// =====================================
// LOGOUT / LEAVE
// =====================================

function closeConnection() {
    intentionalClose = true;
    joined = false;

    if (socket) {
        try {
            socket.close();
        } catch {
            // Ignore
        }
        socket = null;
    }
}

function leaveChat() {
    closeConnection();
    showLogin();
}

function logout() {
    const token = localStorage.getItem(SESSION_KEY);

    if (socket?.readyState === WebSocket.OPEN && token) {
        socket.send(JSON.stringify({
            type: "LOGOUT",
            token
        }));
    }

    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(USER_KEY);

    closeConnection();

    if (loginPassword) loginPassword.value = "";
    if (loginUsername) loginUsername.value = "";

    if (myAvatarImage) {
        myAvatarImage.src = "";
        myAvatarImage.classList.add("hidden");
    }

    myAvatar?.classList.remove("hidden");
    profileMenu?.classList.add("hidden");

    showLogin();
    showLoginForm();
}


// =====================================
// AVATAR
// =====================================

avatarUpload?.addEventListener("change", () => {
    const file = avatarUpload.files?.[0];

    if (!file) return;

    if (!file.type.startsWith("image/")) {
        alert("Please select an image.");
        return;
    }

    if (file.size > 5 * 1024 * 1024) {
        alert("Image must be smaller than 5 MB.");
        return;
    }

    const reader = new FileReader();

    reader.onload = () => {
        if (myAvatarImage) {
            myAvatarImage.src = reader.result;
            myAvatarImage.classList.remove("hidden");
        }
        myAvatar?.classList.add("hidden");
    };

    reader.readAsDataURL(file);
});

profileMenuButton?.addEventListener("click", (event) => {
    event.stopPropagation();
    profileMenu?.classList.toggle("hidden");
});

changeAvatarButton?.addEventListener("click", () => {
    profileMenu?.classList.add("hidden");
    avatarUpload?.click();
});

document.addEventListener("click", (event) => {
    if (
        profileMenu &&
        !profileMenu.classList.contains("hidden") &&
        !profileMenu.contains(event.target) &&
        !profileMenuButton?.contains(event.target)
    ) {
        profileMenu.classList.add("hidden");
    }
});


// =====================================
// EVENT LISTENERS
// =====================================

loginForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    login();
});

registerForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    register();
});

showRegister?.addEventListener("click", showRegisterForm);
showLoginButton?.addEventListener("click", showLoginForm);

toggleLoginPassword?.addEventListener("click", () => {
    togglePassword(loginPassword, toggleLoginPassword);
});

toggleRegisterPassword?.addEventListener("click", () => {
    togglePassword(registerPassword, toggleRegisterPassword);
});

sendButton?.addEventListener("click", sendMessage);

messageInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
        event.preventDefault();
        sendMessage();
    }
});

leaveButton?.addEventListener("click", leaveChat);
logoutButton?.addEventListener("click", logout);


// =====================================
// INITIALIZE
// =====================================

setStatus(false, "Offline");
showLoginForm();
showEmptyState();
resumeSession();
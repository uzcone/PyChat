"use strict";

var SERVER_URL = "wss://pychat-8gdk.onrender.com";
var SESSION_KEY = "pychat_session_token";
var USER_KEY = "pychat_username";

var socket = null;
var username = "";
var joined = false;
var intentionalClose = false;
var authTimer = null;
var pendingAuth = null;
var selectedRecipient = null;

function byId(id) {
    return document.getElementById(id);
}

var loginScreen = byId("loginScreen");
var chatScreen = byId("chatScreen");
var loginForm = byId("loginForm");
var registerForm = byId("registerForm");

var loginUsername = byId("loginUsername");
var loginPassword = byId("loginPassword");
var registerUsername = byId("registerUsername");
var registerPassword = byId("registerPassword");
var confirmPassword = byId("confirmPassword");

var loginButton = byId("loginButton");
var registerButton = byId("registerButton");
var loginError = byId("loginError");
var registerError = byId("registerError");

var showRegister = byId("showRegister");
var showLoginButton = byId("showLogin");
var authTitle = byId("authTitle");
var authSubtitle = byId("authSubtitle");

var toggleLoginPassword = byId("toggleLoginPassword");
var toggleRegisterPassword = byId("toggleRegisterPassword");

var messages = byId("messages");
var messageInput = byId("messageInput");
var sendButton = byId("sendButton");

var userList = byId("userList");
var userCount = byId("userCount");

var statusDot = byId("statusDot");
var connectionStatus = byId("connectionStatus");

var myUsername = byId("myUsername");
var myAvatar = byId("myAvatar");
var myAvatarImage = byId("myAvatarImage");

var leaveButton = byId("leaveButton");
var logoutButton = byId("logoutButton");

var profileMenuButton = byId("profileMenuButton");
var profileMenu = byId("profileMenu");
var changeAvatarButton = byId("changeAvatarButton");
var avatarUpload = byId("avatarUpload");

var chatTitle = byId("chatTitle");
var chatSubtitle = byId("chatSubtitle");

function pickFirst() {
    for (var i = 0; i < arguments.length; i++) {
        if (arguments[i] !== undefined && arguments[i] !== null) {
            return arguments[i];
        }
    }
    return null;
}

function extractText(value) {
    if (typeof value === "string") {
        return value;
    }
    if (value === undefined || value === null) {
        return "";
    }
    if (typeof value === "object") {
        var candidate = pickFirst(
            value.text,
            value.message,
            value.content,
            value.body,
            value.msg,
            value.data
        );
        if (typeof candidate === "string") {
            return candidate;
        }
        if (candidate && typeof candidate === "object") {
            return extractText(candidate);
        }
        try {
            return JSON.stringify(value);
        } catch (err) {
            return "";
        }
    }
    return String(value);
}

function extractName(value, fallback) {
    var defaultName = fallback || "User";
    if (typeof value === "string" && value.trim()) {
        return value.trim();
    }
    if (value && typeof value === "object") {
        if (typeof value.username === "string" && value.username.trim()) {
            return value.username.trim();
        }
        if (typeof value.name === "string" && value.name.trim()) {
            return value.name.trim();
        }
        if (typeof value.sender === "string" && value.sender.trim()) {
            return value.sender.trim();
        }
    }
    return defaultName;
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

    var senderName = extractName(
        pickFirst(item.sender, item.username, item.user, item.from),
        "User"
    );

    var rawBody = pickFirst(
        item.content,
        item.message,
        item.text,
        item.body,
        item.msg,
        ""
    );

    var recipientName = item.recipient ? extractName(item.recipient, "") : "";

    return {
        sender: senderName,
        body: extractText(rawBody),
        recipient: recipientName,
        id: item.id
    };
}

function setStatus(online, text) {
    if (statusDot) {
        if (online) {
            statusDot.classList.add("online");
        } else {
            statusDot.classList.remove("online");
        }
    }
    if (connectionStatus) {
        connectionStatus.textContent = text;
    }
}

function showLoginForm() {
    if (loginForm) loginForm.classList.remove("hidden");
    if (registerForm) registerForm.classList.add("hidden");
    if (authTitle) authTitle.textContent = "Welcome back";
    if (authSubtitle) authSubtitle.textContent = "Sign in to continue to PyChat";
    if (loginError) loginError.textContent = "";
    if (registerError) registerError.textContent = "";
}

function showRegisterForm() {
    if (loginForm) loginForm.classList.add("hidden");
    if (registerForm) registerForm.classList.remove("hidden");
    if (authTitle) authTitle.textContent = "Create account";
    if (authSubtitle) authSubtitle.textContent = "Join the PyChat community";
    if (loginError) loginError.textContent = "";
    if (registerError) registerError.textContent = "";
}

function showChat() {
    if (loginScreen) loginScreen.classList.add("hidden");
    if (chatScreen) chatScreen.classList.remove("hidden");
    var displayName = username || "User";
    if (myUsername) myUsername.textContent = displayName;
    if (myAvatar) myAvatar.textContent = displayName.charAt(0).toUpperCase();
    if (chatTitle) chatTitle.textContent = "General Chat";
    if (chatSubtitle) chatSubtitle.textContent = "Welcome to the PyChat community";
}

function showLogin() {
    joined = false;
    if (loginScreen) loginScreen.classList.remove("hidden");
    if (chatScreen) chatScreen.classList.add("hidden");
    setStatus(false, "Offline");
}

function togglePassword(input, button) {
    if (!input || !button) return;
    var visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.textContent = visible ? "Hide" : "Show";
    button.setAttribute("aria-label", visible ? "Hide password" : "Show password");
}

function connect() {
    return new Promise(function (resolve, reject) {
        if (socket) {
            try {
                intentionalClose = true;
                socket.close();
            } catch (err) {}
            socket = null;
        }

        intentionalClose = false;
        var settled = false;

        var ws = new WebSocket(SERVER_URL);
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

        authTimer = setTimeout(function () {
            finishError(new Error("Server did not respond. Try again."));
            try {
                ws.close();
            } catch (err) {}
        }, 15000);

        ws.onopen = function () {
            setStatus(true, "Connected");
            if (pendingAuth) {
                ws.send(JSON.stringify(pendingAuth));
            }
        };

        ws.onmessage = function (event) {
            var packet;
            try {
                packet = JSON.parse(event.data);
            } catch (err) {
                return;
            }
            handlePacket(packet, finishSuccess, finishError);
        };

        ws.onerror = function () {
            setStatus(false, "Connection error");
            finishError(new Error("Cannot connect to PyChat server."));
        };

        ws.onclose = function () {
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
                if (loginError) {
                    loginError.textContent = "Connection lost. Please sign in again.";
                }
            }
        };
    });
}

function authenticate(type, credentials) {
    var payload = { type: type };
    for (var key in credentials) {
        if (Object.prototype.hasOwnProperty.call(credentials, key)) {
            payload[key] = credentials[key];
        }
    }
    pendingAuth = payload;

    return connect().finally(function () {
        pendingAuth = null;
    });
}

function login() {
    var name = loginUsername ? loginUsername.value.trim() : "";
    var password = loginPassword ? loginPassword.value : "";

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

    authenticate("LOGIN", {
        username: name,
        password: password
    })
        .then(function () {
            if (loginPassword) loginPassword.value = "";
        })
        .catch(function (error) {
            if (loginError) loginError.textContent = error.message;
        })
        .finally(function () {
            if (loginButton) {
                loginButton.disabled = false;
                loginButton.textContent = "Sign In";
            }
        });
}

function register() {
    var name = registerUsername ? registerUsername.value.trim() : "";
    var password = registerPassword ? registerPassword.value : "";
    var confirmation = confirmPassword ? confirmPassword.value : "";

    if (registerError) registerError.textContent = "";

    if (!/^[a-zA-Z0-9_]{3,30}$/.test(name)) {
        if (registerError) {
            registerError.textContent = "Use 3-30 letters, numbers or underscores.";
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

    authenticate("REGISTER", {
        username: name,
        password: password
    })
        .then(function () {
            if (registerPassword) registerPassword.value = "";
            if (confirmPassword) confirmPassword.value = "";
        })
        .catch(function (error) {
            if (registerError) registerError.textContent = error.message;
        })
        .finally(function () {
            if (registerButton) {
                registerButton.disabled = false;
                registerButton.textContent = "Create Account";
            }
        });
}

function resumeSession() {
    var token = localStorage.getItem(SESSION_KEY);
    if (!token) return;

    username = localStorage.getItem(USER_KEY) || "";

    authenticate("RESUME_SESSION", { token: token }).catch(function () {
        localStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(USER_KEY);
        showLogin();
    });
}

function handlePacket(packet, onSuccess, onError) {
    if (!packet || !packet.type) return;

    switch (packet.type) {
        case "AUTH_OK": {
            username = extractName(packet.username, username);
            var token = packet.session_token || packet.token;
            if (token) {
                localStorage.setItem(SESSION_KEY, token);
                localStorage.setItem(USER_KEY, username);
            }
            joined = true;
            showChat();
            if (onSuccess) onSuccess();
            break;
        }

        case "WELCOME": {
            username = extractName(packet.username, username);
            joined = true;
            showChat();
            addNotice(extractText(packet.message) || "Welcome to PyChat!");
            if (onSuccess) onSuccess();
            break;
        }

        case "HISTORY": {
            if (messages) {
                messages.replaceChildren();
            }
            var history = Array.isArray(packet.messages) ? packet.messages : [];
            for (var i = 0; i < history.length; i++) {
                var item = history[i];
                if (!item) continue;
                var parsed = parseIncomingItem(item);
                addMessage(parsed.sender, parsed.body, parsed.recipient, parsed.id);
            }
            if (history.length === 0) {
                showEmptyState();
            }
            break;
        }

        case "MESSAGE": {
            var msgParsed = parseIncomingItem(packet);
            addMessage(msgParsed.sender, msgParsed.body, msgParsed.recipient, msgParsed.id);
            break;
        }

        case "ONLINE_USERS":
        case "USERS": {
            var users = Array.isArray(packet.users) ? packet.users : [];
            updateUsers(users);
            if (userCount) {
                var countValue = pickFirst(packet.count, users.length);
                userCount.textContent = String(countValue);
            }
            break;
        }

        case "MESSAGE_DELETED": {
            if (messages) {
                var target = messages.querySelector('[data-message-id="' + Number(packet.id) + '"]');
                if (target) target.remove();
            }
            break;
        }

        case "NOTICE": {
            addNotice(extractText(packet.message));
            break;
        }

        case "AUTH_ERROR":
        case "ERROR": {
            var error = new Error(extractText(packet.message) || "An error occurred.");
            if (!joined) {
                if (onError) onError(error);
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

function showEmptyState() {
    if (!messages || messages.children.length) return;

    var empty = document.createElement("div");
    empty.className = "empty-state";

    var icon = document.createElement("div");
    icon.className = "empty-icon";
    icon.textContent = "P";

    var title = document.createElement("h3");
    title.textContent = "Welcome to PyChat!";

    var description = document.createElement("p");
    description.textContent = "Send your first message.";

    empty.append(icon, title, description);
    messages.appendChild(empty);
}

function addMessage(sender, content, recipient, id) {
    if (!messages) return;

    var emptyEl = messages.querySelector(".empty-state");
    if (emptyEl) emptyEl.remove();

    var senderText = extractName(sender, "User");
    var bodyText = extractText(content);

    var message = document.createElement("div");
    message.className = "message" + (senderText === username ? " mine" : "");

    if (id !== undefined && id !== null) {
        message.dataset.messageId = String(id);
    }

    var meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = recipient ? (senderText + " -> " + recipient) : senderText;

    var bubble = document.createElement("div");
    bubble.className = "message-bubble";
    bubble.textContent = bodyText;

    message.append(meta, bubble);
    messages.appendChild(message);
    messages.scrollTop = messages.scrollHeight;
}

function addNotice(text) {
    var cleanText = extractText(text);
    if (!messages || !cleanText) return;

    var emptyEl = messages.querySelector(".empty-state");
    if (emptyEl) emptyEl.remove();

    var notice = document.createElement("div");
    notice.className = "notice";
    notice.textContent = cleanText;

    messages.appendChild(notice);
    messages.scrollTop = messages.scrollHeight;
}

function sendMessage() {
    var content = messageInput ? messageInput.value.trim() : "";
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
        content: content,
        recipient: selectedRecipient
    }));

    if (messageInput) {
        messageInput.value = "";
        messageInput.focus();
    }
}

function updateUsers(users) {
    if (!userList) return;
    userList.replaceChildren();

    for (var i = 0; i < users.length; i++) {
        var name = extractName(users[i], "");
        if (!name) continue;

        var li = document.createElement("li");

        var avatar = document.createElement("div");
        avatar.className = "user-avatar";
        avatar.textContent = name.charAt(0).toUpperCase();

        var label = document.createElement("span");
        label.textContent = name;

        var dot = document.createElement("span");
        dot.className = "online-indicator";

        li.append(avatar, label, dot);
        userList.appendChild(li);
    }
}

function closeConnection() {
    intentionalClose = true;
    joined = false;
    if (socket) {
        try {
            socket.close();
        } catch (err) {}
        socket = null;
    }
}

function leaveChat() {
    closeConnection();
    showLogin();
}

function logout() {
    var token = localStorage.getItem(SESSION_KEY);
    if (socket && socket.readyState === WebSocket.OPEN && token) {
        socket.send(JSON.stringify({
            type: "LOGOUT",
            token: token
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
    if (myAvatar) myAvatar.classList.remove("hidden");
    if (profileMenu) profileMenu.classList.add("hidden");

    showLogin();
    showLoginForm();
}

if (avatarUpload) {
    avatarUpload.addEventListener("change", function () {
        var file = avatarUpload.files && avatarUpload.files[0];
        if (!file) return;

        if (!file.type.startsWith("image/")) {
            alert("Please select an image.");
            return;
        }
        if (file.size > 5 * 1024 * 1024) {
            alert("Image must be smaller than 5 MB.");
            return;
        }

        var reader = new FileReader();
        reader.onload = function () {
            if (myAvatarImage) {
                myAvatarImage.src = reader.result;
                myAvatarImage.classList.remove("hidden");
            }
            if (myAvatar) myAvatar.classList.add("hidden");
        };
        reader.readAsDataURL(file);
    });
}

if (profileMenuButton) {
    profileMenuButton.addEventListener("click", function (event) {
        event.stopPropagation();
        if (profileMenu) profileMenu.classList.toggle("hidden");
    });
}

if (changeAvatarButton) {
    changeAvatarButton.addEventListener("click", function () {
        if (profileMenu) profileMenu.classList.add("hidden");
        if (avatarUpload) avatarUpload.click();
    });
}

document.addEventListener("click", function (event) {
    if (
        profileMenu &&
        !profileMenu.classList.contains("hidden") &&
        !profileMenu.contains(event.target) &&
        !(profileMenuButton && profileMenuButton.contains(event.target))
    ) {
        profileMenu.classList.add("hidden");
    }
});

if (loginForm) {
    loginForm.addEventListener("submit", function (event) {
        event.preventDefault();
        login();
    });
}

if (registerForm) {
    registerForm.addEventListener("submit", function (event) {
        event.preventDefault();
        register();
    });
}

if (showRegister) showRegister.addEventListener("click", showRegisterForm);
if (showLoginButton) showLoginButton.addEventListener("click", showLoginForm);

if (toggleLoginPassword) {
    toggleLoginPassword.addEventListener("click", function () {
        togglePassword(loginPassword, toggleLoginPassword);
    });
}

if (toggleRegisterPassword) {
    toggleRegisterPassword.addEventListener("click", function () {
        togglePassword(registerPassword, toggleRegisterPassword);
    });
}

if (sendButton) sendButton.addEventListener("click", sendMessage);

if (messageInput) {
    messageInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
            event.preventDefault();
            sendMessage();
        }
    });
}

if (leaveButton) leaveButton.addEventListener("click", leaveChat);
if (logoutButton) logoutButton.addEventListener("click", logout);

setStatus(false, "Offline");
showLoginForm();
showEmptyState();
resumeSession();

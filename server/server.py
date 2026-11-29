
import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import asyncpg
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import PlainTextResponse

try:
    from database import create_pool, create_tables
except ImportError:
    from server.database import create_pool, create_tables


# =========================================
# CONFIGURATION
# =========================================

HOST = "0.0.0.0"
PORT = int(os.getenv("PORT", "10000"))

SESSION_DAYS = 30
PBKDF2_ITERATIONS = 310000
MAX_MESSAGE_CHARS = 2000

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("pychat")

pool = None

# username -> set of connected WebSocket connections
active_connections = {}
connections_lock = asyncio.Lock()


# =========================================
# PASSWORDS
# =========================================

def create_password_hash(password: str):
    salt = secrets.token_hex(16)

    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt.encode("utf-8"),
        PBKDF2_ITERATIONS,
    ).hex()

    encoded = f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt}${digest}"
    return salt, encoded


def verify_password(password: str, stored_hash: str, stored_salt=None) -> bool:
    if not stored_hash:
        return False

    try:
        # Current format: pbkdf2_sha256$iterations$salt$digest
        if stored_hash.startswith("pbkdf2_sha256$"):
            parts = stored_hash.split("$")
            if len(parts) == 4:
                iterations = int(parts[1])
                salt = parts[2]
                expected = parts[3]

                actual = hashlib.pbkdf2_hmac(
                    "sha256",
                    password.encode("utf-8"),
                    salt.encode("utf-8"),
                    iterations,
                ).hex()

                return hmac.compare_digest(actual, expected)

        # Legacy PBKDF2 format with a separate salt column.
        if stored_salt:
            for iterations in (310000, 260000, 200000, 120000, 100000):
                actual = hashlib.pbkdf2_hmac(
                    "sha256",
                    password.encode("utf-8"),
                    str(stored_salt).encode("utf-8"),
                    iterations,
                ).hex()

                if hmac.compare_digest(actual, stored_hash):
                    return True

        # Legacy unsalted hashes.
        raw = password.encode("utf-8")

        for algorithm in ("md5", "sha1", "sha256", "sha512"):
            actual = hashlib.new(algorithm, raw).hexdigest()
            if hmac.compare_digest(actual.lower(), stored_hash.lower()):
                return True

        # Legacy bcrypt hashes.
        if stored_hash.startswith(("$2a$", "$2b$", "$2y$")):
            try:
                import bcrypt
                return bcrypt.checkpw(
                    password.encode("utf-8"),
                    stored_hash.encode("utf-8"),
                )
            except Exception:
                return False

    except Exception:
        logger.exception("Password verification error")

    return False


# =========================================
# DATABASE HELPERS
# =========================================

async def get_user(username: str):
    async with pool.acquire() as conn:
        return await conn.fetchrow(
            """
            SELECT username, password_hash, password_salt
            FROM users
            WHERE LOWER(username) = LOWER($1)
            """,
            username,
        )


async def create_user(username: str, password: str):
    salt, password_hash = create_password_hash(password)

    async with pool.acquire() as conn:
        try:
            await conn.execute(
                """
                INSERT INTO users (username, password_hash, password_salt)
                VALUES ($1, $2, $3)
                """,
                username,
                password_hash,
                salt,
            )
            return True
        except asyncpg.UniqueViolationError:
            return False


async def create_session(username: str):
    token = secrets.token_urlsafe(48)
    expires_at = datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)

    async with pool.acquire() as conn:
        # Remove expired sessions for this username.
        await conn.execute(
            """
            DELETE FROM sessions
            WHERE username = $1
              AND expires_at IS NOT NULL
              AND expires_at < NOW()
            """,
            username,
        )

        await conn.execute(
            """
            INSERT INTO sessions (token, username, expires_at, created_at)
            VALUES ($1, $2, $3, NOW())
            """,
            token,
            username,
            expires_at,
        )

    return token


async def validate_session(token: str):
    if not token:
        return None

    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT s.username
            FROM sessions s
            INNER JOIN users u
                ON LOWER(u.username) = LOWER(s.username)
            WHERE s.token = $1
              AND s.expires_at > NOW()
            LIMIT 1
            """,
            token,
        )

    return row["username"] if row else None


async def delete_session(token: str):
    if not token:
        return

    async with pool.acquire() as conn:
        await conn.execute(
            "DELETE FROM sessions WHERE token = $1",
            token,
        )


# =========================================
# CONNECTION HELPERS
# =========================================

async def send_json(ws: WebSocket, data: dict):
    try:
        await ws.send_text(json.dumps(data, ensure_ascii=False))
        return True
    except Exception:
        return False


async def add_connection(username: str, ws: WebSocket):
    async with connections_lock:
        active_connections.setdefault(username, set()).add(ws)


async def remove_connection(username: str, ws: WebSocket):
    async with connections_lock:
        connections = active_connections.get(username)

        if connections:
            connections.discard(ws)

            if not connections:
                active_connections.pop(username, None)


async def send_to_user(username: str, data: dict):
    async with connections_lock:
        targets = list(active_connections.get(username, set()))

    for ws in targets:
        await send_json(ws, data)


async def broadcast(data: dict):
    async with connections_lock:
        targets = [
            ws
            for connections in active_connections.values()
            for ws in list(connections)
        ]

    for ws in targets:
        await send_json(ws, data)


async def broadcast_online_users():
    async with connections_lock:
        users = sorted(
            username
            for username, connections in active_connections.items()
            if connections
        )

    await broadcast({
        "type": "ONLINE_USERS",
        "users": users,
    })


# =========================================
# MESSAGE HELPERS
# =========================================

def format_message(row):
    created_at = row["created_at"]

    return {
        "id": row["id"],
        "sender": row["sender_username"],
        "to": row["recipient_username"],
        "text": row["content"],
        "time": created_at.isoformat() if created_at else None,
    }


async def get_message_history(username: str):
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT id, sender_username, recipient_username, content, created_at
            FROM messages
            WHERE recipient_username IS NULL
               OR sender_username = $1
               OR recipient_username = $1
            ORDER BY id ASC
            LIMIT 500
            """,
            username,
        )

    return [format_message(row) for row in rows]


async def save_message(sender: str, recipient: str, content: str):
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            INSERT INTO messages (
                sender_username,
                recipient_username,
                content,
                created_at
            )
            VALUES ($1, $2, $3, NOW())
            RETURNING id, sender_username, recipient_username, content, created_at
            """,
            sender,
            recipient or None,
            content,
        )

    return format_message(row)


async def delete_message(message_id: int, username: str):
    async with pool.acquire() as conn:
        result = await conn.execute(
            """
            DELETE FROM messages
            WHERE id = $1
              AND sender_username = $2
            """,
            message_id,
            username,
        )

    return result.endswith("1")


# =========================================
# AUTHENTICATION
# =========================================

async def authenticate(ws: WebSocket, data: dict):
    action = str(data.get("type", "")).upper()
    username = str(data.get("username", "")).strip()
    password = str(data.get("password", ""))

    if not username or not password:
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Username and password are required.",
        })
        return None

    if len(username) < 3 or len(username) > 32:
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Username must be 3–32 characters.",
        })
        return None

    if any(char.isspace() for char in username):
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Username cannot contain spaces.",
        })
        return None

    if action == "REGISTER":
        if len(password) < 6:
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Password must be at least 6 characters.",
            })
            return None

        created = await create_user(username, password)

        if not created:
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Username already exists.",
            })
            return None

    elif action == "LOGIN":
        user = await get_user(username)

        if not user or not verify_password(
            password,
            user["password_hash"],
            user["password_salt"],
        ):
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Invalid username or password.",
            })
            return None

        # Upgrade a successfully verified legacy password hash.
        if not user["password_hash"].startswith("pbkdf2_sha256$"):
            salt, new_hash = create_password_hash(password)

            async with pool.acquire() as conn:
                await conn.execute(
                    """
                    UPDATE users
                    SET password_hash = $1,
                        password_salt = $2
                    WHERE LOWER(username) = LOWER($3)
                    """,
                    new_hash,
                    salt,
                    username,
                )

        username = user["username"]

    else:
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Unknown authentication action.",
        })
        return None

    token = await create_session(username)

    await send_json(ws, {
        "type": "AUTH_OK",
        "token": token,
        "username": username,
    })

    return username


# =========================================
# WEBSOCKET
# =========================================

async def websocket_handler(ws: WebSocket):
    await ws.accept()

    username = None

    try:
        while True:
            raw = await ws.receive_text()

            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                await send_json(ws, {
                    "type": "ERROR",
                    "message": "Invalid JSON.",
                })
                continue

            if not isinstance(data, dict):
                await send_json(ws, {
                    "type": "ERROR",
                    "message": "Invalid request.",
                })
                continue

            action = str(data.get("type", "")).upper()

            # LOGIN / REGISTER
            if action in ("LOGIN", "REGISTER"):
                if username:
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "Already authenticated.",
                    })
                    continue

                username = await authenticate(ws, data)

                if username:
                    await add_connection(username, ws)

                    await send_json(ws, {
                        "type": "WELCOME",
                        "username": username,
                    })

                    history = await get_message_history(username)

                    await send_json(ws, {
                        "type": "HISTORY",
                        "messages": history,
                    })

                    await broadcast_online_users()

            # RESUME EXISTING SESSION
            elif action in ("RESUME_SESSION", "RESUME"):
                token = str(data.get("token", "")).strip()
                resumed_username = await validate_session(token)

                if not resumed_username:
                    await send_json(ws, {
                        "type": "SESSION_EXPIRED",
                        "message": "Session expired. Please log in again.",
                    })
                    continue

                username = resumed_username
                await add_connection(username, ws)

                await send_json(ws, {
                    "type": "AUTH_OK",
                    "token": token,
                    "username": username,
                })

                await send_json(ws, {
                    "type": "WELCOME",
                    "username": username,
                })

                history = await get_message_history(username)

                await send_json(ws, {
                    "type": "HISTORY",
                    "messages": history,
                })

                await broadcast_online_users()

            # SEND MESSAGE
            elif action in ("MESSAGE", "SEND_MESSAGE"):
                if not username:
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "Please log in first.",
                    })
                    continue

                content = str(data.get("text", data.get("message", ""))).strip()
                recipient = str(data.get("to") or "").strip()

                if not content:
                    continue

                if len(content) > MAX_MESSAGE_CHARS:
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": f"Message limit is {MAX_MESSAGE_CHARS} characters.",
                    })
                    continue

                if recipient and recipient.lower() == username.lower():
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "You cannot send a message to yourself.",
                    })
                    continue

                if recipient:
                    recipient_user = await get_user(recipient)

                    if not recipient_user:
                        await send_json(ws, {
                            "type": "ERROR",
                            "message": "Recipient not found.",
                        })
                        continue

                    recipient = recipient_user["username"]

                message = await save_message(
                    username,
                    recipient,
                    content,
                )

                if recipient:
                    await send_to_user(username, {
                        "type": "MESSAGE",
                        "message": message,
                        **message,
                    })

                    await send_to_user(recipient, {
                        "type": "MESSAGE",
                        "message": message,
                        **message,
                    })
                else:
                    await broadcast({
                        "type": "MESSAGE",
                        "message": message,
                        **message,
                    })

            # DELETE MESSAGE
            elif action == "DELETE_MESSAGE":
                if not username:
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "Please log in first.",
                    })
                    continue

                try:
                    message_id = int(data.get("id"))
                except (TypeError, ValueError):
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "Invalid message ID.",
                    })
                    continue

                deleted = await delete_message(message_id, username)

                if deleted:
                    await broadcast({
                        "type": "MESSAGE_DELETED",
                        "id": message_id,
                    })
                else:
                    await send_json(ws, {
                        "type": "ERROR",
                        "message": "Message not found or not yours.",
                    })

            # LOGOUT
            elif action == "LOGOUT":
                token = str(data.get("token", "")).strip()
                await delete_session(token)

                await send_json(ws, {
                    "type": "LOGOUT_OK",
                })

                if username:
                    await remove_connection(username, ws)
                    username = None
                    await broadcast_online_users()

            # PING
            elif action == "PING":
                await send_json(ws, {
                    "type": "PONG",
                })

            else:
                await send_json(ws, {
                    "type": "ERROR",
                    "message": "Unknown request type.",
                })

    except WebSocketDisconnect:
        pass

    except Exception:
        logger.exception("WebSocket error")

        try:
            await send_json(ws, {
                "type": "ERROR",
                "message": "Server error. Please reconnect.",
            })
        except Exception:
            pass

    finally:
        if username:
            await remove_connection(username, ws)
            await broadcast_online_users()

        try:
            await ws.close()
        except Exception:
            pass


# =========================================
# FASTAPI APP
# =========================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool

    pool = await create_pool()
    await create_tables(pool)

    async with pool.acquire() as conn:
        user_count = await conn.fetchval(
            "SELECT COUNT(*) FROM users"
        )
        message_count = await conn.fetchval(
            "SELECT COUNT(*) FROM messages"
        )

    logger.info(
        "DATABASE READY | users=%s | messages=%s",
        user_count,
        message_count,
    )

    logger.info("PYCHAT SERVER READY")

    yield

    if pool:
        await pool.close()
        pool = None


app = FastAPI(
    title="PyChat Server",
    lifespan=lifespan,
)


@app.get("/")
async def health():
    return PlainTextResponse("PYCHAT SERVER ONLINE")


@app.get("/health")
async def health_check():
    return {
        "status": "online",
        "service": "PyChat",
    }


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await websocket_handler(ws)


@app.websocket("/")
async def websocket_root(ws: WebSocket):
    await websocket_handler(ws)


if __name__ == "__main__":
    uvicorn.run(
        app,
        host=HOST,
        port=PORT,
        log_level="info",
    )

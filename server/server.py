
import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
import traceback

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Optional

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
PBKDF2_ITERATIONS = 310_000
MAX_MESSAGE_CHARS = 2000

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s"
)

logger = logging.getLogger("pychat")

pool: Optional[asyncpg.Pool] = None

# One user may have multiple active connections.
active_connections = {}


# =========================================
# JSON HELPERS
# =========================================

def send_json(ws: WebSocket, data: dict):
    return ws.send_text(json.dumps(data, ensure_ascii=False))


# =========================================
# PASSWORD HELPERS
# =========================================

def create_password_hash(password: str):
    salt = secrets.token_hex(16)

    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt.encode("utf-8"),
        PBKDF2_ITERATIONS
    ).hex()

    return salt, f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt}${digest}"


def verify_password(password: str, salt: Optional[str], stored_hash: str) -> bool:
    if not stored_hash:
        return False

    # New format: pbkdf2_sha256$iterations$salt$hash
    if stored_hash.startswith("pbkdf2_sha256$"):
        try:
            _, iterations, stored_salt, expected = stored_hash.split("$", 3)

            actual = hashlib.pbkdf2_hmac(
                "sha256",
                password.encode("utf-8"),
                stored_salt.encode("utf-8"),
                int(iterations)
            ).hex()

            return hmac.compare_digest(actual, expected)
        except Exception:
            return False

    # Older format: separate salt + hash.
    if salt:
        for iterations in (
            120_000,
            310_000,
            260_000,
            100_000,
            200_000
        ):
            actual = hashlib.pbkdf2_hmac(
                "sha256",
                password.encode("utf-8"),
                salt.encode("utf-8"),
                iterations
            ).hex()

            if hmac.compare_digest(actual, stored_hash):
                return True

    # Legacy unsalted hash formats.
    encoded = password.encode("utf-8")

    for algorithm in ("md5", "sha1", "sha256", "sha512"):
        actual = hashlib.new(algorithm, encoded).hexdigest()

        if hmac.compare_digest(actual.lower(), stored_hash.lower()):
            return True

    # Legacy bcrypt hashes, if bcrypt is installed.
    if stored_hash.startswith(("$2a$", "$2b$", "$2y$")):
        try:
            import bcrypt
            return bcrypt.checkpw(
                encoded,
                stored_hash.encode("utf-8")
            )
        except Exception:
            return False

    return False


# =========================================
# DATABASE HELPERS
# =========================================

async def get_user(username: str):
    async with pool.acquire() as conn:
        return await conn.fetchrow(
            """
            SELECT id, username, password_hash, password_salt
            FROM users
            WHERE LOWER(username) = LOWER($1)
            """,
            username
        )


async def create_user(username: str, password: str):
    salt, password_hash = create_password_hash(password)

    async with pool.acquire() as conn:
        return await conn.fetchrow(
            """
            INSERT INTO users (
                username,
                password_hash,
                password_salt
            )
            VALUES ($1, $2, $3)
            RETURNING id, username
            """,
            username,
            password_hash,
            salt
        )


async def create_session(user_id: int):
    raw_token = secrets.token_urlsafe(48)
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()

    expires_at = datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)

    async with pool.acquire() as conn:
        await conn.execute(
            """
            INSERT INTO sessions (
                user_id,
                token_hash,
                expires_at
            )
            VALUES ($1, $2, $3)
            """,
            user_id,
            token_hash,
            expires_at
        )

    return raw_token


async def validate_session(raw_token: str):
    if not raw_token:
        return None

    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()

    async with pool.acquire() as conn:
        return await conn.fetchrow(
            """
            SELECT
                u.id,
                u.username
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = $1
              AND s.expires_at > NOW()
            LIMIT 1
            """,
            token_hash
        )


async def delete_session(raw_token: str):
    if not raw_token:
        return

    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()

    async with pool.acquire() as conn:
        await conn.execute(
            "DELETE FROM sessions WHERE token_hash = $1",
            token_hash
        )


# =========================================
# ONLINE USERS
# =========================================

def add_connection(username: str, ws: WebSocket):
    active_connections.setdefault(username, set()).add(ws)


def remove_connection(username: str, ws: WebSocket):
    connections = active_connections.get(username)

    if connections:
        connections.discard(ws)

        if not connections:
            active_connections.pop(username, None)


async def broadcast_online_users():
    users = sorted(active_connections.keys())

    packet = {
        "type": "ONLINE_USERS",
        "users": users
    }

    for username in list(active_connections.keys()):
        for ws in list(active_connections.get(username, set())):
            try:
                await send_json(ws, packet)
            except Exception:
                remove_connection(username, ws)


# =========================================
# CHAT HISTORY
# =========================================

async def send_chat_history(ws: WebSocket, username: str):
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT
                m.id,
                sender.username AS sender,
                recipient.username AS recipient,
                m.content,
                m.created_at
            FROM messages m
            JOIN users sender ON sender.id = m.sender_id
            LEFT JOIN users recipient ON recipient.id = m.recipient_id
            WHERE
                m.recipient_id IS NULL
                OR sender.username = $1
                OR recipient.username = $1
            ORDER BY m.id ASC
            LIMIT 500
            """,
            username
        )

    messages = []

    for row in rows:
        messages.append({
            "id": row["id"],
            "sender": row["sender"],
            "recipient": row["recipient"],
            "content": row["content"],
            "created_at": row["created_at"].isoformat()
        })

    await send_json(ws, {
        "type": "HISTORY",
        "messages": messages
    })


# =========================================
# MESSAGE DELIVERY
# =========================================

async def deliver_message(username: str, packet: dict):
    connections = list(active_connections.get(username, set()))

    for ws in connections:
        try:
            await send_json(ws, packet)
        except Exception:
            remove_connection(username, ws)


async def handle_message(username: str, data: dict):
    content = str(data.get("content", "")).strip()

    if not content or len(content) > MAX_MESSAGE_CHARS:
        return {
            "type": "ERROR",
            "message": "Invalid message."
        }

    recipient_name = data.get("recipient")
    recipient_name = str(recipient_name).strip() if recipient_name else None

    async with pool.acquire() as conn:
        sender = await conn.fetchrow(
            "SELECT id, username FROM users WHERE username = $1",
            username
        )

        if not sender:
            return {
                "type": "ERROR",
                "message": "User not found."
            }

        recipient_id = None

        if recipient_name and recipient_name.lower() != "general":
            recipient = await conn.fetchrow(
                """
                SELECT id, username
                FROM users
                WHERE LOWER(username) = LOWER($1)
                """,
                recipient_name
            )

            if not recipient:
                return {
                    "type": "ERROR",
                    "message": "Recipient not found."
                }

            recipient_id = recipient["id"]
            recipient_name = recipient["username"]

        row = await conn.fetchrow(
            """
            INSERT INTO messages (
                sender_id,
                recipient_id,
                content
            )
            VALUES ($1, $2, $3)
            RETURNING id, created_at
            """,
            sender["id"],
            recipient_id,
            content
        )

    packet = {
        "type": "MESSAGE",
        "id": row["id"],
        "sender": username,
        "recipient": recipient_name,
        "content": content,
        "created_at": row["created_at"].isoformat()
    }

    if recipient_name:
        await deliver_message(username, packet)

        if recipient_name != username:
            await deliver_message(recipient_name, packet)
    else:
        for online_user in list(active_connections.keys()):
            await deliver_message(online_user, packet)

    return None


# =========================================
# DELETE MESSAGE
# =========================================

async def handle_delete_message(username: str, data: dict):
    message_id = data.get("id")

    try:
        message_id = int(message_id)
    except (TypeError, ValueError):
        return

    async with pool.acquire() as conn:
        result = await conn.execute(
            """
            DELETE FROM messages
            WHERE id = $1
              AND sender_id = (
                  SELECT id FROM users WHERE username = $2
              )
            """,
            message_id,
            username
        )

    if result.endswith(" 1"):
        packet = {
            "type": "MESSAGE_DELETED",
            "id": message_id
        }

        for online_user in list(active_connections.keys()):
            await deliver_message(online_user, packet)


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
            "message": "Username and password are required."
        })
        return None

    if len(username) < 3 or len(username) > 32:
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Username must be 3-32 characters."
        })
        return None

    if len(password) < 1 or len(password) > 128:
        await send_json(ws, {
            "type": "AUTH_ERROR",
            "message": "Invalid password."
        })
        return None

    if action == "REGISTER":
        existing = await get_user(username)

        if existing:
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Username already exists."
            })
            return None

        try:
            user = await create_user(username, password)
        except asyncpg.UniqueViolationError:
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Username already exists."
            })
            return None

    elif action == "LOGIN":
        user = await get_user(username)

        if not user or not verify_password(
            password,
            user["password_salt"],
            user["password_hash"]
        ):
            await send_json(ws, {
                "type": "AUTH_ERROR",
                "message": "Invalid username or password."
            })
            return None

        # Upgrade a successfully verified old password hash.
        if not user["password_hash"].startswith("pbkdf2_sha256$"):
            salt, new_hash = create_password_hash(password)

            async with pool.acquire() as conn:
                await conn.execute(
                    """
                    UPDATE users
                    SET password_salt = $1,
                        password_hash = $2
                    WHERE id = $3
                    """,
                    salt,
                    new_hash,
                    user["id"]
                )

    else:
        return None

    token = await create_session(user["id"])

    return {
        "id": user["id"],
        "username": user["username"],
        "token": token
    }


# =========================================
# WEBSOCKET HANDLER
# =========================================

async def websocket_endpoint(ws: WebSocket):
    await ws.accept()

    username = None
    authenticated = False

    try:
        while True:
            raw = await ws.receive_text()

            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                await send_json(ws, {
                    "type": "ERROR",
                    "message": "Invalid JSON."
                })
                continue

            if not isinstance(data, dict):
                continue

            action = str(data.get("type", "")).upper()

            # -----------------------------
            # REGISTER / LOGIN
            # -----------------------------

            if action in ("REGISTER", "LOGIN"):
                result = await authenticate(ws, data)

                if not result:
                    continue

                username = result["username"]
                authenticated = True

                add_connection(username, ws)

                await send_json(ws, {
                    "type": "AUTH_OK",
                    "username": username,
                    "token": result["token"],
                    "session_token": result["token"]
                })

                await send_json(ws, {
                    "type": "WELCOME",
                    "username": username
                })

                await send_chat_history(ws, username)
                await broadcast_online_users()

            # -----------------------------
            # RESUME SESSION
            # -----------------------------

            elif action == "RESUME_SESSION":
                token = data.get("token") or data.get("session_token")

                user = await validate_session(str(token or ""))

                if not user:
                    await send_json(ws, {
                        "type": "AUTH_ERROR",
                        "message": "Session expired. Please log in again."
                    })
                    continue

                username = user["username"]
                authenticated = True

                add_connection(username, ws)

                await send_json(ws, {
                    "type": "AUTH_OK",
                    "username": username,
                    "token": token,
                    "session_token": token
                })

                await send_json(ws, {
                    "type": "WELCOME",
                    "username": username
                })

                await send_chat_history(ws, username)
                await broadcast_online_users()

            # -----------------------------
            # LOGOUT
            # -----------------------------

            elif action == "LOGOUT":
                token = data.get("token") or data.get("session_token")

                await delete_session(str(token or ""))

                await send_json(ws, {
                    "type": "LOGOUT_OK"
                })

                break

            # -----------------------------
            # MESSAGE
            # -----------------------------

            elif action in ("MESSAGE", "SEND_MESSAGE"):
                if not authenticated:
                    continue

                error = await handle_message(username, data)

                if error:
                    await send_json(ws, error)

            # -----------------------------
            # DELETE MESSAGE
            # -----------------------------

            elif action == "DELETE_MESSAGE":
                if authenticated:
                    await handle_delete_message(username, data)

            # -----------------------------
            # PING
            # -----------------------------

            elif action == "PING":
                await send_json(ws, {
                    "type": "PONG"
                })

    except WebSocketDisconnect:
        pass

    except Exception:
        logger.error("WebSocket error:\n%s", traceback.format_exc())

        try:
            await send_json(ws, {
                "type": "ERROR",
                "message": "Server error. Please reconnect."
            })
        except Exception:
            pass

    finally:
        if username:
            remove_connection(username, ws)
            await broadcast_online_users()


# =========================================
# APPLICATION LIFESPAN
# =========================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool

    logger.info("Starting PyChat server...")

    pool = await create_pool()
    await create_tables(pool)

    async with pool.acquire() as conn:
        count = await conn.fetchval(
            "SELECT COUNT(*) FROM users"
        )

    logger.info("DATABASE READY | existing_users=%s", count)
    logger.info("PYCHAT SERVER READY")

    try:
        yield
    finally:
        if pool:
            await pool.close()
            pool = None

        logger.info("PyChat server stopped.")


# =========================================
# FASTAPI APP
# =========================================

app = FastAPI(lifespan=lifespan)


@app.get("/")
async def health():
    return PlainTextResponse("PYCHAT SERVER ONLINE")


@app.head("/")
async def health_head():
    return PlainTextResponse("PYCHAT SERVER ONLINE")


@app.websocket("/ws")
async def websocket_ws(ws: WebSocket):
    await websocket_endpoint(ws)


@app.websocket("/")
async def websocket_root(ws: WebSocket):
    await websocket_endpoint(ws)


# =========================================
# START SERVER
# =========================================

if __name__ == "__main__":
    uvicorn.run(
        app,
        host=HOST,
        port=PORT,
        log_level="info"
    )

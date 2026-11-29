
import os
import asyncpg


def get_database_url() -> str:
    url = (os.getenv("DATABASE_URL") or "").strip()

    if not url:
        raise RuntimeError("DATABASE_URL environment variable is not set.")

    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]

    return url


async def create_pool() -> asyncpg.Pool:
    dsn = get_database_url()
    use_ssl = "localhost" not in dsn and "127.0.0.1" not in dsn

    return await asyncpg.create_pool(
        dsn=dsn,
        min_size=1,
        max_size=5,
        ssl="require" if use_ssl else None,
    )


async def create_tables(pool: asyncpg.Pool) -> None:
    async with pool.acquire() as conn:

        # USERS: preserve all existing accounts and columns.
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                username VARCHAR(32) UNIQUE NOT NULL,
                password_salt VARCHAR(64),
                password_hash VARCHAR(128) NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """)

        await conn.execute("""
            ALTER TABLE users
            ADD COLUMN IF NOT EXISTS password_salt VARCHAR(64)
        """)

        # SESSIONS: add the columns expected by the current server.
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                token VARCHAR(128) PRIMARY KEY,
                username VARCHAR(32) NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """)

        await conn.execute("""
            ALTER TABLE sessions
            ADD COLUMN IF NOT EXISTS token VARCHAR(128)
        """)

        await conn.execute("""
            ALTER TABLE sessions
            ADD COLUMN IF NOT EXISTS username VARCHAR(32)
        """)

        await conn.execute("""
            ALTER TABLE sessions
            ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ
            DEFAULT NOW()
        """)

        # Old schema required these fields. New server uses token/username.
        await conn.execute("""
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'sessions'
                    AND column_name = 'user_id'
                ) THEN
                    ALTER TABLE sessions
                    ALTER COLUMN user_id DROP NOT NULL;
                END IF;

                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'sessions'
                    AND column_name = 'token_hash'
                ) THEN
                    ALTER TABLE sessions
                    ALTER COLUMN token_hash DROP NOT NULL;
                END IF;
            END $$;
        """)

        # Preserve old sessions where the old user_id still identifies a user.
        await conn.execute("""
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'sessions'
                    AND column_name = 'user_id'
                ) THEN
                    UPDATE sessions s
                    SET username = u.username
                    FROM users u
                    WHERE s.user_id = u.id
                    AND s.username IS NULL;
                END IF;
            END $$;
        """)

        await conn.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS
            idx_sessions_token_unique
            ON sessions(token)
            WHERE token IS NOT NULL
        """)

        # MESSAGES: add username-based compatibility columns.
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS messages (
                id SERIAL PRIMARY KEY,
                sender_username VARCHAR(32) NOT NULL,
                recipient_username VARCHAR(32),
                content TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """)

        await conn.execute("""
            ALTER TABLE messages
            ADD COLUMN IF NOT EXISTS sender_username VARCHAR(32)
        """)

        await conn.execute("""
            ALTER TABLE messages
            ADD COLUMN IF NOT EXISTS recipient_username VARCHAR(32)
        """)

        # Old sender_id must become nullable for new username-based inserts.
        await conn.execute("""
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'messages'
                    AND column_name = 'sender_id'
                ) THEN
                    ALTER TABLE messages
                    ALTER COLUMN sender_id DROP NOT NULL;
                END IF;
            END $$;
        """)

        # Backfill old messages without deleting or replacing them.
        await conn.execute("""
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'messages'
                    AND column_name = 'sender_id'
                ) THEN
                    UPDATE messages m
                    SET sender_username = u.username
                    FROM users u
                    WHERE m.sender_id = u.id
                    AND m.sender_username IS NULL;
                END IF;

                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'messages'
                    AND column_name = 'recipient_id'
                ) THEN
                    UPDATE messages m
                    SET recipient_username = u.username
                    FROM users u
                    WHERE m.recipient_id = u.id
                    AND m.recipient_username IS NULL;
                END IF;
            END $$;
        """)

        await conn.execute("""
            CREATE INDEX IF NOT EXISTS
            idx_messages_created_id
            ON messages (id DESC)
        """)

        await conn.execute("""
            CREATE INDEX IF NOT EXISTS
            idx_sessions_expires
            ON sessions (expires_at)
        """)

        print("DATABASE MIGRATION COMPLETE")

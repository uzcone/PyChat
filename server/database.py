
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
        command_timeout=30,
    )


async def create_tables(pool: asyncpg.Pool) -> None:
    async with pool.acquire() as conn:
        async with conn.transaction():

            # USERS
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS users (
                    id SERIAL PRIMARY KEY,
                    username VARCHAR(32) UNIQUE NOT NULL,
                    password_salt VARCHAR(128),
                    password_hash VARCHAR(256) NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)

            await conn.execute("""
                ALTER TABLE users
                ADD COLUMN IF NOT EXISTS password_salt VARCHAR(128)
            """)

            await conn.execute("""
                ALTER TABLE users
                ADD COLUMN IF NOT EXISTS password_hash VARCHAR(256)
            """)

            await conn.execute("""
                ALTER TABLE users
                ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
            """)

            # SESSIONS: current server uses token + username.
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS sessions (
                    token VARCHAR(128),
                    username VARCHAR(32),
                    expires_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ DEFAULT NOW()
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
                ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ
            """)

            await conn.execute("""
                ALTER TABLE sessions
                ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
            """)

            # Old schema compatibility: allow new username-based sessions.
            await conn.execute("""
                DO $$
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'sessions'
                          AND column_name = 'user_id'
                    ) THEN
                        ALTER TABLE sessions
                        ALTER COLUMN user_id DROP NOT NULL;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'sessions'
                          AND column_name = 'token_hash'
                    ) THEN
                        ALTER TABLE sessions
                        ALTER COLUMN token_hash DROP NOT NULL;
                    END IF;
                END $$;
            """)

            # Recover usernames for old sessions where possible.
            await conn.execute("""
                DO $$
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'sessions'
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
                CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_unique
                ON sessions(token)
                WHERE token IS NOT NULL
            """)

            await conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_sessions_expires
                ON sessions(expires_at)
            """)

            # MESSAGES
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS messages (
                    id SERIAL PRIMARY KEY,
                    sender_username VARCHAR(32),
                    recipient_username VARCHAR(32),
                    content TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    read_at TIMESTAMPTZ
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

            await conn.execute("""
                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS content TEXT
            """)

            await conn.execute("""
                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
            """)

            await conn.execute("""
                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ
            """)

            # Old ID-based message columns are kept, but made optional.
            await conn.execute("""
                DO $$
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'messages'
                          AND column_name = 'sender_id'
                    ) THEN
                        ALTER TABLE messages
                        ALTER COLUMN sender_id DROP NOT NULL;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'messages'
                          AND column_name = 'recipient_id'
                    ) THEN
                        ALTER TABLE messages
                        ALTER COLUMN recipient_id DROP NOT NULL;
                    END IF;
                END $$;
            """)

            # Backfill usernames from the old user ID columns.
            await conn.execute("""
                DO $$
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema()
                          AND table_name = 'messages'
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
                        WHERE table_schema = current_schema()
                          AND table_name = 'messages'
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
                CREATE INDEX IF NOT EXISTS idx_messages_created_id
                ON messages (id DESC)
            """)

            await conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_messages_sender
                ON messages (sender_username)
            """)

            await conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_messages_recipient
                ON messages (recipient_username)
            """)

    print("DATABASE MIGRATION COMPLETE")

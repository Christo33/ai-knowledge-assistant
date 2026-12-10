# P02 database and collection API

Use Node.js 24, npm and Docker Compose v2. Run these commands from the repository root. Create a private `.env` if you do not have one. Preserve any existing values you still need.

```sh
(umask 077 && cp -n .env.example .env)
```

Generate two independent values with `openssl rand -hex 32`. Set one as `POSTGRES_PASSWORD` and the other as `COLLECTIONS_API_KEY`. Set `DATABASE_URL` to `postgresql://knowledge_assistant:<password>@127.0.0.1:5433/knowledge_assistant?connection_limit=5`, substituting the generated PostgreSQL password. Never commit `.env` or put the key in a `VITE_*` variable.

```sh
npm ci
docker compose up -d --wait
npm run db:generate
npm run db:migrate
npm run typecheck
npm run lint
npm run build
```

The Compose service runs PostgreSQL 17 with pgvector on loopback port 5433. The container has a 512 MiB memory limit and one CPU. PostgreSQL uses 64 MB of shared buffers and accepts up to 20 connections. Prisma's PostgreSQL driver caps its pool at five connections. Prisma CLI and Client are both pinned to 6.19.3. Client generation uses the bundled query compiler. Migrations use Prisma 6's JavaScript schema engine with a PostgreSQL adapter that supports the catalog's `name` type.

Docker needs working cgroup memory and CPU controllers to enforce the limits. Check `docker info` if the reported limit from `docker compose stats` differs from 512 MiB.

Run `npm run dev:api` and `npm run dev:web` in separate terminals. Open `http://localhost:4201` and confirm it displays **API online**. The health endpoint remains public on the local API at `http://localhost:4200/api/health`. With `NODE_ENV=development`, open `http://localhost:4200/api/docs` and use **Authorize** to supply the temporary key in the `X-API-Key` header. Keep both servers on loopback.

| Method and route | Successful response |
| --- | --- |
| `GET /api/collections?limit=50&offset=0` | 200, newest collections first. Limit range 1–100, offset range 0–10,000. |
| `GET /api/collections/{id}` | 200, collection identified by UUID. |
| `POST /api/collections` | 201, collection created. |
| `PATCH /api/collections/{id}` | 200, collection updated. Supply at least one field. |

Create requires a name of 1–100 characters after trimming. Description is optional and supports up to 1,000 characters. Set it to `null` to clear it. Invalid input returns 400, missing or invalid keys return 401, missing collections return 404, and duplicate names return 409. A missing or malformed configured key disables collection access.

Verify PostgreSQL and the applied migration using a local SQL session.

```sh
docker compose exec db psql -U knowledge_assistant -d knowledge_assistant \
  -c 'SHOW server_version' \
  -c "SELECT extversion FROM pg_extension WHERE extname = 'vector'" \
  -c 'SELECT migration_name, finished_at FROM _prisma_migrations'
docker compose stats --no-stream
ps -eo pid,rss,comm --sort=-rss | head
```

Stop the API and frontend with Ctrl+C, then run `docker compose stop` to retain the named volume. The initial password applies when PostgreSQL initializes the volume. For an existing volume, changing `.env` also requires updating the database role's password.

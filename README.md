# Payment Service

A REST API for managing wallets, transferring funds, and reserving and capturing payments. The service uses Node.js 24, TypeScript in strict mode, NestJS, TypeORM, PostgreSQL 16, Redis 7, and BullMQ. Integration tests use Jest and Supertest.

## Quick start

You'll need Docker with Compose. Run this command from the project root.

```sh
docker compose up --build
```

Compose starts PostgreSQL, Redis, the API with its BullMQ workers, and a local webhook receiver. Database migrations run before the API starts. The default configuration works without an `.env` file.

- [Swagger UI](http://localhost:3000/docs) and [OpenAPI specification](http://localhost:3000/openapi.json)
- The services listen on `127.0.0.1` at ports `3000` (API), `3001` (webhook receiver), `55432` (PostgreSQL), and `56379` (Redis).
- `docker compose down` stops the services and preserves PostgreSQL data in the `pgdata` volume.

### Example from the assignment

Run the demo in a second terminal. The script registers a new user, sends HTTP requests, and checks the balances in each row of the table below. The payment and transaction history remain in the local database after the demo.

```sh
docker compose exec -T api node --input-type=module < scripts/demo.mjs
docker compose logs receiver
```

| Action | Total balance | Available | Reserved |
|---|---:|---:|---:|
| Deposit $1,000 | 100000 | 100000 | 0 |
| Reserve $250 | 100000 | 75000 | 25000 |
| Capture $100 | 90000 | 75000 | 15000 |
| Cancel the remaining reservation | 90000 | 90000 | 0 |

The API expresses all amounts in cents or pence. PostgreSQL stores monetary values as `bigint`. To preserve precision in JSON and JavaScript, the API limits amounts and balances to `Number.MAX_SAFE_INTEGER`. Request amounts must be positive integers.

### Sample data and Swagger UI

```sh
docker compose exec api npm run seed
```

This command creates two users, `alice@example.com` and `bob@example.com`. Each user has the password `local-demo-123` and a USD wallet with a balance of $1,000. The command skips existing users and prints the IDs of newly created wallets to the terminal.

1. In Swagger UI, call `POST /auth/login` with `email` and `password`. Select **Authorize** and paste the `accessToken` value.
2. Call `GET /wallets`. You'll need both users' wallet IDs to make a transfer.
3. Set a unique `Idempotency-Key` header, such as a UUID, for each new financial POST request, including wallet creation. When retrying a request, reuse the same key, path, and JSON body.

## Integration tests

```sh
docker compose --profile test run --rm --build tests
docker compose --profile test stop test-db test-redis
```

The first command starts dedicated PostgreSQL and Redis instances. PostgreSQL stores the `payment_service_test` database in tmpfs. The API runs inside the Jest process. The second command stops the test dependencies. You can leave the main service running.

The [test suite](test/payment-service.spec.ts) checks wallet balances against the sum of ledger entries and the outstanding amounts on active payments. It covers 100 concurrent transfers, 20 repetitions of the same request, application restarts, transfers in opposite directions, a trigger failure while crediting a wallet, and races between capture and cancellation. It also checks access control, pagination cursors, and JWT rotation.

To test recovery, the suite drops the TCP connection to Redis. A local HTTP server verifies that the service retries webhook delivery after a 503 response and stops after five failed attempts.

The following reconciliation query checks all wallets and returns only discrepancies. An empty result means all balances match.

```sh
docker compose exec -T postgres psql -U payment_service -d payment_service < scripts/reconcile.sql
```

## API reference

| Method and path | Purpose and JSON fields |
|---|---|
| `POST /auth/register`, `POST /auth/login` | Provide an `email` and a `password` of 8–128 characters. Registration creates a USD wallet. |
| `POST /auth/refresh` | Exchange a `refreshToken` for a new token pair. |
| `POST /auth/logout` | Revoke the session associated with the current bearer token. |
| `GET /wallets`, `GET /wallets/:id` | List your wallets or retrieve one wallet. Each includes `total`, `available`, and `reserved` balances. |
| `POST /wallets` | Set `currency` to USD, EUR, or GBP. Each user can have one wallet per currency. |
| `POST /wallets/:id/deposit` | Deposit the specified `amount`. Available only when `APP_ENV=local`. |
| `POST /transfers` | Provide `fromWalletId`, `toWalletId`, and `amount`. Both wallets must use the same currency. |
| `GET /wallets/:id/history` | Query transaction history using `type`, `from`, `to`, `limit`, and `cursor`. |
| `POST /payments` | Reserve funds by providing `walletId`, `amount`, and a future `expiresAt` timestamp. |
| `GET /payments`, `GET /payments/:id` | List your payments or retrieve details of a single payment. |
| `POST /payments/:id/capture` | Send `{"amount":1000}` for a partial capture or `{}` to capture the entire remaining amount. |
| `POST /payments/:id/cancel` | Send `{}` to release the remaining reservation. Previously captured amounts stay charged. |

Protected routes require the `Authorization: Bearer <accessToken>` header. Use ISO 8601 timestamps with a time zone and millisecond precision.

Transaction history includes the `from` timestamp and excludes the `to` timestamp. Entries appear in descending order by ledger entry number. To fetch the next page, pass `nextCursor` as `cursor` and keep the same filters. Stop when the response returns `null` for the next cursor. Page sizes range from 1 to 100 entries and default to 20.

### Common errors

| HTTP status | Cause |
|---|---|
| `400` | Invalid input or a missing idempotency key |
| `401` | Invalid session |
| `404` | The resource does not exist or belongs to another user |
| `409` | Insufficient funds, an idempotency key conflict, or an invalid payment state |

## How the service maintains consistency

### Database schema and ledger

The [initial migration](src/db/migrations/initial.ts) defines the tables and constraints. TypeORM manages the connection pool, migrations, transactions, and savepoints. The service uses parameterized SQL for queries that lock rows or modify data.

- `users` stores password hashes generated with scrypt and a unique salt per password. `sessions` stores refresh token hashes. Access JWTs expire after 15 minutes and refresh JWTs after 30 days. A conditional `UPDATE` checks the previous hash so each refresh token works only once. The authentication guard checks the session on every protected request, so logging out revokes access immediately.
- `wallets` stores available and reserved balances. Their sum gives the `total` balance. Database constraints prevent negative balances.
- `ledger` records changes to both balances, starting from zero. Inserting an entry fires a trigger that updates the wallet in the same transaction. Triggers prevent direct balance changes, updates or deletions of ledger entries, and truncation of the ledger. Both entries in a transfer share an `operation_id`. Entries related to a reservation reference the payment through `payment_id`.
- `payments` stores the original amount, the amount already captured, the payment status, and the expiration time. For payments in the `reserved` or `partial` state, the remaining amount is `amount - captured`. For `captured`, `cancelled`, and `expired` payments, it is zero.
- `idempotency` stores the results of financial requests. `webhooks` stores events and their delivery status.

### Concurrent requests

The service uses the `READ COMMITTED` isolation level with explicit row locks. It checks balances after `SELECT ... FOR UPDATE`. Transfers lock both wallets in ascending UUID order, so transfers in opposite directions acquire locks in the same order. If either ledger entry fails, both sides of the transfer roll back.

When updating an existing payment, the service locks the payment first and then the wallet. The `UPDATE` statement checks the expiration time using PostgreSQL's `clock_timestamp()`. Waiting for a lock does not extend the reservation. Once the reservation expires, capture and cancellation requests return 409. An expiration job releases the remaining funds. If the job runs again, it skips the closed payment.

### Idempotency

The [idempotency interceptor](src/finance/idempotency.ts) inserts the `(user_id, key)` pair under a unique constraint. A concurrent request with the same pair waits for the first transaction to finish. The service computes a SHA-256 hash of the HTTP method, URL, and JSON body with sorted keys. If the hash matches, the service returns the original HTTP status and response body. Reusing the key with a different path or body returns 409. Keys must contain 1–128 visible ASCII characters without spaces.

The service commits the result and ledger entries in the same transaction. If a business rule fails, the operation rolls back to a savepoint and the service retains the 4xx response for retries. An internal failure rolls back the entire transaction, so the client can safely retry the request. Idempotency records persist indefinitely across restarts. For long-term use, configure a cleanup policy that retains records for at least 24 hours.

### Redis, payment expiration, and webhooks

When the service creates a payment or changes its status, it saves an event snapshot in the same transaction. A subsequent partial capture that leaves the status at `partial` creates a ledger entry without emitting another event. Active payments whose `expires_at` timestamp has passed serve as the source of jobs that release reserved funds.

Every 500 ms, the [dispatcher](src/jobs/dispatcher.ts) reads up to 100 ready jobs of each type from PostgreSQL. Each BullMQ queue has its own worker. A stable `jobId` helps prevent duplicate jobs. If Redis loses data, the dispatcher queues unfinished jobs again. Funds held by expired reservations remain unavailable until the worker resumes processing them.

The [webhook worker](src/jobs/webhooks.ts) sends a POST request to `WEBHOOK_URL`. The `X-Signature` header contains the hex-encoded HMAC-SHA256 signature of the raw JSON bytes, computed with `WEBHOOK_SECRET`. The `X-Event-Id` header matches the `eventId` in the body.

The request times out after 5 seconds. Any 2xx response counts as a successful delivery. The worker makes up to five attempts, with delays of 1, 2, 4, and 8 seconds between attempts. The attempt limit and retry schedule survive queue recovery. Before sending the HTTP request, the worker claims the event for 30 seconds and releases the database connection.

If the receiver accepts a request and the worker exits before recording the result, the receiver may get the same event again. Receivers should deduplicate events by `eventId`. Events may arrive out of order. An interrupted attempt counts toward the limit. Once the worker exhausts all attempts, the database retains the `failed` status and the reason for the failure.

```sh
docker compose exec postgres psql -U payment_service -d payment_service -c 'SELECT event_id, status, attempts, last_error, delivered_at FROM webhooks'
```

## Local development and limitations

To run the API on the host, use Node.js 24 and make sure port 3000 is free. If the API is already running in Compose, stop it first with `docker compose stop api`.

```sh
cp .env.example .env
docker compose up -d postgres redis receiver
npm ci
npm run check
npm run build
npm run migrate
npm run seed
npm run dev
```

The Compose configuration is intended for local demos. It uses publicly known test secrets and runs the API and workers in a single process.

Before deploying beyond your local machine, replace the test secrets, disable `APP_ENV=local`, restrict network access to the database ports, and monitor webhook deliveries marked `failed`. Use a dedicated application role without permission to change the schema. The schema owner can disable triggers.

Transaction history supports pagination. The payments endpoint currently returns the full list in a single response.

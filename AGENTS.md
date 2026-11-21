# AGENTS.md

## Runtime / verification

- Everything is in `index.js`: one Express 5 app, ESM (`"type": "module"`), no build, no route split, no tests, no lint/format config, no CI. `npm test` is a placeholder that always exits 1.
- Start with `node index.js` (there is no `start` script). Requires Node >= 20.19.0 (mongodb 7 in `package-lock.json`); `PORT` defaults to 5000.
- `.env` is gitignored and has no `.env.example`. Required keys: `DB_USER_NAME`, `DB_USER_PASSWORD`, `IMGBB_API_KEY`. Do not commit or print its values.
- The Atlas cluster host is hardcoded (`cluster0.nutiwnu.mongodb.net`); env vars are only credentials. DB is `FixMate`. DNS is overridden to `8.8.8.8`/`1.1.1.1` at startup.
- `index.js` calls `connectToMongoDB()` with top-level await: no DB connection means no server, and importing the module attempts a real connection. `node --check index.js` is the only offline syntax check; otherwise verify endpoints manually against a live DB.

## Data / trust model

- Collections: `user` (singular), `services`, `bookings`, `payments`, `subscriptionSettings`, `technicianSubscriptions`.
- No auth middleware. Identity comes from client-supplied `technicianId` / `customerId` in body or query; CORS is open. Admin endpoints (`/services/:id/approve`, `/services/:id/reject`, `/subscription/settings`, `/subscription/technicians`, `/subscription/:technicianId`) are unguarded — don't assume role checks exist.
- `/profile-image` only uploads to ImgBB and returns `imageUrl`; the client persists it on the Better Auth user record.

## Domain rules to preserve

- Services: `POST /services` requires `title`, `category`, `description`, `serviceArea`, `price`, `technicianId`, and an image; uploads base64 to ImgBB (multer memory storage, image-only, 5MB max) and always sets `approvalStatus: "pending"`. `/services/approved` and `/services/:id` only return `approved` + `available`; `/services` returns all docs, optionally filtered by `technicianId` / `approvalStatus`. Technicians may change availability only on their own approved service.
- Subscriptions: 3 free services by default, counted by every `services` doc with that `technicianId` (any status); default amount 1000. Settings live in `subscriptionSettings` under key `technician_subscription`. An `active` doc in `technicianSubscriptions` unlocks unlimited posts; enforcement happens only in `POST /services`, before the ImgBB upload. `/subscription/pay` dedupes payments by `subscriptionSessionId`, so callers should always send `stripeSessionId`.
- Bookings: `pending -> accepted|declined` requires matching `technicianId`; `accepted -> paid` requires matching `customerId`. `/bookings/:id/:action` enforces both actor and current status, and inserts at most one `payments` row per `bookingId`.
- `payments` holds both booking payments and subscription payments; `/payments` filters only by `customerId` / `technicianId`.
- Mutation and error responses generally use `{ success: true|false, message }` (400/403/404/409 for validation/permission/state errors); several GETs (`/users`, `/services`, `/bookings`, `/payments`) return raw arrays. Preserve both shapes.

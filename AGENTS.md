# AGENTS.md

## Runtime / verification

- Everything is in `index.js`: one Express 5 app, ESM (`"type": "module"`), no build, no route split, no tests, no lint/format config, no CI. `npm test` is a placeholder that always exits 1.
- Start with `node index.js` (there is no `start` script). Requires Node >= 20.19.0 (mongodb 7 in `package-lock.json`); `PORT` defaults to 5000.
- `.env` is gitignored and has no `.env.example`. Required keys: `DB_USER_NAME`, `DB_USER_PASSWORD`, `IMGBB_API_KEY`, `FIXMATE_SERVICE_TOKEN` (must match the client's value). Do not commit or print its values.
- Session validation needs the client reachable at `BETTER_AUTH_URL` or `NEXT_PUBLIC_BETTER_AUTH_URL` (default `http://localhost:3000`); the server calls `/api/auth/get-session` with the forwarded cookie.
- The Atlas cluster host is hardcoded (`cluster0.nutiwnu.mongodb.net`); env vars are only credentials. DB is `FixMate`. DNS is overridden to `8.8.8.8`/`1.1.1.1` at startup.
- `index.js` calls `connectToMongoDB()` with top-level await: no DB connection means no server, and importing the module attempts a real connection. `node --check index.js` is the only offline syntax check; otherwise verify endpoints manually against a live DB.

## Auth / trust model

- Public: `GET /`, `GET /services`, `GET /services/approved`, `GET /services/:id`, `GET /subscription/settings`, `GET /subscription/status`. Every other route runs `verifyToken` plus `verifyCustomer`, `verifyTechnician`, or `verifyAdmin`; no session = 401, wrong role = 403.
- `verifyToken` reads the forwarded Better Auth cookie and attaches `req.authUser`. Identity fields (`customerId`, `technicianId`) come from the session, never from body or query, so changing an ID/email in a URL cannot reach another user's data. A null role is treated as `customer`.
- Stripe webhook and success-page fulfillment cannot carry a user cookie; they call `/internal/bookings/:id/pay` and `/internal/subscription/pay` with the `x-fixmate-service-token` header instead.
- Collections: `user` (singular), `services`, `bookings`, `payments`, `subscriptionSettings`, `technicianSubscriptions`.
- `/profile-image` only uploads to ImgBB and returns `imageUrl`; the client persists it on the Better Auth user record.

## Domain rules to preserve

- Services: `POST /services` (technician) requires `title`, `category`, `description`, `serviceArea`, `price`, and an image; uploads base64 to ImgBB (multer memory storage, image-only, 4 MiB limit despite the "5MB" error text) and always sets `approvalStatus: "pending"`. `/services/approved` and `/services/:id` only return `approved` + `available`; `/services` returns all docs, optionally filtered by `technicianId` / `approvalStatus`. Technicians may change availability only on their own approved service.
- Subscriptions: 3 free services by default, counted by every `services` doc with that `technicianId` (any status); default amount 1000. Settings live in `subscriptionSettings` under key `technician_subscription`. An `active` doc in `technicianSubscriptions` unlocks unlimited posts; enforcement happens only in `POST /services`, before the ImgBB upload. `/subscription/pay` dedupes payments by `subscriptionSessionId`, so callers should always send `stripeSessionId`.
- Bookings: `requested → accepted|rejected|cancelled`, `accepted → in-progress|cancelled`, `in-progress → completed|cancelled`. `completed`, `rejected`, `cancelled`, and `paid` are terminal; any other transition returns 409. `/bookings/:id/:action` requires the owning technician and validates the current status.
- Payment: `PATCH /bookings/:id/pay` requires the owning customer, `status === "completed"`, and `paymentStatus !== "paid"`; a 409 covers double fulfillment from webhook and success page.
- `payments` holds both booking payments and subscription payments; `/payments` filters only by the authenticated user's identity.
- Mutation and error responses generally use `{ success: true|false, message }` (400/401/403/404/409 for validation/auth/permission/state errors); several GETs (`/users`, `/services`, `/bookings`, `/payments`) return raw arrays. Preserve both shapes.

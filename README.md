# Kammaren API

Backend för iOS-appen **Kammaren** (intresserum, Köp/Sälj, affärschatt i realtid och moderering).
Byggd med **Node.js (Express)**, **PostgreSQL** (`pg`) och **WebSockets** (`ws`), redo för Render.

## Mappstruktur

```text
kammaren-api/
├── .env.example
├── .gitignore
├── package.json
├── README.md
├── db/
│   └── schema.sql              # Tabeller: users, listings, listing_messages, reports, user_blocks
└── src/
    ├── server.js               # Express + HTTP-server + WebSocket-server
    ├── db.js                   # PostgreSQL-pool (SSL i production)
    ├── middleware/
    │   └── auth.js             # optionalAuth, requireAuth, HS256 JWT
    ├── routes/
    │   ├── auth.js             # /v1/auth/register, /login, /me
    │   ├── listings.js         # /v1/rooms/:roomId/listings, /:listingId/sold
    │   ├── messages.js         # /v1/listings/:listingId/messages
    │   ├── media.js            # /v1/media/presign (R2/S3 eller dev-fallback)
    │   └── moderation.js       # /v1/moderation/reports, /blocks
    └── services/
        └── push.js             # Säker push-stub (skippar tills env-variabler finns)

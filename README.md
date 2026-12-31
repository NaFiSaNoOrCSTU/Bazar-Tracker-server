# Bazar Tracker API (`BTT-S`)

Express 5 REST API powering **Bazar Tracker (বাজার ট্রেকার)**, backed by **MongoDB Atlas** and secured with remote **JWKS JWT verification** (`jose`) issued by Better Auth on the Next.js frontend.

- **Production Base URL:** `https://bazar-tracker-server.vercel.app`

## Tech Stack

- Node.js (ESM) & Express 5
- MongoDB Driver v8
- `jose` v6 (remote JWKS verification with `issuer` & `audience` checks)
- `cors` (strict origin allowlist) & `dotenv`
- Vercel Serverless (`vercel.json`)

## Environment Variables (`.env`)

```env
PORT=5000
MONGODB_URL=mongodb+srv://...
DB_NAME=bazar-tracker
CLIENT_URL=http://localhost:3000
JWKS_URL=http://localhost:3000/api/auth/jwks
# Optional overrides (default: origin of JWKS_URL)
# JWT_ISSUER=http://localhost:3000
# JWT_AUDIENCE=http://localhost:3000
```

> On production Vercel, add your live frontend URL to `CLIENT_URL` (comma-separated if allowing multiple origins) and set `JWKS_URL=https://<frontend-domain>/api/auth/jwks`.

## API Endpoints

### Public
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/` | Health check |
| `GET` | `/api/products` | List products (supports `?category=` and `?q=`) |
| `GET` | `/api/products/:idOrSlug` | Single product detail with markets |

### Authenticated User (Bearer JWT)
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/favourites` | List saved products joined with live prices |
| `POST` | `/api/favourites` | Save a product (`{ productSlug }`) |
| `DELETE` | `/api/favourites/:productSlug` | Remove a saved product |
| `GET` | `/api/alerts` | List price alerts with live `triggered` status |
| `POST` | `/api/alerts` | Create/update alert (`{ productSlug, condition, targetPrice }`) |
| `DELETE` | `/api/alerts/:id` | Delete an owned alert |
| `POST` | `/api/reports` | Submit a wrong-price report (`{ productSlug, market?, suggestedPrice?, note? }`) |

### Admin Only (Bearer JWT with `role: "admin"`)
| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/products` | Create product (auto-computes `change`) |
| `POST` | `/api/products/bulk` | Bulk upsert up to 500 products with batch collision & merge checks |
| `PATCH` | `/api/products/:idOrSlug` | Update product (supports clearing `lastWeek`/`lastMonth` with `null`) |
| `DELETE` | `/api/products/:idOrSlug` | Atomically delete a product |
| `GET` | `/api/reports` | List reports (optional `?status=pending\|resolved\|dismissed`) |
| `PATCH` | `/api/reports/:id` | Update report status |
| `DELETE` | `/api/reports/:id` | Delete a report |

## Collections & Indexes

- `products`: `{ id: 1 }` (unique), `{ slug: 1 }` (unique), `{ category: 1 }`
- `favourites`: `{ userId: 1, productSlug: 1 }` (unique), `{ userId: 1 }`
- `alerts`: `{ userId: 1 }`, `{ userId: 1, productSlug: 1 }`
- `reports`: `{ status: 1, createdAt: -1 }`, `{ productSlug: 1 }`

## Running Locally & Seeding

```bash
npm install
npm run dev

# Seed from ./data/products.json (or pass a custom path)
npm run seed
npm run seed -- --file ./data/products.sample.json
```

## Security & Validation Notes

- Escapes regex metacharacters in search queries (`escapeRegex`).
- Validates `slug` format, safe `http(s)` image URLs / emoji strings, and market prices (`min >= 0`, `max >= 0`, `min <= max`).
- Recomputes `change` (`dir`/`pct`) server-side on every write.
- Returns `403` for disallowed CORS origins and `503` if `MONGODB_URL` or `JWKS_URL` is misconfigured.

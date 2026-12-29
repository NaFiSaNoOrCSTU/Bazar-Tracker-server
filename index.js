import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const app = express();
const port = Number(process.env.PORT) || 5000;

const dbName = process.env.DB_NAME || "bazar-tracker";
const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));

let clientPromise = null;
let indexesEnsured = false;

async function getDb() {
  const uri = process.env.MONGODB_URL;
  if (!uri) {
    const err = new Error("MONGODB_URL is not configured in environment");
    err.statusCode = 503;
    throw err;
  }

  if (!clientPromise) {
    const client = new MongoClient(uri);
    clientPromise = client.connect().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }

  const client = await clientPromise;
  const db = client.db(dbName);

  if (!indexesEnsured) {
    const products = db.collection("products");
    await Promise.all([
      products.createIndex({ id: 1 }, { unique: true }),
      products.createIndex({ slug: 1 }, { unique: true }),
      products.createIndex({ category: 1 }),
    ]).catch((err) => {
      console.warn("Index setup warning:", err.message);
    });
    indexesEnsured = true;
  }

  return db;
}

let jwks = null;

function getJwks() {
  if (!jwks) {
    const jwksUrl = process.env.JWKS_URL;
    if (!jwksUrl) {
      throw new Error("JWKS_URL is not configured in environment");
    }
    jwks = createRemoteJWKSet(new URL(jwksUrl));
  }
  return jwks;
}

export async function verifyJWT(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      return res
        .status(401)
        .json({ message: "Unauthorized: Missing Bearer token" });
    }

    const token = authHeader.slice(7).trim();
    const { payload } = await jwtVerify(token, getJwks());
    req.user = payload;
    next();
  } catch {
    return res
      .status(401)
      .json({ message: "Unauthorized: Invalid or expired token" });
  }
}

export function verifyAdmin(req, res, next) {
  const role = req.user?.role;
  const isAdmin =
    role === "admin" ||
    (typeof role === "string" &&
      role
        .split(",")
        .map((r) => r.trim())
        .includes("admin"));

  if (!isAdmin) {
    return res.status(403).json({ message: "Forbidden: Admin access required" });
  }

  next();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function computeChange(today, yesterday) {
  const t = Number(today);
  const y = Number(yesterday);

  if (!Number.isFinite(t) || !Number.isFinite(y) || y <= 0) {
    return { dir: "flat", pct: 0 };
  }

  const diff = t - y;
  const pct = Number(((Math.abs(diff) / y) * 100).toFixed(2));
  const dir = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  return { dir, pct };
}

function sanitizeMarkets(rawMarkets) {
  if (!Array.isArray(rawMarkets)) return [];

  return rawMarkets
    .filter((m) => m && typeof m === "object" && String(m.market || "").trim())
    .map((m) => {
      const min = Number(m.min);
      const max = Number(m.max);
      return {
        market: String(m.market).trim(),
        division: String(m.division || "ঢাকা").trim(),
        min: Number.isFinite(min) ? min : 0,
        max: Number.isFinite(max) ? max : Number.isFinite(min) ? min : 0,
      };
    });
}

function buildProductPayload(input, existing = null) {
  const nameBn =
    input.nameBn !== undefined ? String(input.nameBn).trim() : existing?.nameBn;
  const slug =
    input.slug !== undefined
      ? String(input.slug).trim().toLowerCase()
      : existing?.slug;
  const category =
    input.category !== undefined
      ? String(input.category).trim().toLowerCase()
      : existing?.category;
  const categoryNameBn =
    input.categoryNameBn !== undefined
      ? String(input.categoryNameBn).trim()
      : existing?.categoryNameBn || category;
  const categoryIcon =
    input.categoryIcon !== undefined
      ? String(input.categoryIcon).trim()
      : existing?.categoryIcon || "🛒";
  const unit =
    input.unit !== undefined
      ? String(input.unit).trim()
      : existing?.unit || "kg";
  const image =
    input.image !== undefined
      ? String(input.image).trim()
      : existing?.image || categoryIcon || "🛒";

  const today =
    input.today !== undefined ? Number(input.today) : existing?.today;
  const yesterday =
    input.yesterday !== undefined
      ? Number(input.yesterday)
      : existing?.yesterday ?? today;

  if (!nameBn || !slug || !category) {
    const err = new Error("nameBn, slug, and category are required");
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isFinite(today) || today < 0) {
    const err = new Error("today must be a valid non-negative number");
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isFinite(yesterday) || yesterday < 0) {
    const err = new Error("yesterday must be a valid non-negative number");
    err.statusCode = 400;
    throw err;
  }

  const doc = {
    slug,
    nameBn,
    category,
    categoryNameBn,
    categoryIcon,
    unit,
    image,
    today,
    yesterday,
    change: computeChange(today, yesterday),
    markets:
      input.markets !== undefined
        ? sanitizeMarkets(input.markets)
        : existing?.markets || [],
    updatedAt: new Date(),
  };

  const lastWeek =
    input.lastWeek !== undefined && input.lastWeek !== ""
      ? Number(input.lastWeek)
      : existing?.lastWeek;
  if (Number.isFinite(lastWeek) && lastWeek >= 0) {
    doc.lastWeek = lastWeek;
  }

  const lastMonth =
    input.lastMonth !== undefined && input.lastMonth !== ""
      ? Number(input.lastMonth)
      : existing?.lastMonth;
  if (Number.isFinite(lastMonth) && lastMonth >= 0) {
    doc.lastMonth = lastMonth;
  }

  return doc;
}

async function getNextId(collection) {
  const latest = await collection
    .find({}, { projection: { id: 1, _id: 0 } })
    .sort({ id: -1 })
    .limit(1)
    .toArray();
  return latest.length > 0 && Number.isInteger(latest[0].id)
    ? latest[0].id + 1
    : 1;
}

function buildLookupQuery(idOrSlug) {
  const rawParam = decodeURIComponent(idOrSlug).trim();
  const numericId = Number(rawParam);
  return Number.isInteger(numericId) && String(numericId) === rawParam
    ? { id: numericId }
    : { slug: { $regex: `^${escapeRegex(rawParam)}$`, $options: "i" } };
}

// Health check
app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    service: "Bazar Tracker API",
  });
});

// GET /api/products — public product list (optional ?category= and ?q=)
app.get("/api/products", async (req, res, next) => {
  try {
    const db = await getDb();
    const productsCollection = db.collection("products");

    const filter = {};
    const category =
      typeof req.query.category === "string" ? req.query.category.trim() : "";
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";

    if (category) {
      filter.category = { $regex: `^${escapeRegex(category)}$`, $options: "i" };
    }

    if (search) {
      const pattern = escapeRegex(search);
      filter.$or = [
        { nameBn: { $regex: pattern, $options: "i" } },
        { slug: { $regex: pattern, $options: "i" } },
        { categoryNameBn: { $regex: pattern, $options: "i" } },
      ];
    }

    const products = await productsCollection
      .find(filter, { projection: { _id: 0 } })
      .sort({ id: 1 })
      .toArray();

    res.json(products);
  } catch (err) {
    next(err);
  }
});

// GET /api/products/:idOrSlug — single product detail (numeric id or slug)
app.get("/api/products/:idOrSlug", async (req, res, next) => {
  try {
    const db = await getDb();
    const productsCollection = db.collection("products");

    const product = await productsCollection.findOne(
      buildLookupQuery(req.params.idOrSlug),
      { projection: { _id: 0 } }
    );

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.json(product);
  } catch (err) {
    next(err);
  }
});

// POST /api/products — create product (Admin only)
app.post("/api/products", verifyJWT, verifyAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const productsCollection = db.collection("products");

    const payload = buildProductPayload(req.body || {});
    const requestedId = Number(req.body?.id);
    const id =
      Number.isInteger(requestedId) && requestedId > 0
        ? requestedId
        : await getNextId(productsCollection);

    const existingSlug = await productsCollection.findOne({
      slug: payload.slug,
    });
    if (existingSlug) {
      return res
        .status(409)
        .json({ message: `Product with slug "${payload.slug}" already exists` });
    }

    const existingId = await productsCollection.findOne({ id });
    if (existingId) {
      return res
        .status(409)
        .json({ message: `Product with id ${id} already exists` });
    }

    const doc = { id, ...payload };
    await productsCollection.insertOne(doc);

    const { _id, ...responseDoc } = doc;
    res.status(201).json(responseDoc);
  } catch (err) {
    next(err);
  }
});

// POST /api/products/bulk — bulk JSON import/upsert (Admin only)
app.post(
  "/api/products/bulk",
  verifyJWT,
  verifyAdmin,
  async (req, res, next) => {
    try {
      const items = Array.isArray(req.body) ? req.body : req.body?.products;
      if (!Array.isArray(items) || items.length === 0) {
        return res
          .status(400)
          .json({ message: "Provide a non-empty array of products" });
      }

      if (items.length > 500) {
        return res
          .status(400)
          .json({ message: "Maximum 500 products per bulk import" });
      }

      const db = await getDb();
      const productsCollection = db.collection("products");

      let nextId = await getNextId(productsCollection);
      const ops = [];

      for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        let payload;
        try {
          payload = buildProductPayload(raw || {});
        } catch (err) {
          return res.status(400).json({
            message: `Invalid item at index ${i}: ${err.message}`,
          });
        }

        const existingBySlug = await productsCollection.findOne(
          { slug: payload.slug },
          { projection: { id: 1 } }
        );

        const requestedId = Number(raw?.id);
        const id = existingBySlug
          ? existingBySlug.id
          : Number.isInteger(requestedId) && requestedId > 0
            ? requestedId
            : nextId++;

        if (id >= nextId) {
          nextId = id + 1;
        }

        ops.push({
          updateOne: {
            filter: { slug: payload.slug },
            update: { $set: { id, ...payload } },
            upsert: true,
          },
        });
      }

      const result = await productsCollection.bulkWrite(ops);
      res.json({
        message: "Bulk import complete",
        total: items.length,
        inserted: result.upsertedCount,
        updated: result.modifiedCount,
      });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/products/:idOrSlug — update product (Admin only)
app.patch(
  "/api/products/:idOrSlug",
  verifyJWT,
  verifyAdmin,
  async (req, res, next) => {
    try {
      const db = await getDb();
      const productsCollection = db.collection("products");

      const query = buildLookupQuery(req.params.idOrSlug);
      const existing = await productsCollection.findOne(query);

      if (!existing) {
        return res.status(404).json({ message: "Product not found" });
      }

      const payload = buildProductPayload(req.body || {}, existing);

      if (payload.slug !== existing.slug) {
        const slugTaken = await productsCollection.findOne({
          slug: payload.slug,
          id: { $ne: existing.id },
        });
        if (slugTaken) {
          return res.status(409).json({
            message: `Slug "${payload.slug}" is already used by another product`,
          });
        }
      }

      await productsCollection.updateOne({ id: existing.id }, { $set: payload });

      res.json({ id: existing.id, ...payload });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/products/:idOrSlug — delete product (Admin only)
app.delete(
  "/api/products/:idOrSlug",
  verifyJWT,
  verifyAdmin,
  async (req, res, next) => {
    try {
      const db = await getDb();
      const productsCollection = db.collection("products");

      const result = await productsCollection.findOneAndDelete(
        buildLookupQuery(req.params.idOrSlug),
        { projection: { _id: 0 } }
      );

      if (!result) {
        return res.status(404).json({ message: "Product not found" });
      }

      res.json({ message: "Product deleted", product: result });
    } catch (err) {
      next(err);
    }
  }
);

// 404 handler for unknown routes
app.use((_req, res) => {
  res.status(404).json({ message: "Route not found" });
});

// Error handler
app.use((err, _req, res, _next) => {
  if (err?.code === 11000) {
    return res.status(409).json({ message: "Duplicate product id or slug" });
  }
  const status = err.statusCode || 500;
  console.error(`[API Error ${status}]:`, err.message);
  res.status(status).json({
    message: status === 500 ? "Internal server error" : err.message,
  });
});

if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`Bazar Tracker API listening on http://localhost:${port}`);
  });
}

export default app;

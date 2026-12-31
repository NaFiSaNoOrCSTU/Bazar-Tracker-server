import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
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
      const err = new Error("Not allowed by CORS");
      err.statusCode = 403;
      return callback(err);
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
    const favourites = db.collection("favourites");
    const alerts = db.collection("alerts");
    const reports = db.collection("reports");
    try {
      await Promise.all([
        products.createIndex({ id: 1 }, { unique: true }),
        products.createIndex({ slug: 1 }, { unique: true }),
        products.createIndex({ category: 1 }),
        favourites.createIndex({ userId: 1, productSlug: 1 }, { unique: true }),
        favourites.createIndex({ userId: 1 }),
        alerts.createIndex({ userId: 1 }),
        alerts.createIndex({ userId: 1, productSlug: 1 }),
        reports.createIndex({ status: 1, createdAt: -1 }),
        reports.createIndex({ productSlug: 1 }),
      ]);
      indexesEnsured = true;
    } catch (err) {
      console.warn("Index setup warning:", err.message);
    }
  }

  return db;
}

let jwks = null;
let jwtOrigin = null;

function getJwtConfig() {
  if (!jwks) {
    const jwksUrl = process.env.JWKS_URL;
    if (!jwksUrl) {
      const err = new Error("JWKS_URL is not configured in environment");
      err.statusCode = 503;
      throw err;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(jwksUrl);
    } catch {
      const err = new Error("JWKS_URL is not a valid URL");
      err.statusCode = 503;
      throw err;
    }
    jwks = createRemoteJWKSet(parsedUrl);
    jwtOrigin = parsedUrl.origin;
  }
  return {
    jwks,
    issuer: process.env.JWT_ISSUER || jwtOrigin,
    audience: process.env.JWT_AUDIENCE || jwtOrigin,
  };
}

export async function verifyJWT(req, res, next) {
  let jwtConfig;
  try {
    jwtConfig = getJwtConfig();
  } catch (err) {
    return next(err);
  }

  try {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      return res
        .status(401)
        .json({ message: "Unauthorized: Missing Bearer token" });
    }

    const token = authHeader.slice(7).trim();
    const { payload } = await jwtVerify(token, jwtConfig.jwks, {
      issuer: jwtConfig.issuer,
      audience: jwtConfig.audience,
    });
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

const SLUG_REGEX = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function getTodayDateKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function updatePriceHistory(rawHistory, todayPrice) {
  const byDate = new Map();

  if (Array.isArray(rawHistory)) {
    for (const entry of rawHistory) {
      if (!entry || typeof entry !== "object") continue;
      const date = String(entry.date || "").trim();
      const price = Number(entry.price);
      if (DATE_KEY_REGEX.test(date) && Number.isFinite(price) && price >= 0) {
        byDate.set(date, price);
      }
    }
  }

  byDate.set(getTodayDateKey(), todayPrice);

  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-30)
    .map(([date, price]) => ({ date, price }));
}

function isSafeImageValue(value) {
  if (!value) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return /^https?:\/\//i.test(value);
  }
  return true;
}

function sanitizeMarkets(rawMarkets) {
  if (!Array.isArray(rawMarkets)) return [];

  const sanitized = [];
  for (let i = 0; i < rawMarkets.length; i++) {
    const m = rawMarkets[i];
    if (!m || typeof m !== "object") continue;

    const market = String(m.market || "").trim();
    if (!market) continue;

    const min = Number(m.min);
    const hasMax = m.max !== undefined && m.max !== "" && m.max !== null;
    const max = hasMax ? Number(m.max) : min;

    if (!Number.isFinite(min) || min < 0) {
      const err = new Error(
        `Market "${market}" has invalid min price (must be a non-negative number)`
      );
      err.statusCode = 400;
      throw err;
    }

    if (!Number.isFinite(max) || max < 0) {
      const err = new Error(
        `Market "${market}" has invalid max price (must be a non-negative number)`
      );
      err.statusCode = 400;
      throw err;
    }

    if (min > max) {
      const err = new Error(
        `Market "${market}" min price cannot be greater than max price`
      );
      err.statusCode = 400;
      throw err;
    }

    sanitized.push({
      market,
      division: String(m.division || "ঢাকা").trim(),
      min,
      max,
    });
  }

  return sanitized;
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

  if (!SLUG_REGEX.test(slug)) {
    const err = new Error(
      "slug must use lowercase letters, numbers, hyphens, or underscores only"
    );
    err.statusCode = 400;
    throw err;
  }

  if (!isSafeImageValue(image)) {
    const err = new Error(
      "image must be an emoji/text label or a valid http(s) URL"
    );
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
    priceHistory: updatePriceHistory(
      input.priceHistory !== undefined
        ? input.priceHistory
        : existing?.priceHistory,
      today
    ),
    updatedAt: new Date(),
  };

  const unset = {};

  if (Object.prototype.hasOwnProperty.call(input, "lastWeek")) {
    if (input.lastWeek === null || input.lastWeek === "") {
      if (existing) unset.lastWeek = "";
    } else {
      const lastWeek = Number(input.lastWeek);
      if (!Number.isFinite(lastWeek) || lastWeek < 0) {
        const err = new Error("lastWeek must be a valid non-negative number");
        err.statusCode = 400;
        throw err;
      }
      doc.lastWeek = lastWeek;
    }
  } else if (Number.isFinite(existing?.lastWeek) && existing.lastWeek >= 0) {
    doc.lastWeek = existing.lastWeek;
  }

  if (Object.prototype.hasOwnProperty.call(input, "lastMonth")) {
    if (input.lastMonth === null || input.lastMonth === "") {
      if (existing) unset.lastMonth = "";
    } else {
      const lastMonth = Number(input.lastMonth);
      if (!Number.isFinite(lastMonth) || lastMonth < 0) {
        const err = new Error("lastMonth must be a valid non-negative number");
        err.statusCode = 400;
        throw err;
      }
      doc.lastMonth = lastMonth;
    }
  } else if (Number.isFinite(existing?.lastMonth) && existing.lastMonth >= 0) {
    doc.lastMonth = existing.lastMonth;
  }

  return { doc, unset };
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

    const { doc: payload } = buildProductPayload(req.body || {});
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

      const candidateSlugs = items
        .map((raw) => String(raw?.slug || "").trim().toLowerCase())
        .filter(Boolean);
      const requestedIds = items
        .map((raw) => Number(raw?.id))
        .filter((id) => Number.isInteger(id) && id > 0);

      const [existingDocs, conflictingIdDocs, latestId] = await Promise.all([
        productsCollection
          .find({ slug: { $in: candidateSlugs } }, { projection: { _id: 0 } })
          .toArray(),
        requestedIds.length > 0
          ? productsCollection
              .find({ id: { $in: requestedIds } }, { projection: { id: 1, slug: 1, _id: 0 } })
              .toArray()
          : Promise.resolve([]),
        getNextId(productsCollection),
      ]);

      const existingBySlug = new Map(existingDocs.map((d) => [d.slug, d]));
      const existingById = new Map(conflictingIdDocs.map((d) => [d.id, d.slug]));

      let nextId = latestId;
      for (const id of requestedIds) {
        if (id >= nextId) nextId = id + 1;
      }

      const seenSlugs = new Set();
      const seenIds = new Set();
      const ops = [];

      for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        const rawSlug = String(raw?.slug || "").trim().toLowerCase();
        const existing = rawSlug ? existingBySlug.get(rawSlug) || null : null;

        let built;
        try {
          built = buildProductPayload(raw || {}, existing);
        } catch (err) {
          return res.status(400).json({
            message: `Invalid item at index ${i}: ${err.message}`,
          });
        }

        const { doc: payload, unset } = built;

        if (seenSlugs.has(payload.slug)) {
          return res.status(400).json({
            message: `Duplicate slug "${payload.slug}" in bulk payload (index ${i})`,
          });
        }
        seenSlugs.add(payload.slug);

        const requestedId = Number(raw?.id);
        let id;
        if (existing) {
          id = existing.id;
        } else if (Number.isInteger(requestedId) && requestedId > 0) {
          const ownerSlug = existingById.get(requestedId);
          if (ownerSlug && ownerSlug !== payload.slug) {
            return res.status(409).json({
              message: `Item at index ${i}: id ${requestedId} is already used by "${ownerSlug}"`,
            });
          }
          id = requestedId;
        } else {
          while (seenIds.has(nextId) || existingById.has(nextId)) {
            nextId++;
          }
          id = nextId++;
        }

        if (seenIds.has(id)) {
          return res.status(400).json({
            message: `Duplicate id ${id} in bulk payload (index ${i})`,
          });
        }
        seenIds.add(id);

        const update =
          Object.keys(unset).length > 0
            ? { $set: { id, ...payload }, $unset: unset }
            : { $set: { id, ...payload } };

        ops.push({
          updateOne: {
            filter: { slug: payload.slug },
            update,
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

      const { doc: payload, unset } = buildProductPayload(
        req.body || {},
        existing
      );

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

      const update =
        Object.keys(unset).length > 0
          ? { $set: payload, $unset: unset }
          : { $set: payload };

      await productsCollection.updateOne({ id: existing.id }, update);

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

function getUserId(req) {
  return req.user?.id || req.user?.sub || "";
}

// GET /api/favourites — authenticated user's saved products
app.get("/api/favourites", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const db = await getDb();
    const favs = await db
      .collection("favourites")
      .find({ userId }, { projection: { _id: 0 } })
      .sort({ createdAt: -1 })
      .toArray();

    if (favs.length === 0) {
      return res.json([]);
    }

    const slugs = favs.map((f) => f.productSlug);
    const products = await db
      .collection("products")
      .find({ slug: { $in: slugs } }, { projection: { _id: 0 } })
      .toArray();
    const productBySlug = new Map(products.map((p) => [p.slug, p]));

    const result = favs
      .map((f) => {
        const product = productBySlug.get(f.productSlug);
        if (!product) return null;
        return {
          productSlug: f.productSlug,
          savedAt: f.createdAt,
          product,
        };
      })
      .filter(Boolean);

    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/favourites — save a product for authenticated user
app.post("/api/favourites", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const productSlug = String(req.body?.productSlug || req.body?.slug || "")
      .trim()
      .toLowerCase();

    if (!productSlug || !SLUG_REGEX.test(productSlug)) {
      return res
        .status(400)
        .json({ message: "Valid productSlug is required" });
    }

    const db = await getDb();
    const product = await db
      .collection("products")
      .findOne({ slug: productSlug }, { projection: { _id: 0, slug: 1 } });

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const now = new Date();
    const result = await db.collection("favourites").updateOne(
      { userId, productSlug },
      { $setOnInsert: { userId, productSlug, createdAt: now } },
      { upsert: true }
    );

    const created = result.upsertedCount > 0;
    res.status(created ? 201 : 200).json({
      message: created ? "Added to favourites" : "Already in favourites",
      productSlug,
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/favourites/:productSlug — remove a saved product
app.delete(
  "/api/favourites/:productSlug",
  verifyJWT,
  async (req, res, next) => {
    try {
      const userId = String(getUserId(req)).trim();
      if (!userId) {
        return res
          .status(401)
          .json({ message: "Unauthorized: Missing user id" });
      }

      const productSlug = decodeURIComponent(req.params.productSlug)
        .trim()
        .toLowerCase();

      const db = await getDb();
      const result = await db
        .collection("favourites")
        .deleteOne({ userId, productSlug });

      if (result.deletedCount === 0) {
        return res.status(404).json({ message: "Favourite not found" });
      }

      res.json({ message: "Removed from favourites", productSlug });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/alerts — authenticated user's price alerts with live trigger status
app.get("/api/alerts", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const db = await getDb();
    const alertDocs = await db
      .collection("alerts")
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray();

    if (alertDocs.length === 0) {
      return res.json([]);
    }

    const slugs = [...new Set(alertDocs.map((a) => a.productSlug))];
    const products = await db
      .collection("products")
      .find({ slug: { $in: slugs } }, { projection: { _id: 0 } })
      .toArray();
    const productBySlug = new Map(products.map((p) => [p.slug, p]));

    const result = alertDocs
      .map((a) => {
        const product = productBySlug.get(a.productSlug);
        if (!product) return null;
        const triggered =
          a.condition === "above"
            ? product.today >= a.targetPrice
            : product.today <= a.targetPrice;

        return {
          id: String(a._id),
          productSlug: a.productSlug,
          condition: a.condition,
          targetPrice: a.targetPrice,
          triggered,
          createdAt: a.createdAt,
          product,
        };
      })
      .filter(Boolean);

    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/alerts — create or update a target price alert
app.post("/api/alerts", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const productSlug = String(req.body?.productSlug || "")
      .trim()
      .toLowerCase();
    const condition = String(req.body?.condition || "below")
      .trim()
      .toLowerCase();
    const targetPrice = Number(req.body?.targetPrice);

    if (!productSlug || !SLUG_REGEX.test(productSlug)) {
      return res
        .status(400)
        .json({ message: "Valid productSlug is required" });
    }

    if (condition !== "below" && condition !== "above") {
      return res
        .status(400)
        .json({ message: 'condition must be "below" or "above"' });
    }

    if (!Number.isFinite(targetPrice) || targetPrice < 0) {
      return res
        .status(400)
        .json({ message: "targetPrice must be a valid non-negative number" });
    }

    const db = await getDb();
    const product = await db
      .collection("products")
      .findOne({ slug: productSlug }, { projection: { _id: 0, slug: 1, today: 1 } });

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const alertsCollection = db.collection("alerts");
    const existing = await alertsCollection.findOne({
      userId,
      productSlug,
      condition,
    });

    if (!existing) {
      const count = await alertsCollection.countDocuments({ userId });
      if (count >= 50) {
        return res
          .status(400)
          .json({ message: "Maximum 50 price alerts per user" });
      }
    }

    const now = new Date();
    const result = await alertsCollection.findOneAndUpdate(
      { userId, productSlug, condition },
      {
        $set: { targetPrice, updatedAt: now },
        $setOnInsert: { userId, productSlug, condition, createdAt: now },
      },
      { upsert: true, returnDocument: "after" }
    );

    const triggered =
      condition === "above"
        ? product.today >= targetPrice
        : product.today <= targetPrice;

    res.status(existing ? 200 : 201).json({
      id: String(result._id),
      productSlug,
      condition,
      targetPrice,
      triggered,
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/alerts/:id — delete an owned price alert
app.delete("/api/alerts/:id", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid alert id" });
    }

    const db = await getDb();
    const result = await db
      .collection("alerts")
      .deleteOne({ _id: new ObjectId(id), userId });

    if (result.deletedCount === 0) {
      return res.status(404).json({ message: "Alert not found" });
    }

    res.json({ message: "Alert deleted", id });
  } catch (err) {
    next(err);
  }
});

// POST /api/reports — submit a wrong-price report (Authenticated users)
app.post("/api/reports", verifyJWT, async (req, res, next) => {
  try {
    const userId = String(getUserId(req)).trim();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: Missing user id" });
    }

    const productSlug = String(req.body?.productSlug || "")
      .trim()
      .toLowerCase();
    const market = String(req.body?.market || "").trim().slice(0, 120);
    const note = String(req.body?.note || "").trim().slice(0, 500);
    const hasSuggested =
      req.body?.suggestedPrice !== undefined &&
      req.body?.suggestedPrice !== "" &&
      req.body?.suggestedPrice !== null;
    const suggestedPrice = hasSuggested ? Number(req.body.suggestedPrice) : null;

    if (!productSlug || !SLUG_REGEX.test(productSlug)) {
      return res
        .status(400)
        .json({ message: "Valid productSlug is required" });
    }

    if (
      hasSuggested &&
      (!Number.isFinite(suggestedPrice) || suggestedPrice < 0)
    ) {
      return res
        .status(400)
        .json({ message: "suggestedPrice must be a valid non-negative number" });
    }

    if (!hasSuggested && !note) {
      return res.status(400).json({
        message: "Provide either a suggested price or a short note",
      });
    }

    const db = await getDb();
    const product = await db
      .collection("products")
      .findOne(
        { slug: productSlug },
        { projection: { _id: 0, slug: 1, nameBn: 1, today: 1, unit: 1 } }
      );

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const now = new Date();
    const doc = {
      userId,
      userName: String(req.user?.name || "User").trim().slice(0, 120),
      userEmail: String(req.user?.email || "").trim().slice(0, 160),
      productSlug: product.slug,
      productNameBn: product.nameBn,
      currentPrice: product.today,
      unit: product.unit || "kg",
      market,
      suggestedPrice,
      note,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection("reports").insertOne(doc);
    const { _id, ...responseDoc } = doc;
    res.status(201).json({ id: String(result.insertedId), ...responseDoc });
  } catch (err) {
    next(err);
  }
});

// GET /api/reports — list wrong-price reports (Admin only)
app.get("/api/reports", verifyJWT, verifyAdmin, async (req, res, next) => {
  try {
    const status = String(req.query.status || "").trim().toLowerCase();
    const filter = {};
    if (status === "pending" || status === "resolved" || status === "dismissed") {
      filter.status = status;
    }

    const db = await getDb();
    const docs = await db
      .collection("reports")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();

    res.json(
      docs.map(({ _id, ...rest }) => ({
        id: String(_id),
        ...rest,
      }))
    );
  } catch (err) {
    next(err);
  }
});

// PATCH /api/reports/:id — update report status (Admin only)
app.patch("/api/reports/:id", verifyJWT, verifyAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid report id" });
    }

    const status = String(req.body?.status || "").trim().toLowerCase();
    if (status !== "pending" && status !== "resolved" && status !== "dismissed") {
      return res.status(400).json({
        message: 'status must be "pending", "resolved", or "dismissed"',
      });
    }

    const now = new Date();
    const update = {
      status,
      updatedAt: now,
      ...(status === "pending"
        ? { resolvedAt: null, resolvedBy: "" }
        : {
            resolvedAt: now,
            resolvedBy: String(req.user?.email || req.user?.name || "admin"),
          }),
    };

    const db = await getDb();
    const updated = await db
      .collection("reports")
      .findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: update },
        { returnDocument: "after" }
      );

    if (!updated) {
      return res.status(404).json({ message: "Report not found" });
    }

    const { _id, ...rest } = updated;
    res.json({ id: String(_id), ...rest });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/reports/:id — delete a report (Admin only)
app.delete("/api/reports/:id", verifyJWT, verifyAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid report id" });
    }

    const db = await getDb();
    const result = await db
      .collection("reports")
      .deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
      return res.status(404).json({ message: "Report not found" });
    }

    res.json({ message: "Report deleted", id });
  } catch (err) {
    next(err);
  }
});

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

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URL;
const dbName = process.env.DB_NAME || "bazar-tracker";

if (!uri) {
  console.error("Missing MONGODB_URL in .env");
  process.exit(1);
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

function normalizeProduct(item, index) {
  if (!item || typeof item !== "object") {
    throw new Error(`Invalid product object at index ${index}`);
  }

  const nameBn = String(item.nameBn || "").trim();
  const slug = String(item.slug || "").trim().toLowerCase();
  const category = String(item.category || "").trim().toLowerCase();
  const today = Number(item.today);
  const yesterday =
    item.yesterday !== undefined ? Number(item.yesterday) : today;

  if (!nameBn || !slug || !category) {
    throw new Error(
      `Product at index ${index} requires nameBn, slug, and category`
    );
  }

  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(slug)) {
    throw new Error(`Product at index ${index} has invalid slug "${slug}"`);
  }

  if (!Number.isFinite(today) || today < 0 || !Number.isFinite(yesterday) || yesterday < 0) {
    throw new Error(
      `Product "${slug}" must have valid non-negative today and yesterday prices`
    );
  }

  return {
    ...item,
    slug,
    nameBn,
    category,
    today,
    yesterday,
    change: computeChange(today, yesterday),
    updatedAt: new Date(),
  };
}

function loadProductsFromFile() {
  const fileArgIndex = process.argv.indexOf("--file");
  const targetFile =
    fileArgIndex !== -1 && process.argv[fileArgIndex + 1]
      ? process.argv[fileArgIndex + 1]
      : "./data/products.json";

  const filePath = path.resolve(targetFile);

  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Seed file not found: ${filePath}\nCreate data/products.json or pass --file <path>`
    );
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new Error("Seed JSON file must contain an array of products");
  }

  const seenSlugs = new Set();
  return parsed.map((item, index) => {
    const normalized = normalizeProduct(item, index);
    if (seenSlugs.has(normalized.slug)) {
      throw new Error(`Duplicate slug "${normalized.slug}" in seed file`);
    }
    seenSlugs.add(normalized.slug);
    return normalized;
  });
}

async function seed() {
  const client = new MongoClient(uri);

  try {
    const products = loadProductsFromFile();
    console.log(`Loaded ${products.length} products from local JSON.`);

    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection("products");

    await collection.createIndex({ id: 1 }, { unique: true });
    await collection.createIndex({ slug: 1 }, { unique: true });
    await collection.createIndex({ category: 1 });

    if (products.length === 0) {
      console.log("No products to insert. Indexes ensured.");
      return;
    }

    const existingDocs = await collection
      .find({}, { projection: { id: 1, slug: 1, _id: 0 } })
      .toArray();
    const existingBySlug = new Map(existingDocs.map((d) => [d.slug, d.id]));
    const usedIds = new Set(existingDocs.map((d) => d.id));
    let nextId =
      existingDocs.reduce(
        (max, d) => (Number.isInteger(d.id) && d.id > max ? d.id : max),
        0
      ) + 1;

    const ops = products.map((product) => {
      let id = existingBySlug.get(product.slug);
      if (id === undefined) {
        const requestedId = Number(product.id);
        if (Number.isInteger(requestedId) && requestedId > 0 && !usedIds.has(requestedId)) {
          id = requestedId;
        } else {
          while (usedIds.has(nextId)) nextId++;
          id = nextId++;
        }
        usedIds.add(id);
      }

      return {
        updateOne: {
          filter: { slug: product.slug },
          update: { $set: { ...product, id } },
          upsert: true,
        },
      };
    });

    const result = await collection.bulkWrite(ops);
    console.log(
      `Seed complete (db: ${dbName}) — inserted: ${result.upsertedCount}, updated: ${result.modifiedCount}`
    );
  } finally {
    await client.close();
  }
}

seed().catch((err) => {
  console.error("Seed failed:", err.message);
  process.exit(1);
});

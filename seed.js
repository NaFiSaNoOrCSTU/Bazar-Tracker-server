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

  return parsed.map((item) => ({ ...item, updatedAt: new Date() }));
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

    const ops = products.map((product) => ({
      updateOne: {
        filter: { id: product.id },
        update: { $set: product },
        upsert: true,
      },
    }));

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

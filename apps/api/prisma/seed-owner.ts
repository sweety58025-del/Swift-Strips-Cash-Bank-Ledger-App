import "dotenv/config";
import { randomUUID } from "node:crypto";
import pg from "pg";
import bcrypt from "bcryptjs";

const { Pool } = pg;

async function main() {
  const password = process.env.SEED_OWNER_PASSWORD;
  if (!password || password.length < 16) {
    throw new Error("SEED_OWNER_PASSWORD must be set to at least 16 characters.");
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be configured.");
  }

  const email = (process.env.SEED_OWNER_EMAIL ?? "owner@swiftstrips.in").trim().toLowerCase();
  const name = (process.env.SEED_OWNER_NAME ?? "Owner").trim() || "Owner";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    const existing = await pool.query(
      `SELECT "role" FROM "User" WHERE LOWER("email")=$1`,
      [email],
    );
    if (existing.rowCount) {
      if (existing.rows[0].role !== "OWNER") {
        throw new Error("The bootstrap email already belongs to a non-Owner account.");
      }
      console.log("An Owner account already exists; no account or password was changed.");
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await pool.query(
      `INSERT INTO "User" ("id","email","passwordHash","name","role","totpEnabled","active","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,'OWNER',false,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [randomUUID(), email, passwordHash, name],
    );
    console.log("Created the initial Owner account; TOTP enrollment is required at first sign-in.");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

import { sql } from "drizzle-orm";
import { createDb } from "./client.js";
import { agents, users } from "./schema.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const { db, sql: client } = createDb(databaseUrl);

const ownerEmail = "owner@example.com";

const [user] = await db
  .insert(users)
  .values({ email: ownerEmail, name: "Owner" })
  .onConflictDoUpdate({
    target: users.email,
    set: { name: sql`excluded.name` },
  })
  .returning();

if (!user) throw new Error("failed to upsert user");

const [agent] = await db
  .insert(agents)
  .values({
    userId: user.id,
    name: "Envoy",
    slug: "envoy",
    role: "Chief of Staff",
    instructions: "",
    allowedTools: [],
    isActive: true,
  })
  .onConflictDoNothing({ target: agents.slug })
  .returning();

console.log("seed complete:", {
  user: { id: user.id, email: user.email },
  agent: agent
    ? { id: agent.id, slug: agent.slug }
    : "(already existed — skipped)",
});

await client.end();

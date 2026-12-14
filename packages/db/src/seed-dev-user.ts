import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { db, sql } from './client';
import { organizations, users, memberships } from '../schema';
import { eq } from 'drizzle-orm';

/**
 * Local-dev-only fixture: a known-password admin account so `npm run dev` +
 * the web login page always has working test credentials, without touching
 * any real registered account. Idempotent — safe to re-run (resets the
 * password if the account already exists).
 *
 * HARD GUARD: refuses to run against anything but a local development
 * database. A known-password admin account existing in production would be a
 * complete authentication bypass, so this must never run there by accident.
 */
const DEV_EMAIL = 'admin@geniusdebug.test';
const DEV_PASSWORD = 'DevPass123!';
const DEV_NAME = 'Dev Test Admin';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertLocalDatabase(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('seed:dev-user is development-only — refusing to run with NODE_ENV=production');
  }
  const url = process.env.DATABASE_URL ?? '';
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    host = '';
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `seed:dev-user is development-only — DATABASE_URL points at "${host || 'an unknown host'}". ` +
        'A known-password admin account must never be created outside a local dev database.',
    );
  }
}

async function main() {
  assertLocalDatabase();
  const passwordHash = await bcrypt.hash(DEV_PASSWORD, 10);

  const existing = await db.select({ id: users.id, orgId: users.orgId }).from(users).where(eq(users.email, DEV_EMAIL)).limit(1);

  if (existing.length > 0) {
    await db.update(users).set({ passwordHash }).where(eq(users.id, existing[0].id));
    console.log(`[seed-dev-user] Reset password for existing ${DEV_EMAIL}`);
  } else {
    // Join whichever org already has data (first registered org) so the test
    // account sees the same projects/issues as the real admin, if one exists.
    const org = await db.select({ id: organizations.id }).from(organizations).limit(1);
    let orgId = org[0]?.id;
    if (!orgId) {
      const created = await db.insert(organizations).values({ name: 'Dev Org' }).returning({ id: organizations.id });
      orgId = created[0].id;
    }
    const inserted = await db
      .insert(users)
      .values({ orgId, email: DEV_EMAIL, passwordHash, name: DEV_NAME })
      .returning({ id: users.id });
    await db.insert(memberships).values({ orgId, userId: inserted[0].id, role: 'admin' });
    console.log(`[seed-dev-user] Created ${DEV_EMAIL} (admin) in org ${orgId}`);
  }

  console.log(`[seed-dev-user] Login with: ${DEV_EMAIL} / ${DEV_PASSWORD}`);
  await sql.end();
}

main().catch((e) => {
  console.error('[seed-dev-user] failed:', e);
  process.exit(1);
});

import { Injectable, ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { db } from '@geniusdebug/db';
import {
  organizations,
  users,
  memberships,
  projects,
  dsnKeys,
  environments,
  alertRules,
} from '@geniusdebug/db';
import { eq, sql as dsql } from 'drizzle-orm';
import type { RegisterInput, LoginInput, AuthUserDto } from '@geniusdebug/shared';

/** Serializes concurrent first-run registrations so exactly one admin is created. */
const FIRST_RUN_LOCK = 918273645;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

@Injectable()
export class AuthService {
  constructor(private readonly jwt: JwtService) {}

  /** True when no user exists yet — drives the "first-time login (register)" UX. */
  async isFirstRun(): Promise<boolean> {
    const rows = await db.select({ c: dsql<number>`count(*)::int` }).from(users);
    return (rows[0]?.c ?? 0) === 0;
  }

  /**
   * Bootstrap the install: the FIRST user becomes the org admin and gets a
   * default project + DSN + environments + alert rule so ingest works
   * immediately (FR-ADM-1..3, FR-SDK-2).
   *
   * This endpoint is NOT a public sign-up. Once the install has any account it
   * is closed — new team members only ever come from an admin invite
   * (POST /members, admin-only). Without that check anyone on the internet
   * could `POST /auth/register` and inject themselves into the existing org as
   * a team member (NFR-SEC-6, FR-ADM-4/6).
   */
  async register(input: RegisterInput): Promise<{ token: string; user: AuthUserDto }> {
    if (!(await this.isFirstRun())) {
      throw new ForbiddenException(
        'registration is closed — a workspace admin must invite you from Settings → Members',
      );
    }

    const created = await db.transaction(async (tx) => {
      // Re-check under an advisory lock: two simultaneous first-run requests
      // must not both create an admin (last-writer-wins on a table count is not
      // enough).
      await tx.execute(dsql`select pg_advisory_xact_lock(${FIRST_RUN_LOCK})`);
      const count = await tx.select({ c: dsql<number>`count(*)::int` }).from(users);
      if ((count[0]?.c ?? 0) > 0) {
        throw new ForbiddenException(
          'registration is closed — a workspace admin must invite you from Settings → Members',
        );
      }

      const existing = await tx.select({ id: users.id }).from(users).where(eq(users.email, input.email)).limit(1);
      if (existing.length > 0) throw new ConflictException('email already registered');

      // Single-org v1: reuse the org if one exists, else create it.
      let orgId: string;
      const orgRows = await tx.select({ id: organizations.id }).from(organizations).limit(1);
      if (orgRows.length > 0) {
        orgId = orgRows[0].id;
      } else {
        const org = await tx
          .insert(organizations)
          .values({ name: input.orgName ?? `${input.name}'s Org` })
          .returning({ id: organizations.id });
        orgId = org[0].id;
      }

      const passwordHash = await bcrypt.hash(input.password, 10);
      const user = await tx
        .insert(users)
        .values({ orgId, email: input.email, passwordHash, name: input.name })
        .returning({ id: users.id, email: users.email, name: users.name });
      // First user is always the org admin.
      await tx.insert(memberships).values({ orgId, userId: user[0].id, role: 'admin' });
      await this.provisionDefaultProject(tx, orgId, input.email);

      return { id: user[0].id, email: user[0].email, name: user[0].name, orgId };
    });

    const token = this.sign({ userId: created.id, orgId: created.orgId, role: 'admin', email: created.email });
    return {
      token,
      user: { id: created.id, email: created.email, name: created.name, orgId: created.orgId, role: 'admin' },
    };
  }

  async login(input: LoginInput): Promise<{ token: string; user: AuthUserDto }> {
    const rows = await db
      .select({ id: users.id, email: users.email, name: users.name, orgId: users.orgId, hash: users.passwordHash })
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1);
    if (rows.length === 0) throw new UnauthorizedException('invalid credentials');
    const ok = await bcrypt.compare(input.password, rows[0].hash);
    if (!ok) throw new UnauthorizedException('invalid credentials');

    const mem = await db
      .select({ role: memberships.role })
      .from(memberships)
      .where(eq(memberships.userId, rows[0].id))
      .limit(1);
    const role = (mem[0]?.role ?? 'member') as 'admin' | 'member';

    // "Remember me" → 14-day token; otherwise a short-lived 1-day session.
    const expiresIn = input.rememberMe ? '14d' : '1d';
    const token = this.sign({ userId: rows[0].id, orgId: rows[0].orgId, role, email: rows[0].email }, expiresIn);
    return { token, user: { id: rows[0].id, email: rows[0].email, name: rows[0].name, orgId: rows[0].orgId, role } };
  }

  private async provisionDefaultProject(tx: Tx, orgId: string, ownerEmail: string): Promise<void> {
    const proj = await tx
      .insert(projects)
      .values({ orgId, name: 'Taskip', slug: 'taskip', platform: 'javascript-nextjs' })
      .returning({ id: projects.id });
    const projectId = proj[0].id;

    const publicKey = randomBytes(16).toString('hex');
    await tx.insert(dsnKeys).values({ projectId, publicKey, rateLimit: 3000 });

    for (const name of ['vercel-production', 'preview', 'development']) {
      await tx.insert(environments).values({ projectId, name });
    }

    await tx.insert(alertRules).values({
      projectId,
      name: 'Default — new & regressed issues',
      conditions: { new: true, regression: true },
      recipients: [ownerEmail],
      channel: 'email',
      throttleWindow: 3600,
    });
  }

  /** Start password reset (brief §5). Returns the link in dev (SES sends it later). */
  async forgot(email: string): Promise<{ ok: true; devLink?: string }> {
    const rows = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (rows.length === 0) return { ok: true }; // don't leak which emails exist
    const token = randomBytes(24).toString('hex');
    const tokenHash = await bcrypt.hash(token, 10);
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1h
    await db.update(users).set({ resetTokenHash: tokenHash, resetExpires: expires }).where(eq(users.id, rows[0].id));
    const link = `${process.env.WEB_URL ?? 'http://localhost:5199'}/reset?token=${token}&email=${encodeURIComponent(email)}`;
    // eslint-disable-next-line no-console
    console.log(`[auth] password reset link for ${email}: ${link}`);
    return { ok: true, devLink: process.env.NODE_ENV === 'production' ? undefined : link };
  }

  async reset(email: string, token: string, newPassword: string): Promise<{ ok: true }> {
    if (newPassword.length < 8) throw new ConflictException('password too short');
    const rows = await db
      .select({ id: users.id, hash: users.resetTokenHash, expires: users.resetExpires })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    const u = rows[0];
    if (!u?.hash || !u.expires || u.expires.getTime() < Date.now()) throw new UnauthorizedException('invalid or expired token');
    if (!(await bcrypt.compare(token, u.hash))) throw new UnauthorizedException('invalid token');
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await db.update(users).set({ passwordHash, resetTokenHash: null, resetExpires: null }).where(eq(users.id, u.id));
    return { ok: true };
  }

  /** Edit profile (name / email). Re-issues a token so the JWT email claim stays current. */
  async updateProfile(userId: string, input: { name?: string; email?: string }): Promise<{ token: string; user: AuthUserDto }> {
    const rows = await db
      .select({ id: users.id, email: users.email, name: users.name, orgId: users.orgId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const u = rows[0];
    if (!u) throw new UnauthorizedException('user not found');

    const name = input.name?.trim();
    const email = input.email?.trim().toLowerCase();
    if (email && email !== u.email) {
      const clash = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (clash.length > 0) throw new ConflictException('email already in use');
    }

    const patch: { name?: string; email?: string } = {};
    if (name) patch.name = name;
    if (email) patch.email = email;
    if (Object.keys(patch).length === 0) throw new ConflictException('nothing to update');
    await db.update(users).set(patch).where(eq(users.id, userId));

    const mem = await db.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, userId)).limit(1);
    const role = (mem[0]?.role ?? 'member') as 'admin' | 'member';
    const finalEmail = patch.email ?? u.email;
    const finalName = patch.name ?? u.name;
    const token = this.sign({ userId: u.id, orgId: u.orgId, role, email: finalEmail });
    return { token, user: { id: u.id, email: finalEmail, name: finalName, orgId: u.orgId, role } };
  }

  /** Change password for a logged-in user (verifies the current password first). */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<{ ok: true }> {
    if (newPassword.length < 8) throw new ConflictException('password too short');
    const rows = await db.select({ id: users.id, hash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
    const u = rows[0];
    if (!u) throw new UnauthorizedException('user not found');
    if (!(await bcrypt.compare(currentPassword, u.hash))) throw new UnauthorizedException('current password is incorrect');
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
    return { ok: true };
  }

  private sign(p: { userId: string; orgId: string; role: 'admin' | 'member'; email: string }, expiresIn?: string): string {
    return expiresIn ? this.jwt.sign(p, { expiresIn }) : this.jwt.sign(p);
  }
}

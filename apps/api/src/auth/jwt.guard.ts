import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { db, users, memberships } from '@geniusdebug/db';
import { and, eq } from 'drizzle-orm';

export interface AuthPrincipal {
  userId: string;
  orgId: string;
  role: 'admin' | 'member';
  email: string;
}

/** Claims as signed into the token. Treated as identification ONLY, never authorization. */
interface TokenClaims {
  userId?: string;
  orgId?: string;
  role?: string;
  email?: string;
}

/**
 * Resolve a signed token into a principal using CURRENT database state.
 *
 * The signature proves *who* the caller is; it must not be trusted for *what
 * they may do*. The role/org/email are re-read from `users` + `memberships` on
 * every request, so a removed member, a demoted admin, or a deleted account
 * loses access immediately instead of keeping it until the JWT expires (up to
 * 14 days with "remember me"). NFR-SEC-6.
 */
export async function resolvePrincipal(jwt: JwtService, token: string): Promise<AuthPrincipal> {
  let claims: TokenClaims;
  try {
    claims = jwt.verify<TokenClaims>(token);
  } catch {
    throw new UnauthorizedException('invalid token');
  }
  if (!claims?.userId) throw new UnauthorizedException('invalid token');

  const rows = await db
    .select({ userId: users.id, orgId: users.orgId, email: users.email, role: memberships.role })
    .from(users)
    .innerJoin(memberships, and(eq(memberships.userId, users.id), eq(memberships.orgId, users.orgId)))
    .where(eq(users.id, claims.userId))
    .limit(1);
  const row = rows[0];
  // No user row (deleted / removed from the org) → the token is stale.
  if (!row) throw new UnauthorizedException('account is no longer active');
  // Org must still match the token (single-org v1); a mismatch means the token
  // predates a data change and the caller must sign in again.
  if (claims.orgId && claims.orgId !== row.orgId) throw new UnauthorizedException('invalid token');

  return {
    userId: row.userId,
    orgId: row.orgId,
    email: row.email,
    role: row.role === 'admin' ? 'admin' : 'member',
  };
}

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthPrincipal }>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('missing token');
    req.user = await resolvePrincipal(this.jwt, header.slice(7));
    return true;
  }
}

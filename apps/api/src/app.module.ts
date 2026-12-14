import { Module, Controller, Get } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { JwtGuard } from './auth/jwt.guard';
import { IssuesController, PublicIssueController } from './issues/issues.controller';
import { IssuesService } from './issues/issues.service';
import { ProjectsController } from './projects/projects.controller';
import { MiscController } from './misc/misc.controller';
import { AdminController } from './admin/admin.controller';
import { GithubController } from './github/github.controller';
import { GithubService } from './github/github.service';
import { AlertsController } from './alerts/alerts.controller';
import { MetricsController } from './metrics/metrics.controller';
import { IntegrationsController } from './integrations/integrations.controller';
import { DashboardController } from './dashboard/dashboard.controller';
import { SuggestController } from './suggest/suggest.controller';
import { RealtimeController } from './realtime/realtime.controller';
import { SuggestService } from './suggest/suggest.service';
import { RootController } from './http-pages';

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok', service: 'api' };
  }
}

const DEV_JWT_SECRET = 'dev-only-change-me-in-prod';

/**
 * Signing key resolution (NFR-SEC-2). A JWT is the only thing standing between
 * the internet and the admin API, so the key must never fall back to a value
 * that is published in this repo. In production we refuse to boot without a
 * real secret rather than silently accepting forgeable tokens.
 */
function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  const isProd = process.env.NODE_ENV === 'production';
  if (!secret || secret === DEV_JWT_SECRET) {
    if (isProd) {
      throw new Error(
        '[api] refusing to start: JWT_SECRET is not set. Set a unique random secret ' +
          '(e.g. `openssl rand -hex 32`) — with the built-in development fallback anyone ' +
          'can forge an admin token and add themselves to any project.',
      );
    }
    return DEV_JWT_SECRET;
  }
  if (isProd && secret.length < 32) {
    // eslint-disable-next-line no-console
    console.warn('[api] JWT_SECRET is shorter than 32 characters — use `openssl rand -hex 32`.');
  }
  return secret;
}

@Module({
  imports: [
    JwtModule.register({
      secret: resolveJwtSecret(),
      signOptions: { expiresIn: process.env.JWT_EXPIRES_IN ?? '7d' },
    }),
  ],
  controllers: [
    HealthController,
    RootController,
    AuthController,
    IssuesController,
    PublicIssueController,
    ProjectsController,
    MiscController,
    AdminController,
    GithubController,
    AlertsController,
    MetricsController,
    IntegrationsController,
    DashboardController,
    SuggestController,
    RealtimeController,
  ],
  providers: [AuthService, IssuesService, JwtGuard, GithubService, SuggestService],
})
export class AppModule {}

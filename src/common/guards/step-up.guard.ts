import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import type { AppEnv } from '../../config/env.validation';
import type { AuthenticatedPrincipal } from './jwt-auth.guard';

const STEP_UP_JTI_TTL_MS = 10 * 60_000;

/**
 * Sensitive admin actions (live payouts, adjustments, policy publish, company suspend/delete, admin invites).
 * Client must send a fresh, single-use, session-bound `X-Step-Up-Token` from POST /v1/auth/otp/step-up/verify (QA-SEC-05).
 */
@Injectable()
export class StepUpGuard implements CanActivate {
  private readonly consumedJtis = new Map<string, number>();

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<AppEnv, true>,
  ) {}

  private pruneExpiredJtis(nowMs: number) {
    for (const [jti, expMs] of this.consumedJtis.entries()) {
      if (expMs <= nowMs) {
        this.consumedJtis.delete(jti);
      }
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedPrincipal; body?: Record<string, unknown> }>();
    const principal = request.user;
    if (!principal) {
      throw new UnauthorizedException('Missing authenticated principal');
    }

    const nodeEnv = this.config.get('NODE_ENV', { infer: true });
    const enforced = this.config.get('STEP_UP_ENFORCED', { infer: true });
    if (nodeEnv !== 'production' && enforced === false) {
      return true;
    }

    // Dry-run settlement preview is read-only — keep previews frictionless while live disbursement requires step-up.
    if (
      request.body &&
      request.body.dryRun === true &&
      /\/settlements\/cycles\/run/i.test(request.originalUrl || request.path || '')
    ) {
      return true;
    }

    const header = request.headers['x-step-up-token'];
    const token = Array.isArray(header) ? header[0] : header;
    if (!token) {
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Step-up OTP verification required for this action',
      });
    }

    let payload: {
      sub: string;
      typ: string;
      kind: string;
      sid?: string;
      jti?: string;
      exp?: number;
    };
    try {
      payload = await this.jwt.verifyAsync(token, {
        secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      });
    } catch {
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Invalid or expired step-up token',
      });
    }

    if (
      payload.typ !== 'stepup' ||
      payload.kind !== 'admin' ||
      payload.sub !== principal.id
    ) {
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Invalid step-up token',
      });
    }

    if (payload.sid && principal.sessionId && payload.sid !== principal.sessionId) {
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Step-up token does not match current session',
      });
    }

    // Enforce single-use replay protection on jti
    const nowMs = Date.now();
    this.pruneExpiredJtis(nowMs);
    if (payload.jti) {
      if (this.consumedJtis.has(payload.jti)) {
        throw new ForbiddenException({
          code: 'STEP_UP_REQUIRED',
          message: 'Step-up token has already been used — request a new OTP',
        });
      }
      const expMs = payload.exp ? payload.exp * 1000 : nowMs + STEP_UP_JTI_TTL_MS;
      this.consumedJtis.set(payload.jti, Math.max(expMs, nowMs + 60_000));
    }

    return true;
  }
}

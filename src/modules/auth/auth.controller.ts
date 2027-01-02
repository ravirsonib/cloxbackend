import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { AppEnv } from '../../config/env.validation';
import {
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  parseCookieHeader,
  parseTtlToSeconds,
  REFRESH_COOKIE_NAME,
} from '../../common/utils/cookies';
import {
  logoutSchema,
  otpRequestSchema,
  otpVerifySchema,
  refreshTokenSchema,
  stepUpVerifySchema,
  type LogoutInput,
  type OtpRequestInput,
  type OtpVerifyInput,
  type RefreshTokenInput,
  type StepUpVerifyInput,
} from '../../shared/types';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { JwtAuthGuard, type AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { hashValue } from '../../common/utils/crypto';
import { AuthService } from './auth.service';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    @Optional() private readonly config?: ConfigService<AppEnv, true>,
  ) {}

  private cookieBaseOptions() {
    const nodeEnv = this.config?.get('NODE_ENV', { infer: true }) ?? process.env.NODE_ENV;
    const apiPrefix = this.config?.get('API_PREFIX', { infer: true }) ?? 'v1';
    const domain = this.config?.get('COOKIE_DOMAIN', { infer: true }) || undefined;
    return {
      secure: nodeEnv === 'production',
      path: `/${apiPrefix.replace(/^\/+|\/+$/g, '')}/auth`,
      domain,
    };
  }

  private attachRefreshCookie(res: Response | undefined, refreshToken: string | undefined) {
    if (!res || !refreshToken) return;
    const ttl = this.config?.get('JWT_REFRESH_TTL', { infer: true }) ?? '7d';
    const cookie = buildRefreshCookieHeader(refreshToken, {
      ...this.cookieBaseOptions(),
      maxAgeSec: parseTtlToSeconds(ttl),
    });
    res.setHeader('Set-Cookie', cookie);
  }

  private clearRefreshCookie(res: Response | undefined) {
    if (!res) return;
    res.setHeader('Set-Cookie', buildClearRefreshCookieHeader(this.cookieBaseOptions()));
  }

  @Post('otp/request')
  @UseGuards(ThrottlerGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'Request OTP (any of 6 roles — email or phone)' })
  @ApiBody({
    description: 'Provide email and/or phone (at least one required).',
    schema: {
      type: 'object',
      properties: {
        email: {
          type: 'string',
          format: 'email',
          example: 'sender@example.com',
        },
        phone: {
          type: 'string',
          example: '+61412345678',
          description: 'Optional; email or phone required',
        },
        deviceLabel: {
          type: 'string',
          example: 'Swagger',
          maxLength: 120,
        },
      },
    },
    examples: {
      email: {
        summary: 'Email login',
        value: { email: 'sender@example.com', deviceLabel: 'Swagger' },
      },
    },
  })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  requestOtp(@Body(new ZodValidationPipe(otpRequestSchema)) body: OtpRequestInput) {
    return this.authService.requestOtp(body);
  }

  @Post('otp/verify')
  @UseGuards(ThrottlerGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'Verify OTP and receive JWT + session' })
  @ApiBody({
    description: 'Same email/phone used for request, plus the OTP code.',
    schema: {
      type: 'object',
      required: ['code'],
      properties: {
        email: { type: 'string', format: 'email', example: 'sender@example.com' },
        phone: { type: 'string', example: '+61412345678' },
        code: { type: 'string', example: '123456', pattern: '^\\d{4,8}$' },
        deviceLabel: { type: 'string', example: 'Swagger', maxLength: 120 },
      },
    },
    examples: {
      email: {
        summary: 'Verify with email',
        value: { email: 'sender@example.com', code: '123456' },
      },
    },
  })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async verifyOtp(
    @Body(new ZodValidationPipe(otpVerifySchema)) body: OtpVerifyInput,
    @Headers('user-agent') userAgent?: string,
    @Headers('x-forwarded-for') forwardedFor?: string,
    @Res({ passthrough: true }) res?: Response,
    @Headers('x-client-app') clientApp?: string,
  ) {
    const ip = forwardedFor?.split(',')[0]?.trim();
    const tokens = await this.authService.verifyOtp(body, {
      userAgent,
      ipHash: ip ? hashValue(ip) : undefined,
    });
    this.attachRefreshCookie(res, tokens?.refreshToken);
    if (clientApp === 'clox-admin' && tokens && 'refreshToken' in tokens) {
      return { ...tokens, refreshToken: '' };
    }
    return tokens;
  }

  @Post('refresh')
  @UseGuards(ThrottlerGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'Rotate refresh token (HttpOnly cookie or JSON body)' })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        refreshToken: { type: 'string', example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...' },
      },
    },
  })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async refresh(
    @Body(new ZodValidationPipe(refreshTokenSchema)) body: RefreshTokenInput,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
    @Headers('x-client-app') clientApp?: string,
  ) {
    const cookieToken = parseCookieHeader(req?.headers?.cookie)[REFRESH_COOKIE_NAME];
    const effectiveToken = cookieToken || body?.refreshToken;
    if (req && !effectiveToken) {
      throw new UnauthorizedException('Missing refresh token');
    }
    const tokens = await this.authService.refresh(
      effectiveToken ? { refreshToken: effectiveToken } : body,
    );
    this.attachRefreshCookie(res, tokens?.refreshToken);
    if (clientApp === 'clox-admin' && tokens && 'refreshToken' in tokens) {
      return { ...tokens, refreshToken: '' };
    }
    return tokens;
  }

  @Post('logout')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'Revoke current (or all) sessions' })
  async logout(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(logoutSchema)) body: LogoutInput,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const result = await this.authService.logout(principal, body);
    this.clearRefreshCookie(res);
    return result;
  }

  @Get('sessions')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'List active sessions (SHR-PROF-01)' })
  listSessions(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.authService.listSessions(principal);
  }

  @Delete('sessions/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiTags('auth', 'driver-app')
  @ApiOperation({ summary: 'Revoke a session by id' })
  revokeSession(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.authService.revokeSession(principal, id);
  }

  @Post('otp/step-up/request')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Request step-up OTP for sensitive admin actions' })
  requestStepUp(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.authService.requestStepUp(principal);
  }

  @Post('otp/step-up/verify')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Verify step-up OTP → short-lived X-Step-Up-Token' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['code'],
      properties: {
        code: { type: 'string', example: '123456', pattern: '^\\d{4,8}$' },
      },
    },
  })
  verifyStepUp(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(stepUpVerifySchema)) body: StepUpVerifyInput,
  ) {
    return this.authService.verifyStepUp(principal, body);
  }
}

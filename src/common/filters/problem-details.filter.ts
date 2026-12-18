import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<{ url?: string }>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse =
      exception instanceof HttpException ? exception.getResponse() : null;

    const title =
      typeof exceptionResponse === 'object' &&
      exceptionResponse !== null &&
      'error' in exceptionResponse
        ? String((exceptionResponse as { error: unknown }).error)
        : HttpStatus[status] ?? 'Error';

    const detail =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : typeof exceptionResponse === 'object' &&
            exceptionResponse !== null &&
            'message' in exceptionResponse
          ? Array.isArray((exceptionResponse as { message: unknown }).message)
            ? ((exceptionResponse as { message: string[] }).message).join('; ')
            : String((exceptionResponse as { message: unknown }).message)
          : exception instanceof Error
            ? process.env.NODE_ENV === 'production' && status >= 500
              ? 'Internal server error'
              : exception.message
            : 'Unexpected error';

    const body: Record<string, unknown> = {
      type: 'about:blank',
      title,
      status,
      detail,
      instance: request.url,
      timestamp: new Date().toISOString(),
    };

    if (
      typeof exceptionResponse === 'object' &&
      exceptionResponse !== null &&
      !Array.isArray(exceptionResponse)
    ) {
      const extra = exceptionResponse as Record<string, unknown>;
      for (const key of [
        'code',
        'reason',
        'jobId',
        'proposalId',
        'amountIncGstCents',
        'nextMilestone',
        'goNoGo',
        'minBaseCents',
        'recommended',
        'existingVehicleId',
      ]) {
        if (key in extra && extra[key] !== undefined) {
          body[key] = extra[key];
        }
      }
    }

    response.status(status).type('application/problem+json').json(body);
  }
}

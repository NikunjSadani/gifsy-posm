import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';

/**
 * Formats every thrown exception as the platform's standard error envelope:
 * `{ success: false, error }` with the correct HTTP status.
 *
 * Controllers/services just `throw new BadRequestException('...')` (etc.) and the
 * shape the frontend's api-client expects is produced here, globally.
 *
 * - `HttpException` → its status + message (class-validator arrays are joined).
 * - Anything else  → 500 + a generic message (real error logged, not leaked).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let error = 'Internal server error';
    // Optional machine-readable detail an exception may carry, e.g. the 409 "upload already in
    // progress" → `data: { jobId }` of the running job. Only emitted when the thrown body sets it,
    // so every other error keeps the exact `{ success:false, error }` shape.
    let data: unknown = undefined;
    // Optional machine-readable error code (e.g. 403 `PASSWORD_CHANGE_REQUIRED`, which the frontend keys
    // on to open the forced change-password screen). Only emitted when the thrown body sets a string
    // `code`, so every other error keeps its exact shape.
    let code: string | undefined = undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        error = body;
      } else {
        // Nest/class-validator shape: { statusCode, message, error }
        const msg = (body as { message?: string | string[]; error?: string }).message;
        error = Array.isArray(msg) ? msg.join(', ') : (msg ?? (body as { error?: string }).error ?? 'Error');
        if (body && typeof body === 'object' && 'data' in body) data = (body as { data?: unknown }).data;
        const c = body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
        if (typeof c === 'string' && c) code = c;
      }
    } else {
      // Unexpected error — log the real thing, return a safe generic message.
      this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    }

    res.status(status).json({
      success: false,
      error,
      ...(code !== undefined ? { code } : {}),
      ...(data !== undefined ? { data } : {}),
    });
  }
}

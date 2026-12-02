import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { throwError, Observable } from 'rxjs';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  private sanitizeHttpError(status: number, rawMessage: unknown): { status: number; message: string } {
    const joined = Array.isArray(rawMessage)
      ? rawMessage.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).join(', ')
      : typeof rawMessage === 'string'
        ? rawMessage.trim()
        : '';

    const lower = joined.toLowerCase();

    if (
      lower.includes('unable to fit integer') ||
      lower.includes('32-bit signed integer') ||
      lower.includes('numeric field overflow') ||
      lower.includes('numeric value out of range') ||
      lower.includes('value is out of range') ||
      lower.includes('out of range for type') ||
      lower.includes('p2020') ||
      lower.includes('22003')
    ) {
      return {
        status: HttpStatus.BAD_REQUEST,
        message: 'Giá trị số nhập vào vượt quá giới hạn cho phép của hệ thống. Vui lòng nhập số nhỏ hơn.',
      };
    }

    if (
      lower.includes('value too long') ||
      lower.includes('character varying') ||
      lower.includes('p2000') ||
      lower.includes('22001')
    ) {
      return {
        status: HttpStatus.BAD_REQUEST,
        message: 'Nội dung nhập vào vượt quá độ dài tối đa cho phép. Vui lòng rút gọn lại.',
      };
    }

    if (lower.includes('foreign key constraint') || lower.includes('p2003') || lower.includes('23503')) {
      return {
        status: HttpStatus.BAD_REQUEST,
        message: 'Dữ liệu đang được liên kết hoặc sử dụng ở mục khác, không thể thực hiện thao tác.',
      };
    }

    if (lower.includes('unique constraint') || lower.includes('p2002') || lower.includes('23505')) {
      return {
        status: HttpStatus.CONFLICT,
        message: 'Dữ liệu này đã tồn tại trong hệ thống. Vui lòng kiểm tra lại.',
      };
    }

    if (lower.includes('record to update not found') || lower.includes('p2025')) {
      return {
        status: HttpStatus.NOT_FOUND,
        message: 'Không tìm thấy dữ liệu cần thao tác hoặc dữ liệu đã bị xóa.',
      };
    }

    const looksTechnical =
      lower.includes('prismaclient') ||
      lower.includes('invalid `prisma') ||
      lower.includes('microservice rpc error') ||
      lower.includes('internal server error') ||
      lower.includes('econnrefused') ||
      lower.includes('etimedout') ||
      lower.includes('enotfound') ||
      lower.includes('sqlstate') ||
      lower.includes('postgres') ||
      lower.includes('syntaxerror') ||
      lower.includes('typeerror') ||
      lower.includes('referenceerror');

    if (looksTechnical || status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      return {
        status,
        message: 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.',
      };
    }

    return {
      status,
      message: joined || 'Đã xảy ra lỗi khi xử lý yêu cầu.',
    };
  }

  catch(exception: any, host: ArgumentsHost): Observable<any> | void {
    // Log mọi lỗi ra console để Dev dễ debug
    if (exception instanceof HttpException) {
      this.logger.error(`HTTP Status ${exception.getStatus()}: ${JSON.stringify(exception.getResponse())}`);
    } else {
      this.logger.error('Exception caught globally:', exception);
    }

    if (exception instanceof Error && !(exception instanceof HttpException)) {
      this.logger.error(exception.stack);
    }

    const ctxType = host.getType();

    if (ctxType === 'http') {
      const ctx = host.switchToHttp();
      const response = ctx.getResponse();

      let rawStatus: any = exception instanceof HttpException
        ? exception.getStatus()
        : (exception?.statusCode || exception?.status || HttpStatus.INTERNAL_SERVER_ERROR);

      const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
        ? rawStatus
        : HttpStatus.INTERNAL_SERVER_ERROR;

      let message: any = 'Internal server error';
      if (exception instanceof HttpException) {
        const resp = exception.getResponse();
        if (typeof resp === 'string') {
          message = resp;
        } else if (Array.isArray(resp)) {
          message = resp;
        } else {
          message = (resp as any)?.message || exception.message;
        }
      } else if (exception instanceof Error) {
        message = exception.message;
      } else if (typeof exception === 'object' && exception !== null) {
        message = (exception as any)?.message || (exception as any)?.error || JSON.stringify(exception);
      }

      const sanitized = this.sanitizeHttpError(status, message);

      response.status(sanitized.status).json({
        success: false,
        status: sanitized.status,
        data: null,
        message: sanitized.message,
      });
      return;
    }

    if (ctxType === 'rpc') {
      let rpcError: any;

      if (exception instanceof RpcException) {
        rpcError = exception.getError();
      } else if (exception instanceof HttpException) {
        const resp = exception.getResponse();
        rpcError = typeof resp === 'object' && resp !== null
          ? { statusCode: exception.getStatus(), ...(resp as object) }
          : { statusCode: exception.getStatus(), message: resp };
      } else if (exception instanceof Error) {
        rpcError = { statusCode: 500, message: exception.message };
      } else {
        rpcError = exception;
      }

      return throwError(() => rpcError);
    }
  }
}

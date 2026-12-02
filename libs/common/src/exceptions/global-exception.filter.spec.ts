import { HttpException, HttpStatus } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import { GlobalExceptionFilter } from './global-exception.filter';

describe('GlobalExceptionFilter', () => {
  it('preserves RPC status metadata for the gateway', async () => {
    const filter = new GlobalExceptionFilter();
    const result = filter.catch(
      new RpcException({ statusCode: 422, message: 'Không thể xác định tọa độ từ địa chỉ bất động sản.' }),
      { getType: () => 'rpc' } as any,
    );

    await expect(lastValueFrom(result as any)).rejects.toEqual({
      statusCode: 422,
      message: 'Không thể xác định tọa độ từ địa chỉ bất động sản.',
    });
  });

  it('sanitizes integer/numeric overflow errors into friendly 400 HTTP response', () => {
    const filter = new GlobalExceptionFilter();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => ({ status }) }),
    } as any;

    filter.catch(
      new Error("Invalid `prisma.serviceBillingRule.create()` invocation: Unable to fit integer value '99999999999' into a 32-bit signed integer"),
      host,
    );

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith({
      success: false,
      status: HttpStatus.BAD_REQUEST,
      data: null,
      message: 'Giá trị số nhập vào vượt quá giới hạn cho phép của hệ thống. Vui lòng nhập số nhỏ hơn.',
    });
  });

  it('sanitizes unexpected 500 technical errors without leaking internals', () => {
    const filter = new GlobalExceptionFilter();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => ({ status }) }),
    } as any;

    filter.catch(
      new HttpException('connect ECONNREFUSED 127.0.0.1:5432', HttpStatus.INTERNAL_SERVER_ERROR),
      host,
    );

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith({
      success: false,
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      data: null,
      message: 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.',
    });
  });
});

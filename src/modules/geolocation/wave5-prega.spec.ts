import { ForbiddenException } from '@nestjs/common';
import { FinancialDocumentsService } from '../settlements/financial-documents.service';
import { ProblemDetailsFilter } from '../../common/filters/problem-details.filter';
import { RealtimeGateway } from './realtime.gateway';

describe('Wave 5 Pre-GA Security, WS & ATO Hardening Suite', () => {
  describe('QA-SEC-09: ProblemDetailsFilter masks internal 500 errors in production', () => {
    const origEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = origEnv;
    });

    it('returns generic Internal server error in production for unhandled Error', () => {
      process.env.NODE_ENV = 'production';
      const filter = new ProblemDetailsFilter();
      const json = jest.fn();
      const type = jest.fn().mockReturnValue({ json });
      const status = jest.fn().mockReturnValue({ type, json });
      const host = {
        switchToHttp: () => ({
          getResponse: () => ({ status, setHeader: jest.fn() }),
          getRequest: () => ({ url: '/v1/test', headers: {} }),
        }),
      };

      filter.catch(new Error('PrismaClientKnownRequestError: table users leaked'), host as never);
      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ detail: 'Internal server error' }),
      );
    });
  });

  describe('QA-SEC-06 & QA-SEC-07: RealtimeGateway WS hardening', () => {
    it('rejects query-string ?token= JWTs and revoked sessions', async () => {
      const gw = new RealtimeGateway(
        {
          verifyAsync: jest.fn().mockResolvedValue({
            sub: 'u1',
            role: 'DRIVER',
            typ: 'access',
            kind: 'user',
            sid: 'sess-revoked',
          }),
        } as never,
        { get: () => 'secret' } as never,
        {
          isConnected: () => true,
          authSession: {
            findUnique: jest.fn().mockResolvedValue({ revokedAt: new Date() }),
          },
        } as never,
      );

      // Query-string token must be rejected
      const qClient: any = {
        id: 'sock-1',
        handshake: { auth: {}, query: { token: 'leaked-jwt' }, headers: {} },
        emit: jest.fn(),
        disconnect: jest.fn(),
        join: jest.fn(),
      };
      await gw.handleConnection(qClient);
      expect(qClient.disconnect).toHaveBeenCalledWith(true);

      // Revoked session must be disconnected
      const rClient: any = {
        id: 'sock-2',
        handshake: { auth: { token: 'valid-jwt' }, query: {}, headers: {} },
        emit: jest.fn(),
        disconnect: jest.fn(),
        join: jest.fn(),
      };
      await gw.handleConnection(rClient);
      expect(rClient.disconnect).toHaveBeenCalledWith(true);
    });

    it('does NOT join LOCAL_BDE into nationwide admin:all room', async () => {
      const gw = new RealtimeGateway(
        {
          verifyAsync: jest.fn().mockResolvedValue({
            sub: 'bde-1',
            role: 'LOCAL_BDE',
            typ: 'access',
            kind: 'admin',
            sid: 's1',
          }),
        } as never,
        { get: () => 'secret' } as never,
        {
          isConnected: () => true,
          authSession: { findUnique: jest.fn().mockResolvedValue({ revokedAt: null }) },
          adminUser: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE', active: true }) },
        } as never,
      );

      const client: any = {
        id: 'sock-bde',
        handshake: { auth: { token: 'bde-jwt' }, query: {}, headers: {} },
        emit: jest.fn(),
        disconnect: jest.fn(),
        join: jest.fn(),
      };
      await gw.handleConnection(client);
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();
    });
  });

  describe('QA-SEC-06: FinancialDocumentsService blocks unscoped LOCAL_BDE / STATE_MASTER', () => {
    it('throws ForbiddenException for LOCAL_BDE listing national financial documents', async () => {
      const svc = new FinancialDocumentsService(
        { isConnected: () => true } as never,
        { recordPlatform: jest.fn() } as never,
      );
      await expect(
        svc.listDocumentsForRole({ role: 'LOCAL_BDE' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});

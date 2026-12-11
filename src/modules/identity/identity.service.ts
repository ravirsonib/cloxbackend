import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import {
  normalizeAppLocale,
  type UpdateLocaleInput,
} from '../../shared/types';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class IdentityService {
  constructor(private readonly prisma: PrismaService) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  async getMe(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();

    if (principal.kind === 'admin') {
      const admin = await this.prisma.adminUser.findUniqueOrThrow({
        where: { id: principal.id },
        include: {
          scopes: {
            include: { region: true, localTerritory: true },
          },
        },
      });
      return {
        kind: 'admin' as const,
        id: admin.id,
        refCode: (admin as { refCode?: string | null }).refCode ?? null,
        email: admin.email,
        name: admin.name,
        locale: normalizeAppLocale(admin.locale),
        role: admin.role,
        active: admin.active,
        status: admin.status,
        companyId: admin.companyId,
        opsEligible: admin.status === 'ACTIVE' && admin.active,
        scopes: admin.scopes.map((s) => ({
          scopeType: s.scopeType,
          regionCode: s.region?.code ?? null,
          territoryCode: s.localTerritory?.code ?? null,
        })),
      };
    }

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: principal.id },
      include: {
        company: true,
        driver: true,
      },
    });

    const companyRefCode = (user.company as { refCode?: string | null } | null)?.refCode ?? null;
    const driverRefCode = (user.driver as { refCode?: string | null } | null)?.refCode ?? null;

    return {
      kind: 'user' as const,
      id: user.id,
      refCode: driverRefCode ?? companyRefCode ?? null,
      email: user.email,
      phone: user.phone,
      name: user.name,
      locale: normalizeAppLocale(user.locale),
      role: user.role,
      status: user.status,
      company: user.company
        ? {
            id: user.company.id,
            refCode: companyRefCode,
            type: user.company.type,
            legalName: user.company.legalName,
            status: user.company.status,
            reliabilityScore: user.company.reliabilityScore,
          }
        : null,
      driver: user.driver
        ? {
            id: user.driver.id,
            refCode: driverRefCode,
            status: user.driver.status,
            reliabilityScore: user.driver.reliabilityScore,
          }
        : null,
    };
  }

  async updateLocale(principal: AuthenticatedPrincipal, input: UpdateLocaleInput) {
    this.ensureDatabase();
    const locale = input.locale;

    if (principal.kind === 'admin') {
      const admin = await this.prisma.adminUser.update({
        where: { id: principal.id },
        data: { locale },
        select: { id: true, locale: true },
      });
      return { locale: normalizeAppLocale(admin.locale) };
    }

    const user = await this.prisma.user.update({
      where: { id: principal.id },
      data: { locale },
      select: { id: true, locale: true },
    });
    return { locale: normalizeAppLocale(user.locale) };
  }
}

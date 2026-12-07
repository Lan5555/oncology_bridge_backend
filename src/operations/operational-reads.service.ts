import {
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { FacilityStatus } from '../hospital/entities/hospital.entity';
import { RolePermission } from '../role/entities/role-permission.entity';
import { VerificationApplication } from '../verification_applications/entities/verification-application.entity';
import { ResponseHelper } from '../helpers/response-helper';
import { PRESCRIPTION_UNITS_USED } from '../prescriptions/prescription-balance';
import { OperationalQueryDto } from './operational-query.dto';
import {
  OperationalResource,
  READ_DEFINITIONS,
  READ_PERMISSIONS,
} from './operational-resources';

@Injectable()
export class OperationalReadsService {
  constructor(private readonly db: DataSource) {}
  async list(
    resource: OperationalResource,
    actorId: string | number | undefined,
    query: OperationalQueryDto,
  ) {
    try {
      const actor =
        actorId === undefined
          ? null
          : await this.db.getRepository(User).findOne({
              where: { id: String(actorId) },
              relations: { role: true, hospital: true },
            });
      if (!actor?.active)
        throw new ForbiddenException(
          'An active authenticated account is required.',
        );
      const network = ['ADMIN', 'SUPERADMIN'].includes(
        actor.role?.name.trim().toUpperCase() ?? '',
      );
      const definition = READ_DEFINITIONS[resource];
      if (network) {
        const grants = await this.db
          .getRepository(RolePermission)
          .findBy({ role_id: actor.role.id });
        const permissions = new Set(grants.map((g) => g.permission));
        if (
          !permissions.has('admin.access') ||
          !permissions.has(READ_PERMISSIONS[resource])
        )
          throw new ForbiddenException(
            `Missing permission: ${!permissions.has('admin.access') ? 'admin.access' : READ_PERMISSIONS[resource]}`,
          );
      } else {
        if (definition.networkOnly)
          throw new ForbiddenException(
            'This operational list requires network administration.',
          );
        if (
          !actor.hospital ||
          actor.hospital.status !== FacilityStatus.ACTIVE ||
          actor.hospital.deleted_at ||
          actor.verification_status !== 'VERIFIED'
        )
          throw new ForbiddenException(
            'Active, verified facility membership is required.',
          );
        const application = await this.db
          .getRepository(VerificationApplication)
          .findOne({
            where: { user_id: actor.id },
            order: { submitted_at: 'DESC', id: 'DESC' },
          });
        if (application && application.status !== 'VERIFIED')
          throw new ForbiddenException('Licence verification is required.');
        if (query.facilityId && query.facilityId !== actor.hospital.id)
          throw new ForbiddenException(
            'You cannot read another facility operational records.',
          );
      }
      const values: unknown[] = [];
      const add = (value: unknown) => {
        values.push(value);
        return `$${values.length}`;
      };
      const where = [definition.where ?? 'true'];
      if (
        (resource === 'inventory' || resource === 'expiry') &&
        !query.includeDeletedMedicines
      )
        where.push('m.deleted_at IS NULL');
      if (!network) {
        const facilityScope = definition.scope(add(actor.hospital.id));
        where.push(
          resource === 'prescriptions'
            ? `(${facilityScope} OR p.prescriber_id=${add(actor.id)})`
            : facilityScope,
        );
      } else if (query.facilityId)
        where.push(definition.scope(add(query.facilityId)));
      if (query.q?.trim())
        where.push(
          `${definition.search} ILIKE ${add(`%${query.q.trim().replace(/[\\%_]/g, '\\$&')}%`)}`,
        );
      if (resource === 'expiry')
        where.push(
          `i.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE+${add(query.withinDays ?? 60)}::int AND i.status NOT IN ('QUARANTINED','DISPOSED','RECALLED')`,
        );
      if (resource === 'inventory') {
        if (query.category === 'expiry')
          where.push('i.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE+60');
        if (query.category === 'quarantine')
          where.push("i.status='QUARANTINED'");
        if (query.category === 'redistributed')
          where.push("i.status='REDISTRIBUTED'");
      }
      const statusColumn = {
        marketplace: 'l.status',
        inventory: 'i.status',
        transfers: 't.status',
        events: 'e.state',
        network: 'h.status',
        invoices: 'x.status',
      };
      if (query.status && resource in statusColumn)
        where.push(
          `${statusColumn[resource as keyof typeof statusColumn]}=${add(query.status.toUpperCase())}`,
        );
      if (resource === 'prescriptions') {
        if (query.medicineId)
          where.push(
            `p.drug_id=${add(query.medicineId)} AND upper(p.auth_status) IN ('APPROVED','CLEARED')`,
          );
        if (query.tab === 'awaiting') where.push("p.auth_status='Pending'");
        if (query.tab === 'completed')
          where.push("p.order_stage IN ('Delivered','Dispensed')");
        if (query.tab === 'active')
          where.push("p.order_stage NOT IN ('Delivered','Dispensed')");
      }
      if (resource === 'events') {
        if (query.unitId) where.push(`e.unit_id=${add(query.unitId)}`);
        if (query.from) where.push(`e.at>=${add(query.from)}::timestamptz`);
        if (query.to) where.push(`e.at<=${add(query.to)}::timestamptz`);
      }
      const base = `FROM ${definition.from} WHERE ${where.join(' AND ')}`;
      const page = query.page ?? 1,
        limit = Math.min(100, query.limit ?? 25);
      return await this.db.transaction('REPEATABLE READ', async (manager) => {
        const [count] = await manager.query<{ total: number }[]>(
          `SELECT count(*)::int total ${base}`,
          values,
        );
        const items = await manager.query<Record<string, unknown>[]>(
          `SELECT ${definition.select} ${base}
          ORDER BY ${definition.order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
          [...values, limit, (page - 1) * limit],
        );
        if (resource === 'prescriptions' && query.medicineId && items.length) {
          const totals = await manager.query<
            {
              prescription_id: string;
              units: string;
              in_review: string | null;
              other_account_units: string | null;
              buyer_invoice_reference: string | null;
            }[]
          >(
            `SELECT o.prescription_id, SUM(o.quantity) AS units,
                SUM(o.quantity) FILTER (WHERE o.payment_status='PAID_REVIEW') AS in_review,
                SUM(o.quantity) FILTER (WHERE o.buyer_id IS DISTINCT FROM $2::uuid) AS other_account_units,
                (ARRAY_AGG(o.invoice_reference ORDER BY o.created_at DESC, o.id)
                  FILTER (WHERE o.buyer_id=$2::uuid AND o.invoice_reference IS NOT NULL))[1] AS buyer_invoice_reference
              FROM marketplace_orders o
              WHERE o.prescription_id=ANY($1::uuid[]) AND ${PRESCRIPTION_UNITS_USED}
              GROUP BY o.prescription_id`,
            [items.map((item) => item.id), actor.id],
          );
          const usage = new Map(
            totals.map((row) => [row.prescription_id, row]),
          );
          for (const item of items) {
            const balance = usage.get(String(item.id));
            const units = Number(balance?.units ?? 0);
            item.remaining_quantity = Math.max(0, Number(item.qty) - units);
            item.prescription_usage = {
              used_quantity: units,
              payment_review_quantity: Number(balance?.in_review ?? 0),
              other_account_quantity: Number(balance?.other_account_units ?? 0),
              buyer_invoice_reference: balance?.buyer_invoice_reference ?? null,
            };
          }
        }
        return ResponseHelper.Success('', {
          items,
          total: count.total,
          page,
          limit,
        });
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        `The ${resource} list is currently unavailable. Check database migrations and connectivity.`,
      );
    }
  }
}

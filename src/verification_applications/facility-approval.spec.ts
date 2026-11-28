import { DataSource, IsNull, Repository } from 'typeorm';
import { AuditLog } from '../audit_log/entities/audit_log.entity';
import { EncryptionService } from '../encryption/encryption.service';
import { FacilityMembershipRequest } from '../hospital/entities/facility-membership-request.entity';
import { FacilityStatus, Hospital } from '../hospital/entities/hospital.entity';
import { Notification } from '../notification/entities/notification.entity';
import { RegistryMetadataService } from '../registry_metadata/registry-metadata.service';
import { User } from '../users/entities/user.entity';
import { VerificationApplication } from './entities/verification-application.entity';
import { VerificationApplicationsService } from './verification-applications.service';

describe('facility registration review', () => {
  function setup(status: FacilityStatus, membershipStatus?: string) {
    const facility = { id: 'facility', status, deleted_at: null };
    const user = {
      id: 'applicant',
      hospital: { ...facility },
      active: false,
      account_type: 'PHARMACY_STORE',
      license_number: 'PCN-1234',
      license_registry: 'PCN_PREMISES',
      verification_status: 'MANUAL_REVIEW',
    };
    const application = {
      id: 'application',
      user_id: user.id,
      license_number: user.license_number,
      registry: user.license_registry,
      status: 'MANUAL_REVIEW',
    };
    const updateFacility = jest.fn(
      (_where: unknown, change: { status: FacilityStatus }) => {
        facility.status = change.status;
        return Promise.resolve({ affected: 1 });
      },
    );
    const saveUser = jest.fn();
    const manager = {
      getRepository(entity: unknown) {
        if (entity === Hospital) return { update: updateFacility };
        if (entity === User)
          return { findOne: () => Promise.resolve(user), save: saveUser };
        if (entity === VerificationApplication)
          return {
            findOne: () => Promise.resolve(application),
            save: jest.fn(),
          };
        if (entity === FacilityMembershipRequest)
          return {
            findOneBy: () =>
              Promise.resolve(
                membershipStatus ? { status: membershipStatus } : null,
              ),
          };
        if (entity === AuditLog || entity === Notification)
          return { save: jest.fn() };
        throw new Error('Unexpected repository');
      },
    };
    const service = new VerificationApplicationsService(
      {} as Repository<VerificationApplication>,
      {
        transaction: (work: (tx: typeof manager) => unknown) => work(manager),
      } as unknown as DataSource,
      {} as EncryptionService,
      {
        names: () => Promise.resolve(new Map()),
      } as unknown as RegistryMetadataService,
    );
    return { service, facility, updateFacility, saveUser };
  }

  it.each([
    ['VERIFIED', FacilityStatus.ACTIVE, true],
    ['REJECTED', FacilityStatus.REJECTED, false],
  ] as const)(
    'persists the facility status when the founder is %s',
    async (decision, status, active) => {
      const { service, facility, updateFacility, saveUser } = setup(
        FacilityStatus.PENDING,
      );
      await service.decide(
        'application',
        decision,
        'reviewer',
        'Review complete',
      );
      expect(updateFacility).toHaveBeenCalledWith(
        {
          id: facility.id,
          status: FacilityStatus.PENDING,
          deleted_at: IsNull(),
        },
        { status },
      );
      expect(facility.status).toBe(status);
      expect(saveUser).toHaveBeenCalledWith(
        expect.objectContaining({ active, verification_status: decision }),
      );
    },
  );

  it('keeps a join applicant inactive until the existing facility approves membership', async () => {
    const { service, updateFacility, saveUser } = setup(
      FacilityStatus.ACTIVE,
      'PENDING',
    );
    await service.decide('application', 'VERIFIED', 'reviewer');
    expect(updateFacility).not.toHaveBeenCalled();
    expect(saveUser).toHaveBeenCalledWith(
      expect.objectContaining({
        active: false,
        verification_status: 'VERIFIED',
      }),
    );
  });
});

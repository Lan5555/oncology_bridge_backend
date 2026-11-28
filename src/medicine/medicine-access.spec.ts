import { matchers } from '../../test/matchers';
import { transactionQueryBuilder } from '../../test/typeorm-query-builder';
import { ValidationPipe } from '@nestjs/common';
import { PatchMedicineCatalogDto } from './dto/patch-medicine-catalog.dto';
import { DataSource, Repository } from 'typeorm';
import { MedicineService } from './medicine.service';
import { Medicine } from './entities/medicine.entity';
import { StockAccessService } from '../guards/stock-access.service';
import { Inventory } from '../inventory/entities/inventory.entity';

describe('facility catalogue ownership', () => {
  const actor = { user: { id: 'staff' }, facilityId: 'facility-a' };
  let service: MedicineService;
  let medicine: Medicine;
  let repo: {
    findOne: jest.Mock;
    save: jest.Mock;
    softDelete: jest.Mock;
    create: jest.Mock;
  };
  let foreignStock: boolean;
  let catalogueActor: jest.Mock;
  let auditSave: jest.Mock;
  let query: jest.Mock;
  beforeEach(() => {
    medicine = {
      id: 'drug',
      catalog_facility_id: 'facility-a',
      generic_name: 'Old name',
      prescription_required: true,
    } as Medicine;
    repo = {
      findOne: jest.fn(() => Promise.resolve(medicine)),
      save: jest.fn((row: Medicine) => Promise.resolve(row)),
      softDelete: jest.fn(),
      create: jest.fn((row: unknown) => row),
    };
    foreignStock = false;
    auditSave = jest.fn();
    query = jest.fn().mockResolvedValue([]);
    const manager = {
      createQueryBuilder: () =>
        transactionQueryBuilder(() => Promise.resolve([])),
      query,
      getRepository: (entity: unknown) =>
        entity === Medicine
          ? repo
          : entity === Inventory
            ? { exists: () => Promise.resolve(foreignStock) }
            : { save: auditSave },
    };
    const db = {
      transaction: (callback: (value: typeof manager) => Promise<unknown>) =>
        callback(manager),
    } as unknown as DataSource;
    catalogueActor = jest.fn().mockResolvedValue(actor);
    service = new MedicineService(repo as unknown as Repository<Medicine>, db, {
      catalogueActor,
    } as unknown as StockAccessService);
  });
  it('derives ownership for new catalogue records from the actor', async () => {
    await service.create(
      {
        gtin: '12345678901231',
        generic_name: 'Drug',
        brand_name: 'Brand',
        strength: '10 mg',
        manufacturer: 'Maker',
        dosage_form: 'vial',
        storage_temperature: '2-8 C',
      },
      'staff',
    );
    expect(repo.create).toHaveBeenCalledWith(
      matchers.objectContaining({ catalog_facility_id: 'facility-a' }),
    );
  });
  it.each([null, 'facility-b'])(
    'rejects mutation of a record owned by %s',
    async (owner) => {
      medicine.catalog_facility_id = owner;
      await expect(
        service.update('drug', { generic_name: 'New name' }, 'staff', 'ip'),
      ).rejects.toMatchObject({ status: 403 });
      await expect(service.remove('drug', 'staff', 'ip')).rejects.toMatchObject(
        { status: 403 },
      );
      expect(repo.save).not.toHaveBeenCalled();
      expect(repo.softDelete).not.toHaveBeenCalled();
    },
  );
  it('allows authorized mutations of the facility own catalogue record', async () => {
    await service.update('drug', { generic_name: 'New name' }, 'staff', 'ip');
    expect(repo.save).toHaveBeenCalledWith(
      matchers.objectContaining({ generic_name: 'New name' }),
    );
    await service.remove('drug', 'staff', 'ip');
    expect(repo.softDelete).toHaveBeenCalledWith({ id: 'drug' });
  });
  it('accepts the catalogue editor fields through the whitelist and updates linked listing storage', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const meta = { type: 'body' as const, metatype: PatchMedicineCatalogDto };
    const payload = {
      brand_name: 'Reviewed brand',
      manufacturer: 'Manufacturer',
      dosage_form: 'Tablet',
      storage_temperature: 'Store at room temperature',
      strength: null,
    };
    await expect(
      pipe.transform({ ...payload, catalog_facility_id: 'other' }, meta),
    ).rejects.toMatchObject({ status: 400 });
    const dto = (await pipe.transform(
      payload,
      meta,
    )) as PatchMedicineCatalogDto;
    const result = await service.update('drug', dto, 'staff', 'ip');
    expect(result.data).toMatchObject({
      ...payload,
      brand: payload.brand_name,
      strength: '',
    });
    expect(query).toHaveBeenCalledWith(
      'UPDATE marketplace_listings SET storage=$2 WHERE inventory_item_id IN (SELECT id FROM inventory WHERE medicine_id=$1)',
      ['drug', payload.storage_temperature],
    );
  });

  it('rejects conflicting legacy and canonical brand names', async () => {
    await expect(
      service.update(
        'drug',
        { brand: 'Old', brand_name: 'New' },
        'staff',
        'ip',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('rejects classification changes by facility catalogue editors', async () => {
    await expect(
      service.update('drug', { prescription_required: false }, 'staff', 'ip'),
    ).rejects.toMatchObject({ status: 403 });
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('lets authorized network admins change and audit the reviewed requirement', async () => {
    catalogueActor.mockResolvedValue({
      user: { id: 'admin' },
      facilityId: null,
    });
    const updated = await service.update(
      'drug',
      { prescription_required: false },
      'admin',
      'ip',
    );
    expect(updated.data?.prescription_required).toBe(false);
    expect(catalogueActor).toHaveBeenCalledWith(
      'admin',
      'medicine.update',
      matchers.any(Object),
    );
    expect(auditSave).toHaveBeenCalledWith(
      matchers.objectContaining({
        action: 'MEDICINE_UPDATED',
        description: matchers.stringContaining(
          'prescription required: true to false',
        ),
      }),
    );
    await expect(
      service.update('drug', { prescription_required: true }, 'admin', 'ip'),
    ).resolves.toMatchObject({ data: { prescription_required: true } });
  });
  it('protects other facilities after a facility-owned catalogue entry becomes shared', async () => {
    foreignStock = true;
    await expect(
      service.update('drug', { generic_name: 'New name' }, 'staff', 'ip'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(service.remove('drug', 'staff', 'ip')).rejects.toMatchObject({
      status: 403,
    });
    expect(repo.save).not.toHaveBeenCalled();
    expect(repo.softDelete).not.toHaveBeenCalled();
  });
});

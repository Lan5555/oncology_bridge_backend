import { matchers } from '../../test/matchers';
import { jsonAt, jsonArrayAt } from '../../test/json-response';
import { FlutterwaveService } from './flutterwave.service';
import { transactionQueryBuilder } from '../../test/typeorm-query-builder';
import { MedicineService } from '../medicine/medicine.service';
import { OperationalReadsService } from '../operations/operational-reads.service';
import { User } from '../users/entities/user.entity';
import { RolePermission } from '../role/entities/role-permission.entity';
import { VerificationApplication } from '../verification_applications/entities/verification-application.entity';
import { activeInventory } from '../inventory/active-inventory';
import { InventoryService } from '../inventory/inventory.service';
import { Inventory } from '../inventory/entities/inventory.entity';
import { Medicine } from '../medicine/entities/medicine.entity';
import { Hospital } from '../hospital/entities/hospital.entity';
import { AuditLog } from '../audit_log/entities/audit_log.entity';
import { StockAccessService } from '../guards/stock-access.service';
import { EntityManager, Repository } from 'typeorm';
import { PGlite } from '@electric-sql/pglite';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MarketplaceService, priceToKobo } from './marketplace.service';
import {
  MarketplaceController,
  PatientCheckoutController,
} from './marketplace.controller';
import { OrderTrackingService } from '../orders/order-tracking.service';
import { OrdersService } from '../orders/orders.service';
import { OrderQueryDto } from '../orders/orders.dto';
import { EmailService } from '../email/email.service';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import request from 'supertest';
import {
  BuyerOrdersController,
  AdminOrdersController,
} from '../orders/orders.controller';
import { AuthGuard } from '../guards/auth.guard';
import { NetworkAdminGuard } from '../guards/network-admin.guard';
import { NetResponseFilter } from '../helpers/net-response.filter';
import { CloudinaryImagesService } from './cloudinary-images.service';
import { PaystackService } from './paystack.service';
import { EncryptionService } from '../encryption/encryption.service';
import {
  CheckoutDto,
  CreateListingDto,
  ListingQueryDto,
  UpdateListingDto,
} from './marketplace.dto';

jest.setTimeout(60000);
interface CatalogueQueryDouble {
  where(sql: string, parameters: Record<string, unknown>): CatalogueQueryDouble;
  andWhere(
    sql: string,
    parameters: Record<string, unknown>,
  ): CatalogueQueryDouble;
  setLock(): CatalogueQueryDouble;
  getOne(): Promise<unknown>;
}
const seller = '00000000-0000-4000-8000-000000000001';
const buyer = '00000000-0000-4000-8000-000000000002';
const other = '00000000-0000-4000-8000-000000000003';
const facility = '00000000-0000-4000-8000-000000000004';
const buyerFacility = '00000000-0000-4000-8000-000000000005';
const medicine = '00000000-0000-4000-8000-000000000006';
const stock = '00000000-0000-4000-8000-000000000007';
const prescription = '00000000-0000-4000-8000-000000000008';
const input: CreateListingDto = {
  inventoryItemId: stock,
  category: 'Biologics',
  unitPriceNaira: '1250.25',
  availableQuantity: '10',
  unit: 'vial',
  storage: '2-8 C',
  description: 'One sealed vial',
  prescriptionRequired: 'false',
};

describe('marketplace PostgreSQL behavior', () => {
  let pg: PGlite;
  let service: MarketplaceService;
  let orders: OrdersService;
  let enqueue: jest.Mock;
  let app: INestApplication;
  let jwt: JwtService;
  let images: {
    upload: jest.Mock;
    cleanup: jest.Mock;
    cleanupPending: jest.Mock;
  };
  let paystack: {
    initialize: jest.Mock;
    verify: jest.Mock;
    assertConfigured: jest.Mock;
    authenticateWebhook: jest.Mock;
  };
  let flutterwave: typeof paystack;
  const query = async (sql: string, args: unknown[] = []) =>
    (await pg.query<Record<string, unknown>>(sql, args)).rows;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`CREATE TABLE form_options(context text,value text,label text,active boolean DEFAULT true);
      INSERT INTO form_options(context,value) VALUES ('marketplace','Biologics'),('marketplace','Other'),('marketplace','Radiopharmaceuticals'),('marketplace','Different category');`);
    await pg.exec(`CREATE TABLE roles(id int PRIMARY KEY,name text);
      CREATE TABLE hospitals(id uuid PRIMARY KEY,name text,city text,status text,deleted_at timestamptz,state text);
      CREATE TABLE users(id uuid PRIMARY KEY,role_id int,hospital_id uuid,email text,active boolean,account_type text,verification_status text);
      CREATE TABLE verification_applications(id uuid PRIMARY KEY,user_id uuid,status text,submitted_at timestamptz DEFAULT now());
      CREATE TABLE role_permissions(role_id int,permission text);
      CREATE TABLE medicines(id uuid PRIMARY KEY,gtin text,generic_name text,brand_name text,strength text,storage_temperature text,deleted_at timestamptz);
      CREATE TABLE inventory(id uuid PRIMARY KEY,hospital_id uuid,medicine_id uuid,batch_number text,expiry_date date,quantity int,status text,updated_at timestamptz,serial_number text,storage_unit_id uuid,created_at timestamptz DEFAULT now());
      CREATE TABLE prescriptions(id uuid PRIMARY KEY,prescriber_id uuid,pharmacy_facility_id uuid,drug_id uuid,qty int,auth_status text,order_stage text);`);
    await pg.exec(
      readFileSync(resolve(process.cwd(), 'database/marketplace.sql'), 'utf8'),
    );
    await pg.exec(`ALTER TABLE prescriptions ADD COLUMN patient_ref text, ADD COLUMN icd10 text,
        ADD COLUMN tnm_stage text, ADD COLUMN insurer text,
        ADD COLUMN created_at timestamptz DEFAULT now(), ADD COLUMN updated_at timestamptz DEFAULT now();
      CREATE TABLE order_events(id uuid PRIMARY KEY,order_id uuid,at timestamptz);`);
    for (const file of [
      'prescription-review.sql',
      'prescription-description.sql',
    ]) {
      await pg.exec(
        readFileSync(resolve(process.cwd(), 'database', file), 'utf8'),
      );
    }
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/marketplace-patient-links.sql'),
        'utf8',
      ),
    );
    await pg.exec(`CREATE TABLE storage_units(target_min numeric DEFAULT 2,target_max numeric DEFAULT 8);
      CREATE TABLE temperature_logs(recorded_at timestamptz DEFAULT now());`);
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/business-values.sql'),
        'utf8',
      ),
    );
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/business-values.sql'),
        'utf8',
      ),
    );
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/inventory-access.sql'),
        'utf8',
      ),
    );
    await pg.exec(
      `CREATE TABLE transfer_requests(id uuid PRIMARY KEY,medicine_id uuid,inventory_id uuid,status text,quantity int DEFAULT 0);
       CREATE TABLE audit_logs(id uuid,user_id uuid,action text,description text,ip_address text,event_key uuid,object_type text,object_id uuid,before_status text,after_status text,created_at timestamptz DEFAULT now());
       CREATE TABLE test_email_outbox(payload jsonb);
       ALTER TABLE users ADD COLUMN first_name text DEFAULT 'Buyer', ADD COLUMN last_name text DEFAULT 'Name';`,
    );
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/medicine-deletion.sql'),
        'utf8',
      ),
    );
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/purchase-orders.sql'),
        'utf8',
      ),
    );
    await pg.exec(
      readFileSync(
        resolve(
          process.cwd(),
          'database/marketplace-prescription-delivery.sql',
        ),
        'utf8',
      ),
    );
    await pg.exec(
      readFileSync(
        resolve(process.cwd(), 'database/marketplace-payment-providers.sql'),
        'utf8',
      ),
    );
    const db = {
      getRepository: (entity: unknown) => {
        if (entity === User)
          return {
            findOne: async ({ where }: { where: { id: string } }) => {
              const [row] = await query(
                `SELECT u.*,r.name role_name,h.status facility_status,h.deleted_at FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN hospitals h ON h.id=u.hospital_id WHERE u.id=$1`,
                [where.id],
              );
              return row
                ? {
                    ...row,
                    role: { id: row.role_id, name: row.role_name },
                    hospital: row.hospital_id
                      ? {
                          id: row.hospital_id,
                          status: row.facility_status,
                          deleted_at: row.deleted_at,
                          ip_whitelist: [],
                        }
                      : null,
                  }
                : null;
            },
          };
        if (entity === RolePermission)
          return {
            findBy: ({ role_id }: { role_id: number }) =>
              Promise.resolve(
                query('SELECT * FROM role_permissions WHERE role_id=$1', [
                  role_id,
                ]),
              ),
          };
        throw new Error('Unexpected repository');
      },
      manager: { query },
      query,
      transaction: (
        isolationOrCallback:
          string | ((manager: EntityManager) => Promise<unknown>),
        callback?: (manager: EntityManager) => Promise<unknown>,
      ) =>
        Promise.resolve(
          pg.transaction((tx) =>
            Promise.resolve(
              (typeof isolationOrCallback === 'function'
                ? isolationOrCallback
                : callback!)({
                query: async (sql: string, args: unknown[] = []) => {
                  const result = await tx.query(sql, args);
                  // Match PostgresQueryRunner.query: UPDATE/DELETE return [rows, rowCount].
                  return /^\s*(UPDATE|DELETE)\b/i.test(sql)
                    ? [result.rows, result.affectedRows ?? result.rows.length]
                    : result.rows;
                },
                createQueryBuilder: () =>
                  transactionQueryBuilder(
                    async (sql, parameters) =>
                      (await tx.query(sql, parameters)).rows,
                  ),
              } as unknown as EntityManager),
            ),
          ),
        ),
    };
    images = {
      upload: jest.fn(),
      cleanup: jest.fn().mockResolvedValue(undefined),
      cleanupPending: jest.fn().mockResolvedValue(undefined),
    };
    paystack = {
      initialize: jest.fn(),
      verify: jest.fn(),
      assertConfigured: jest.fn(),
      authenticateWebhook: jest.fn(),
    };
    flutterwave = {
      initialize: jest.fn(),
      verify: jest.fn(),
      assertConfigured: jest.fn(),
      authenticateWebhook: jest.fn(),
    };
    enqueue = jest.fn(async (message: unknown, manager: EntityManager) => {
      await manager.query('INSERT INTO test_email_outbox VALUES ($1)', [
        message,
      ]);
    });
    const tracking = new OrderTrackingService(
      { enabled: () => true, enqueue } as unknown as EmailService,
      { decrypt: () => 'buyer@example.test' } as unknown as EncryptionService,
    );
    orders = new OrdersService(db as unknown as DataSource, tracking);
    service = new MarketplaceService(
      db as unknown as DataSource,
      images as unknown as CloudinaryImagesService,
      paystack as unknown as PaystackService,
      { decrypt: () => 'buyer@example.test' } as unknown as EncryptionService,
      new ConfigService({ MARKETPLACE_RESERVATION_MINUTES: '' }),
      tracking,
      flutterwave as unknown as FlutterwaveService,
    );
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'orders-test-only' })],
      controllers: [
        BuyerOrdersController,
        AdminOrdersController,
        MarketplaceController,
        PatientCheckoutController,
      ],
      providers: [
        AuthGuard,
        NetworkAdminGuard,
        { provide: DataSource, useValue: db },
        { provide: OrdersService, useValue: orders },
        { provide: MarketplaceService, useValue: service },
      ],
    }).compile();
    jwt = module.get(JwtService);
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new NetResponseFilter());
    await app.init();

    return Promise.resolve();
  });
  afterAll(async () => {
    await app?.close();
    await pg?.close();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    await pg.exec(`TRUNCATE test_email_outbox,audit_logs,transfer_requests,marketplace_orders,marketplace_listing_images,marketplace_image_uploads,marketplace_listings,
      prescriptions,verification_applications,role_permissions,inventory,medicines,users,hospitals,roles CASCADE;`);
    await query("INSERT INTO roles VALUES (1,'PHARMACIST'),(2,'DOCTOR')");
    await query(
      "INSERT INTO hospitals(id,name,city,status,deleted_at) VALUES ($1,'Seller pharmacy','Lagos','ACTIVE',NULL),($2,'Buyer clinic','Abuja','ACTIVE',NULL)",
      [facility, buyerFacility],
    );
    await query(
      `INSERT INTO users(id,role_id,hospital_id,email,active,account_type,verification_status) VALUES ($1,1,$4,'encrypted',true,'PHARMACY_STORE','VERIFIED'),
      ($2,2,$5,'encrypted',true,'DOCTOR','VERIFIED'),($3,2,$5,'encrypted',true,'DOCTOR','VERIFIED')`,
      [seller, buyer, other, facility, buyerFacility],
    );
    for (const id of [seller, buyer, other])
      await query(
        "INSERT INTO verification_applications(id,user_id,status) VALUES ($1,$2,'VERIFIED')",
        [randomUUID(), id],
      );
    await query("INSERT INTO role_permissions VALUES (1,'marketplace.list')");
    await query(
      "INSERT INTO medicines(id,generic_name,brand_name,strength,storage_temperature,deleted_at,prescription_required) VALUES ($1,'Medicine alpha','Brand','10mg','2-8 C',NULL,false)",
      [medicine],
    );
    await query(
      "INSERT INTO inventory(id,hospital_id,medicine_id,batch_number,expiry_date,quantity,status,updated_at,selling_unit) VALUES ($1,$2,$3,'LOT-1',CURRENT_DATE+365,10,'AVAILABLE',now(),'vial')",
      [stock, facility, medicine],
    );
    images.upload.mockImplementation(async () => {
      const id = randomUUID();
      await query(
        'INSERT INTO marketplace_image_uploads(id,storage_key) VALUES ($1,$2)',
        [id, id],
      );
      return [
        {
          id,
          storageKey: id,
          url: 'https://res.cloudinary.com/test/image.webp',
          alt: 'Medicine packaging',
          position: 0,
          contentType: 'image/webp',
          byteSize: 50,
        },
      ];
    });
    paystack.initialize.mockImplementation((_email, _amount, reference) =>
      Promise.resolve(`https://checkout.paystack.com/${reference}`),
    );
    paystack.verify.mockImplementation(async (reference: string) => {
      const [row] = await query(
        'SELECT total_kobo FROM marketplace_orders WHERE payment_reference=$1',
        [reference],
      );
      return {
        status: 'success',
        reference,
        currency: 'NGN',
        amount: Number(row.total_kobo),
      };
    });

    return Promise.resolve();
  });
  async function listing(overrides: Partial<CreateListingDto> = {}) {
    const result = await service.createListing(
      seller,
      { ...input, ...overrides },
      [{ buffer: Buffer.from('mock'), size: 4, mimetype: 'image/png' }],
    );
    return result.data!.listing.id as string;
  }
  function checkout(
    listingId: string,
    quantity = 2,
    key = randomUUID(),
    extra: Partial<CheckoutDto> = {},
  ) {
    try {
      return Promise.resolve(
        service.checkout(buyer, key, {
          listingId,
          quantity,
          paymentProvider: 'PAYSTACK',
          ...extra,
        }),
      );
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async function editDraft() {
    const own = await service.sellerListings(seller, new ListingQueryDto());
    const row = own.data!.items[0];
    const dto: UpdateListingDto = {
      category: row.category,
      unitPriceNaira: '2000.00',
      description: 'Updated pack details',
      prescriptionRequired: 'false',
      revision: row.revision,
      photoOrder: JSON.stringify(row.images.map((image) => image.id)),
    };
    return { row, dto };
  }

  it('edits facility listings and protects reserved stock, stale drafts and existing checkout prices', async () => {
    const id = await listing();
    const key = randomUUID();
    await checkout(id, 2, key, { expectedUnitPriceKobo: 125025 });
    const { row, dto } = await editDraft();
    expect(row).toMatchObject({
      id,
      availableQuantity: 8,
      maxAvailableQuantity: 8,
      canEdit: true,
    });
    await expect(
      service.sellerListings(buyer, new ListingQueryDto()),
    ).rejects.toMatchObject({ status: 403 });
    await query(
      "UPDATE users SET account_type='PHARMACY_STORE',role_id=1 WHERE id=$1",
      [other],
    );
    expect(
      (await service.sellerListings(other, new ListingQueryDto())).data?.items,
    ).toEqual([]);
    await expect(
      service.updateListing(other, id, dto, [], 'test'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.updateListing(
        seller,
        id,
        { ...dto, availableQuantity: '9' },
        [],
        'test',
      ),
    ).rejects.toMatchObject({ status: 409 });
    await service.updateListing(
      seller,
      id,
      { ...dto, availableQuantity: '5' },
      [],
      'test',
    );
    const buyerView = await service.browse(buyer, new ListingQueryDto());
    expect(buyerView.data?.items[0]).toMatchObject({
      id,
      availableQuantity: 5,
      unitPriceNaira: 2000,
      description: 'Updated pack details',
    });
    await expect(
      service.updateListing(seller, id, dto, [], 'test'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      checkout(id, 1, randomUUID(), { expectedUnitPriceKobo: 125025 }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'LISTING_PRICE_CHANGED' },
    });
    await checkout(id, 2, key, { expectedUnitPriceKobo: 125025 });
    expect(
      await query(
        'SELECT quantity,unit_price_kobo,reservation_state FROM marketplace_orders',
      ),
    ).toEqual([
      {
        quantity: 2,
        unit_price_kobo: 125025,
        reservation_state: 'RESERVED',
      },
    ]);
  });

  it('keeps or rearranges existing photos and queues removed photos for cleanup', async () => {
    const id = await listing();
    const { row, dto } = await editDraft();
    const original = row.images[0].id;
    const file = {
      buffer: Buffer.from('mock'),
      size: 4,
      mimetype: 'image/png',
    };
    await expect(
      service.updateListing(
        seller,
        id,
        { ...dto, photoOrder: JSON.stringify([randomUUID()]) },
        [],
        'test',
      ),
    ).rejects.toMatchObject({ status: 422 });
    await service.updateListing(
      seller,
      id,
      { ...dto, photoOrder: JSON.stringify(['new:0', original]) },
      [file],
      'test',
    );
    const next = await editDraft();
    expect(next.row.images[1].id).toBe(original);
    await service.updateListing(
      seller,
      id,
      { ...next.dto, photoOrder: JSON.stringify([next.row.images[0].id]) },
      [],
      'test',
    );
    expect((await editDraft()).row.images).toHaveLength(1);
    expect(
      await query('SELECT state FROM marketplace_image_uploads WHERE id=$1', [
        original,
      ]),
    ).toEqual([{ state: 'PENDING' }]);
  });

  async function admin(manage = true) {
    await query("INSERT INTO roles VALUES (3,'ADMIN')");
    await query('UPDATE users SET role_id=3 WHERE id=$1', [other]);
    await query(
      "INSERT INTO role_permissions VALUES (3,'admin.access'),(3,'order.read')",
    );
    if (manage)
      await query("INSERT INTO role_permissions VALUES (3,'order.manage')");
  }
  const token = (id: string) =>
    jwt.sign({ id, mfa: true }, { expiresIn: '1h' });

  it('serves persisted buyer orders and prevents cross-buyer ID and query access over HTTP', async () => {
    const result = await checkout(await listing());
    const id = result.data!.orderId;
    const own = await request(app.getHttpServer() as import('node:http').Server)
      .get('/api/orders')
      .auth(token(buyer), { type: 'bearer' })
      .expect(200);
    expect(jsonAt(own.body, 'data')).toMatchObject({
      items: [
        {
          id,
          reference: result.data!.orderReference,
          status: 'PENDING_PAYMENT',
          paymentStatus: 'PENDING',
          currency: 'NGN',
          totalMinor: 250050,
          itemCount: 1,
          buyer: { name: 'Buyer Name', facilityName: 'Buyer clinic' },
          seller: { name: 'Seller pharmacy' },
        },
      ],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
    });
    await request(app.getHttpServer() as import('node:http').Server)
      .get(`/api/orders/${id}`)
      .auth(token(other), { type: 'bearer' })
      .expect(404);
    await request(app.getHttpServer() as import('node:http').Server)
      .get(`/api/orders?buyerId=${buyer}`)
      .auth(token(other), { type: 'bearer' })
      .expect(400);
    const empty = await request(
      app.getHttpServer() as import('node:http').Server,
    )
      .get('/api/orders')
      .auth(token(other), { type: 'bearer' })
      .expect(200);
    expect(jsonAt(empty.body, 'data')).toEqual({
      items: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
    const detail = await request(
      app.getHttpServer() as import('node:http').Server,
    )
      .get(`/api/orders/${id}`)
      .auth(token(buyer), { type: 'bearer' })
      .expect(200);
    expect(jsonAt(detail.body, 'data')).toMatchObject({
      version: 1,
      allowedTransitions: [],
      delivery: null,
      subtotalMinor: 250050,
      deliveryFeeMinor: 0,
      items: [
        {
          name: 'Medicine alpha',
          strength: '10mg',
          quantity: 2,
          unit: 'vial',
          unitPriceMinor: 125025,
          totalMinor: 250050,
        },
      ],
    });
    expect(JSON.stringify(detail.body)).not.toMatch(
      /encrypted|prescriptionId|payload_hash|authorization_url/,
    );
    await request(app.getHttpServer() as import('node:http').Server)
      .get('/api/orders')
      .expect(401);
    await request(app.getHttpServer() as import('node:http').Server)
      .get('/api/orders')
      .auth('bad-token', { type: 'bearer' })
      .expect(401);
  });

  it('combines authorized filters, searches snapshots, and counts before paginating', async () => {
    const listingId = await listing();
    const a = await checkout(listingId, 1),
      b = await checkout(listingId, 2);
    await service.reconcile(a.data!.reference);
    const confirmed = await orders.list(buyer, {
      ...new OrderQueryDto(),
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      q: 'alpha',
    });
    expect(confirmed.data).toMatchObject({
      items: [{ id: a.data!.orderId }],
      pagination: { total: 1, totalPages: 1 },
    });
    expect(
      (
        await orders.list(buyer, {
          ...new OrderQueryDto(),
          q: 'alpha',
          page: 2,
          limit: 1,
        })
      ).data,
    ).toMatchObject({
      items: matchers.any(Array),
      pagination: { total: 2, totalPages: 2 },
    });
    expect(
      (await orders.list(other, new OrderQueryDto())).data?.pagination.total,
    ).toBe(0);
    await admin();
    expect(
      (
        await orders.list(
          other,
          { ...new OrderQueryDto(), q: 'Buyer clinic' },
          true,
        )
      ).data?.pagination.total,
    ).toBe(2);
    expect(
      (
        await orders.list(buyer, {
          ...new OrderQueryDto(),
          q: b.data!.orderReference,
        })
      ).data?.pagination.total,
    ).toBe(1);
    expect(
      (await orders.list(buyer, { ...new OrderQueryDto(), q: '%' })).data
        ?.pagination.total,
    ).toBe(0);
    await request(app.getHttpServer() as import('node:http').Server)
      .get('/api/orders?limit=101')
      .auth(token(buyer), { type: 'bearer' })
      .expect(400);
    await request(app.getHttpServer() as import('node:http').Server)
      .get('/api/orders?status=BOGUS')
      .auth(token(buyer), { type: 'bearer' })
      .expect(400);
  });

  it('enforces admin read/manage grants, versions, paid eligibility and forward fulfillment over HTTP', async () => {
    const result = await checkout(await listing());
    const id = result.data!.orderId,
      url = `/admin/api/orders/${id}`;
    await request(app.getHttpServer() as import('node:http').Server)
      .get(url)
      .auth(token(buyer), { type: 'bearer' })
      .expect(403);
    await admin(false);
    await request(app.getHttpServer() as import('node:http').Server)
      .patch(`${url}/fulfillment`)
      .auth(token(other), { type: 'bearer' })
      .send({ status: 'PROCESSING', expectedVersion: 1, note: 'Processing' })
      .expect(403);
    await query("INSERT INTO role_permissions VALUES (3,'order.manage')");
    await request(app.getHttpServer() as import('node:http').Server)
      .patch(`${url}/fulfillment`)
      .auth(token(other), { type: 'bearer' })
      .send({ status: 'PROCESSING', expectedVersion: 1, note: 'Processing' })
      .expect(409);
    await service.reconcile(result.data!.reference);
    expect(
      (await orders.detail(other, id, true)).data?.allowedTransitions,
    ).toEqual(['PROCESSING']);
    await query(
      "DELETE FROM role_permissions WHERE role_id=3 AND permission='order.manage'",
    );
    expect(
      (await orders.detail(other, id, true)).data?.allowedTransitions,
    ).toEqual([]);
    await query("INSERT INTO role_permissions VALUES (3,'order.manage')");
    const initial = await request(
      app.getHttpServer() as import('node:http').Server,
    )
      .get(url)
      .auth(token(other), { type: 'bearer' })
      .expect(200);
    expect(jsonAt(initial.body, 'data', 'allowedTransitions')).toEqual([
      'PROCESSING',
    ]);
    let version = jsonAt(initial.body, 'data', 'version');
    const patch = (body: object) =>
      request(app.getHttpServer() as import('node:http').Server)
        .patch(`${url}/fulfillment`)
        .auth(token(other), { type: 'bearer' })
        .send(body);
    for (const body of [
      { status: 'PROCESSING', expectedVersion: version, note: '  ' },
      {
        status: 'PROCESSING',
        expectedVersion: version,
        note: 'OK',
        paymentStatus: 'PAID',
      },
      {
        status: 'PROCESSING',
        expectedVersion: version,
        note: 'OK',
        carrier: 'Bad field',
      },
      { status: 'SHIPPED', expectedVersion: version, note: 'Shipped' },
    ])
      await patch(body).expect(400);
    await patch({
      status: 'CANCELLED',
      expectedVersion: version,
      note: 'Cancel',
    }).expect(409);
    const processing = await patch({
      status: 'PROCESSING',
      expectedVersion: version,
      note: ' Preparing your order. ',
    }).expect(200);
    expect(
      jsonAt(
        jsonArrayAt(processing.body, 'data', 'timeline').at(-1),
        'message',
      ),
    ).toBe('Preparing your order.');
    await patch({
      status: 'PROCESSING',
      expectedVersion: version,
      note: 'Duplicate',
    }).expect(409);
    version = jsonAt(processing.body, 'data', 'version');
    const shipped = await patch({
      status: 'SHIPPED',
      expectedVersion: version,
      note: 'Dispatched.',
      carrier: 'Actual carrier',
      trackingNumber: 'TRACK-1',
    }).expect(200);
    expect(jsonAt(shipped.body, 'data', 'delivery')).toMatchObject({
      carrier: 'Actual carrier',
      trackingNumber: 'TRACK-1',
      deliveredAt: null,
    });
    const delivered = await patch({
      status: 'DELIVERED',
      expectedVersion: jsonAt(shipped.body, 'data', 'version'),
      note: 'Delivered.',
    }).expect(200);
    expect(jsonAt(delivered.body, 'data')).toMatchObject({
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      allowedTransitions: [],
      delivery: { deliveredAt: matchers.any(String) },
    });
    await patch({
      status: 'PROCESSING',
      expectedVersion: jsonAt(delivered.body, 'data', 'version'),
      note: 'Backward',
    }).expect(409);
    expect(await query('SELECT * FROM test_email_outbox')).toHaveLength(3);
    expect(
      await query('SELECT * FROM purchase_order_events WHERE order_id=$1', [
        id,
      ]),
    ).toHaveLength(6);
    await query(
      "DELETE FROM role_permissions WHERE role_id=3 AND permission='order.manage'",
    );
    expect(
      (await orders.detail(other, id, true)).data?.allowedTransitions,
    ).toEqual([]);
    await query(
      "DELETE FROM role_permissions WHERE role_id=3 AND permission='order.read'",
    );
    await request(app.getHttpServer() as import('node:http').Server)
      .get(url)
      .auth(token(other), { type: 'bearer' })
      .expect(403);
  });

  it('expires a reservation with its actual order ID and creates the cancellation event once', async () => {
    const data = (await checkout(await listing())).data!;
    await query(
      "UPDATE marketplace_orders SET expires_at=now()-interval '1 minute' WHERE id=$1",
      [data.orderId],
    );
    paystack.verify.mockRejectedValue(new Error('provider unavailable'));
    await service.maintenance();
    await service.maintenance();
    expect(
      await query(
        'SELECT reservation_state,payment_status,order_status FROM marketplace_orders WHERE id=$1',
        [data.orderId],
      ),
    ).toEqual([
      {
        reservation_state: 'RELEASED',
        payment_status: 'EXPIRED',
        order_status: 'CANCELLED',
      },
    ]);
    expect(
      await query(
        "SELECT order_id FROM purchase_order_events WHERE event_key='reservation-released'",
      ),
    ).toEqual([{ order_id: data.orderId }]);
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
      10,
    );
  });

  it('deduplicates payment timeline and email and blocks fulfillment of late paid released stock', async () => {
    const a = await checkout(await listing());
    await service.reconcile(a.data!.reference);
    await service.reconcile(a.data!.reference);
    expect(await query('SELECT * FROM test_email_outbox')).toHaveLength(1);
    expect(await query('SELECT * FROM purchase_order_events')).toHaveLength(3);
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(8);
    await admin();
    const b = await checkout(
      String((await query('SELECT id FROM marketplace_listings'))[0].id),
    );
    await query(
      "UPDATE marketplace_orders SET expires_at=now()-interval '1 minute' WHERE id=$1",
      [b.data!.orderId],
    );
    await service.maintenance();
    const late = await orders.detail(other, b.data!.orderId, true);
    expect(late.data).toMatchObject({
      status: 'CANCELLED',
      paymentStatus: 'PAID',
      allowedTransitions: [],
    });
    await expect(
      orders.fulfill(
        other,
        b.data!.orderId,
        {
          status: 'PROCESSING',
          expectedVersion: late.data!.version,
          note: 'No',
        },
        'test',
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(8);
  });

  it('rolls back fulfillment, timeline and audit if email enqueue fails', async () => {
    const result = await checkout(await listing());
    await service.reconcile(result.data!.reference);
    await admin();
    const initial = (await orders.detail(other, result.data!.orderId, true))
      .data!;
    const processing = (
      await orders.fulfill(
        other,
        initial.id,
        {
          status: 'PROCESSING',
          expectedVersion: initial.version,
          note: 'Preparing.',
        },
        'test',
      )
    ).data!;
    enqueue.mockRejectedValueOnce(new Error('Outbox persistence unavailable'));
    await expect(
      orders.fulfill(
        other,
        initial.id,
        {
          status: 'SHIPPED',
          expectedVersion: processing.version,
          note: 'Dispatched.',
          carrier: 'Carrier',
          trackingNumber: 'T1',
        },
        'test',
      ),
    ).rejects.toThrow();
    const after = (await orders.detail(other, initial.id, true)).data!;
    expect(after).toMatchObject({
      status: 'PROCESSING',
      version: processing.version,
      delivery: null,
    });
    expect(after.timeline).toHaveLength(4);
    expect(await query('SELECT * FROM audit_logs')).toHaveLength(4);
  });

  it('protects persisted checkout money and append-only customer history', async () => {
    await checkout(await listing());
    await expect(
      query('UPDATE marketplace_orders SET total_kobo=1'),
    ).rejects.toThrow();
    await expect(
      query('UPDATE marketplace_orders SET snapshot=$1', [{ name: 'Changed' }]),
    ).rejects.toThrow();
    await expect(
      query("UPDATE purchase_order_events SET message='Changed'"),
    ).rejects.toThrow();
    await expect(query('DELETE FROM purchase_order_events')).rejects.toThrow();
  });

  it('rejects facility admins with network order grants and returns 404 for absent admin orders', async () => {
    const result = await checkout(await listing());
    await admin();
    await query("UPDATE roles SET name='FACILITY_ADMIN' WHERE id=3");
    await request(app.getHttpServer() as import('node:http').Server)
      .get(`/admin/api/orders/${result.data!.orderId}`)
      .auth(token(other), { type: 'bearer' })
      .expect(403);
    await query("UPDATE roles SET name='ADMIN' WHERE id=3");
    await request(app.getHttpServer() as import('node:http').Server)
      .get(`/admin/api/orders/${randomUUID()}`)
      .auth(token(other), { type: 'bearer' })
      .expect(404);
  });

  it('serializes competing fulfillment updates so exactly one version and timeline change commits', async () => {
    const result = await checkout(await listing());
    await service.reconcile(result.data!.reference);
    await admin();
    const detail = (await orders.detail(other, result.data!.orderId, true))
      .data!;
    const changes = await Promise.allSettled(
      [1, 2].map(() =>
        orders.fulfill(
          other,
          detail.id,
          {
            status: 'PROCESSING',
            expectedVersion: detail.version,
            note: 'Preparing.',
          },
          'test',
        ),
      ),
    );
    expect(changes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const failed = changes.find(
      (x) => x.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ status: 409 });
    expect((await orders.detail(other, detail.id, true)).data).toMatchObject({
      version: detail.version + 1,
      timeline: matchers.arrayContaining([
        {
          id: matchers.any(String),
          status: 'PROCESSING',
          message: 'Preparing.',
          occurredAt: matchers.any(String),
        },
      ]),
    });
    expect(
      await query('SELECT * FROM purchase_order_events WHERE status=$1', [
        'PROCESSING',
      ]),
    ).toHaveLength(1);
  });

  it('keeps payment failure independent from fulfillment and does not downgrade a recorded failure', async () => {
    const result = await checkout(await listing());
    paystack.verify.mockResolvedValueOnce({
      status: 'failed',
      reference: result.data!.reference,
      currency: 'NGN',
      amount: 250050,
    });
    await service.reconcile(result.data!.reference);
    expect(
      (await orders.detail(buyer, result.data!.orderId)).data,
    ).toMatchObject({
      status: 'CANCELLED',
      paymentStatus: 'FAILED',
      allowedTransitions: [],
    });
    paystack.verify.mockResolvedValueOnce({
      status: 'pending',
      reference: result.data!.reference,
      currency: 'NGN',
      amount: 250050,
    });
    await service.reconcile(result.data!.reference);
    expect(
      (await orders.detail(buyer, result.data!.orderId)).data?.paymentStatus,
    ).toBe('FAILED');
    expect(await query('SELECT * FROM test_email_outbox')).toHaveLength(0);
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
      10,
    );
  });

  it('publishes photos, numeric NGN and a verified seller with filtered pagination', async () => {
    const id = await listing();
    const result = await service.browse(buyer, {
      q: 'alpha',
      location: 'Lagos',
      inStock: 'true',
      page: 1,
      limit: 1,
    });
    expect(result.data).toMatchObject({
      total: 1,
      items: [
        {
          id,
          unitPriceNaira: 1250.25,
          availableQuantity: 10,
          seller: { verified: true },
          images: [
            {
              url: 'https://res.cloudinary.com/test/image.webp',
              alt: 'Medicine packaging',
            },
          ],
        },
      ],
    });
    expect(
      (await service.browse(buyer, { q: 'absent', page: 1, limit: 1 })).data,
    ).toMatchObject({ total: 0, items: [] });
    expect(
      (await service.browse(buyer, { page: 2, limit: 1 })).data,
    ).toMatchObject({ total: 1, items: [] });
  });
  it('retains 10 boxes from intake through listing at a price per box and refresh', async () => {
    const batchId = randomUUID();
    const inventoryRepo = {
      findOne: async ({ where }: { where: { id: string } }) => {
        const [row] = await query('SELECT * FROM inventory WHERE id=$1', [
          where.id,
        ]);
        return row
          ? {
              ...row,
              hospital: { id: row.hospital_id },
              medicine: { id: row.medicine_id },
            }
          : null;
      },
      manager: {
        transaction: (cb: (manager: EntityManager) => Promise<unknown>) =>
          Promise.resolve(
            pg.transaction((tx) => {
              const run = async (sql: string, args: unknown[] = []) =>
                (await tx.query(sql, args)).rows;
              const manager = {
                getRepository: (entity: unknown) => {
                  if (entity === Hospital)
                    return {
                      findOne: async () =>
                        (
                          await run(
                            'SELECT * FROM hospitals WHERE id=$1 FOR UPDATE',
                            [facility],
                          )
                        )[0],
                    };
                  if (entity === Medicine)
                    return {
                      createQueryBuilder: () => {
                        const clauses: string[] = [];
                        const params: Record<string, unknown> = {};
                        const qb: CatalogueQueryDouble = {
                          where: (sql: string, p: Record<string, unknown>) => {
                            clauses.push(sql);
                            Object.assign(params, p);
                            return qb;
                          },
                          andWhere: (
                            sql: string,
                            p: Record<string, unknown>,
                          ) => {
                            clauses.push(sql);
                            Object.assign(params, p);
                            return qb;
                          },
                          setLock: () => qb,
                          getOne: async () =>
                            (
                              await run(
                                'SELECT m.* FROM medicines m WHERE ' +
                                  clauses
                                    .join(' AND ')
                                    .replaceAll(':medicineId', '$1')
                                    .replaceAll(':facilityId', '$2'),
                                [params.medicineId, params.facilityId],
                              )
                            )[0],
                        };
                        return qb;
                      },
                    };
                  if (entity === AuditLog)
                    return { save: () => Promise.resolve({}) };
                  if (entity === Inventory)
                    return {
                      create: (row: Inventory) => row,
                      exists: () => Promise.resolve(false),
                      save: async (row: Inventory) => {
                        await run(
                          'INSERT INTO inventory(id,hospital_id,medicine_id,batch_number,expiry_date,quantity,selling_unit,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
                          [
                            batchId,
                            row.hospital.id,
                            row.medicine.id,
                            row.batch_number,
                            row.expiry_date,
                            row.quantity,
                            row.selling_unit,
                            row.status,
                          ],
                        );
                        return { ...row, id: batchId };
                      },
                    };
                  throw new Error('Unexpected entity');
                },
              };
              return Promise.resolve(cb(manager as unknown as EntityManager));
            }),
          ),
      },
    };
    const intake = new InventoryService(
      inventoryRepo as unknown as Repository<Inventory>,
      {} as Repository<Hospital>,
      {} as Repository<Medicine>,
      {
        assertManage: () =>
          Promise.resolve({
            hospital: { id: facility, name: 'Seller pharmacy' },
          }),
      } as unknown as StockAccessService,
    );
    const added = await intake.create(
      {
        medicineId: medicine,
        batchNumber: 'BOX-001',
        expiry: '2027-12-31',
        quantity: 10,
        unit: 'box',
        facilityId: facility,
      },
      seller,
    );
    expect(added.data).toMatchObject({ unit: 'box', quantity: 10 });
    // A mismatched listing unit must fail before uploading images.
    await expect(
      listing({ inventoryItemId: batchId, unit: 'vial' }),
    ).rejects.toMatchObject({ status: 422 });
    const listingId = await listing({
      inventoryItemId: batchId,
      unit: 'box',
      unitPriceNaira: '2500.00',
      availableQuantity: '10',
    });
    const refreshed = await intake.findOne(batchId, facility);
    expect(refreshed.data).toMatchObject({ unit: 'box', quantity: 10 });
    const browsed = await service.browse(buyer, new ListingQueryDto());
    expect(
      browsed.data?.items.find((row) => row.id === listingId),
    ).toMatchObject({
      unit: 'box',
      unitPriceNaira: 2500,
      availableQuantity: 10,
      batchNumber: 'BOX-001',
    });
    expect(
      await query(
        'SELECT unit,quantity,price_kobo FROM marketplace_listings WHERE id=$1',
        [listingId],
      ),
    ).toEqual([{ unit: 'box', quantity: 10, price_kobo: 250000 }]);

    return Promise.resolve();
  });
  it('soft-deletes catalogue medicines atomically, hides stock across refreshes and preserves payment/history traces', async () => {
    await query('UPDATE medicines SET catalog_facility_id=$1 WHERE id=$2', [
      facility,
      medicine,
    ]);
    const listingId = await listing();
    const paid = await checkout(listingId, 2);
    const paidReference = paid.data!.reference;
    // Settle one order before deletion; keep another reservation unpaid.
    await service.reconcile(paidReference);
    const pending = await checkout(listingId, 1, randomUUID());
    const pendingReference = pending.data!.reference;
    await query(
      "INSERT INTO transfer_requests(id,medicine_id,inventory_id,status) VALUES ($1,$2,$3,'PENDING_APPROVAL')",
      [randomUUID(), medicine, stock],
    );
    let failAudit = true;
    const db = {
      transaction: (cb: (manager: EntityManager) => Promise<unknown>) =>
        Promise.resolve(
          pg.transaction((tx) => {
            const run = async (sql: string, args: unknown[] = []) =>
              (await tx.query(sql, args)).rows;
            return Promise.resolve(
              cb({
                query: run,
                createQueryBuilder: () => transactionQueryBuilder(run),
                getRepository: (entity: unknown) => {
                  if (entity === Medicine)
                    return {
                      findOne: async ({ where }: { where: { id: string } }) =>
                        (
                          await run(
                            'SELECT * FROM medicines WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',
                            [where.id],
                          )
                        )[0],
                      softDelete: ({ id }: { id: string }) =>
                        Promise.resolve(
                          run(
                            'UPDATE medicines SET deleted_at=now() WHERE id=$1',
                            [id],
                          ),
                        ),
                    };
                  if (entity === Inventory)
                    return { exists: () => Promise.resolve(false) };
                  if (entity === AuditLog)
                    return {
                      save: (row: Pick<AuditLog, 'action' | 'description'>) => {
                        try {
                          if (failAudit) throw new Error('Audit unavailable');
                          return Promise.resolve(
                            run(
                              'INSERT INTO audit_logs(action,description) VALUES ($1,$2)',
                              [row.action, row.description],
                            ),
                          );
                        } catch (error) {
                          return Promise.reject(
                            error instanceof Error
                              ? error
                              : new Error(String(error)),
                          );
                        }
                      },
                    };
                  throw new Error('Unexpected entity');
                },
              } as unknown as EntityManager),
            );
          }),
        ),
    };
    const catalogue = new MedicineService(
      {} as Repository<Medicine>,
      db as unknown as DataSource,
      {
        catalogueActor: () => Promise.resolve({ facilityId: facility }),
      } as unknown as StockAccessService,
    );
    await expect(catalogue.remove(medicine, seller, 'test-ip')).rejects.toThrow(
      'Audit unavailable',
    );
    expect(
      (
        await query('SELECT deleted_at FROM medicines WHERE id=$1', [medicine])
      )[0].deleted_at,
    ).toBeNull();
    expect(
      (
        await query('SELECT status FROM marketplace_listings WHERE id=$1', [
          listingId,
        ])
      )[0].status,
    ).toBe('PUBLISHED');
    failAudit = false;
    const result = await catalogue.remove(medicine, seller, 'test-ip');
    expect(result.data).toMatchObject({
      medicine_active: false,
      affected: {
        batches: 1,
        listings: 1,
        reservations: 1,
        paidOrdersForReview: 1,
      },
    });
    expect(
      (
        await query('SELECT status,quantity FROM inventory WHERE id=$1', [
          stock,
        ])
      )[0],
    ).toEqual({ status: 'AVAILABLE', quantity: 8 });
    expect(
      (
        await query('SELECT status FROM marketplace_listings WHERE id=$1', [
          listingId,
        ])
      )[0].status,
    ).toBe('SUSPENDED');
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ total: 0, items: [] });
    // A fresh service/session reads persisted state, rather than cached flags.
    const readDb = {
      getRepository: (entity: unknown) => {
        if (entity === User)
          return {
            findOne: () =>
              Promise.resolve({
                id: seller,
                active: true,
                role: { id: 1, name: 'PHARMACIST' },
                verification_status: 'VERIFIED',
                hospital: { id: facility, status: 'ACTIVE' },
              }),
          };
        if (entity === VerificationApplication)
          return { findOne: () => Promise.resolve({ status: 'VERIFIED' }) };
        if (entity === RolePermission)
          return { findBy: () => Promise.resolve([]) };
        throw new Error('Unexpected repository');
      },
      transaction: (
        _level: string,
        cb: (manager: { query: typeof query }) => Promise<unknown>,
      ) => Promise.resolve(cb({ query })),
    };
    const refreshed = new OperationalReadsService(
      readDb as unknown as DataSource,
    );
    const q = { page: 1, limit: 100, withinDays: 60 };
    expect((await refreshed.list('inventory', seller, q)).data).toMatchObject({
      total: 0,
      items: [],
    });
    const history = await refreshed.list('inventory', seller, {
      ...q,
      includeDeletedMedicines: true,
    });
    expect(history.data?.items[0]).toMatchObject({
      medicine: {
        id: medicine,
        active: false,
        deleted_at: matchers.any(String),
      },
      medicine_deleted: true,
      medicine_active: false,
      qty: 8,
    });
    expect(
      (
        await query(
          'SELECT SUM(i.quantity)::int total FROM inventory i WHERE ' +
            activeInventory(),
        )
      )[0].total,
    ).toBeNull();
    expect(
      (
        await query(
          'SELECT reservation_state FROM marketplace_orders WHERE payment_reference=$1',
          [pendingReference],
        )
      )[0].reservation_state,
    ).toBe('RELEASED');
    expect(
      (
        await query(
          'SELECT payment_status,fulfillment_state FROM marketplace_orders WHERE payment_reference=$1',
          [paidReference],
        )
      )[0],
    ).toMatchObject({
      payment_status: 'PAID',
      fulfillment_state: 'PAYMENT_REVIEW_REQUIRED',
    });
    await expect(listing()).rejects.toMatchObject({ status: 409 });
    await expect(checkout(listingId, 1, randomUUID())).rejects.toMatchObject({
      status: 409,
    });
    await service.reconcile(pendingReference);
    expect(
      (
        await query(
          'SELECT payment_status FROM marketplace_orders WHERE payment_reference=$1',
          [pendingReference],
        )
      )[0].payment_status,
    ).toBe('PAID_REVIEW');
    expect(
      (await query('SELECT quantity FROM inventory WHERE id=$1', [stock]))[0]
        .quantity,
    ).toBe(8);
    expect(await query('SELECT * FROM marketplace_orders')).toHaveLength(2);
    expect(await query('SELECT * FROM transfer_requests')).toHaveLength(1);
    const audit: unknown = JSON.parse(
      String(
        (
          await query(
            "SELECT description FROM audit_logs WHERE action='MEDICINE_REMOVED'",
          )
        )[0].description,
      ),
    );
    expect(audit).toMatchObject({
      medicineId: medicine,
      physicalStockUnchanged: true,
      suspendedListingIds: [listingId],
      releasedReservationIds: matchers.any(Array),
    });
    // Database guards also reject scanner/alternate writes and transfer approval.
    await expect(
      query('UPDATE inventory SET quantity=quantity+1 WHERE id=$1', [stock]),
    ).rejects.toMatchObject({ constraint: 'medicine_active_required' });
    await expect(
      query("UPDATE transfer_requests SET status='APPROVED'"),
    ).rejects.toMatchObject({ constraint: 'medicine_active_required' });
    await query("UPDATE transfer_requests SET status='REJECTED'");
    expect(
      (await query('SELECT medicine_id,status FROM transfer_requests'))[0],
    ).toEqual({ medicine_id: medicine, status: 'REJECTED' });
    await expect(
      query(
        'INSERT INTO inventory(id,hospital_id,medicine_id,quantity) VALUES ($1,$2,$3,1)',
        [randomUUID(), facility, medicine],
      ),
    ).rejects.toMatchObject({ constraint: 'medicine_active_required' });

    return Promise.resolve();
  });
  it('rejects unauthorized seller, wrong facility, unreviewed units and unavailable batches before uploading', async () => {
    await expect(service.createListing(buyer, input, [])).rejects.toMatchObject(
      { status: 403 },
    );
    await query('UPDATE inventory SET hospital_id=$1 WHERE id=$2', [
      buyerFacility,
      stock,
    ]);
    await expect(listing()).rejects.toMatchObject({ status: 403 });
    await query(
      "UPDATE inventory SET hospital_id=$1,status='QUARANTINED' WHERE id=$2",
      [facility, stock],
    );
    await expect(listing()).rejects.toMatchObject({ status: 409 });
    await query(
      "UPDATE inventory SET status='AVAILABLE',selling_unit=NULL WHERE id=$1",
      [stock],
    );
    await expect(listing()).rejects.toMatchObject({ status: 422 });
    expect(images.upload).not.toHaveBeenCalled();
  });
  it('requires marketplace.list separately from stock access and immediately honors revocation', async () => {
    await query(
      "DELETE FROM role_permissions WHERE permission='marketplace.list'",
    );
    await query("INSERT INTO role_permissions VALUES (1,'inventory.manage')");
    await expect(listing()).rejects.toMatchObject({ status: 403 });
    await query("INSERT INTO role_permissions VALUES (1,'marketplace.list')");
    await listing();
    await query(
      "DELETE FROM role_permissions WHERE permission='marketplace.list'",
    );
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ total: 0 });
  });
  it('does not confer seller eligibility or foreign stock ownership on a network admin granted listing permission', async () => {
    await query("UPDATE roles SET name='ADMIN' WHERE id=2");
    await query(
      "INSERT INTO role_permissions VALUES (2,'admin.access'),(2,'marketplace.list')",
    );
    await expect(service.createListing(buyer, input, [])).rejects.toMatchObject(
      { status: 403 },
    );
    await query("UPDATE users SET account_type='PHARMACY_STORE' WHERE id=$1", [
      buyer,
    ]);
    await expect(service.createListing(buyer, input, [])).rejects.toMatchObject(
      { status: 403 },
    );
    expect(images.upload).not.toHaveBeenCalled();
  });
  it('requires the exact approved requirement and preserves its text through listing refresh', async () => {
    const approved =
      '  Refrigerate at 2?8?C.\nProtect from light; do not freeze.  ';
    await query('UPDATE medicines SET storage_temperature=$1 WHERE id=$2', [
      approved,
      medicine,
    ]);
    await expect(listing({ storage: approved.trim() })).rejects.toMatchObject({
      status: 422,
    });
    const listingId = await listing({ storage: approved });
    expect(
      (
        await query('SELECT storage FROM marketplace_listings WHERE id=$1', [
          listingId,
        ])
      )[0].storage,
    ).toBe(approved);
    const refreshed = await service.browse(buyer, new ListingQueryDto());
    expect(
      refreshed.data?.items.find((row) => row.id === listingId)?.storage,
    ).toBe(approved);
  });
  it.each([null, '', '   '])(
    'rejects a missing or blank approved requirement (%j) with an actionable error',
    async (requirement) => {
      await query('UPDATE medicines SET storage_temperature=$1 WHERE id=$2', [
        requirement,
        medicine,
      ]);
      await expect(listing()).rejects.toMatchObject({
        status: 422,
        response: {
          message: matchers.stringContaining('authorized catalogue manager'),
        },
      });
      expect(images.upload).not.toHaveBeenCalled();
    },
  );
  it('rejects incorrect storage, expiry, excess quantity and duplicate batch listings', async () => {
    await expect(
      listing({ storage: 'room temperature' }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(listing({ availableQuantity: '11' })).rejects.toMatchObject({
      status: 409,
    });
    await query('UPDATE inventory SET expiry_date=CURRENT_DATE WHERE id=$1', [
      stock,
    ]);
    await expect(listing()).rejects.toMatchObject({ status: 409 });
    await query(
      'UPDATE inventory SET expiry_date=CURRENT_DATE+365 WHERE id=$1',
      [stock],
    );
    await listing();
    await expect(listing()).rejects.toMatchObject({ status: 409 });
  });
  it('rolls back listings and cleans up uploaded objects after persistence failure', async () => {
    images.upload.mockResolvedValueOnce([
      {
        id: randomUUID(),
        storageKey: 'missing',
        url: 'https://cdn.test/image',
        alt: 'Photo',
        position: 0,
        contentType: 'image/webp',
        byteSize: 1,
      },
    ]);
    await expect(listing()).rejects.toThrow();
    expect(await query('SELECT id FROM marketplace_listings')).toHaveLength(0);
    expect(images.cleanup).toHaveBeenCalledWith(['missing']);
  });
  it('hides suspended sellers and rejects unverified buyers', async () => {
    await listing();
    await query("UPDATE hospitals SET status='SUSPENDED' WHERE id=$1", [
      facility,
    ]);
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ total: 0 });
    await query(
      "UPDATE verification_applications SET status='REJECTED' WHERE user_id=$1",
      [buyer],
    );
    await expect(
      service.browse(buyer, new ListingQueryDto()),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('replays concurrent checkout keys once and rejects payload conflicts without overselling', async () => {
    const id = await listing();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      checkout(id, 7, key),
      checkout(id, 7, key),
    ]);
    expect(a).toEqual(b);
    expect(paystack.initialize).toHaveBeenCalledTimes(1);
    expect(
      await query(
        "SELECT (expires_at - created_at = interval '5 minutes') AS five_minute_hold FROM marketplace_orders",
      ),
    ).toEqual([{ five_minute_hold: true }]);
    await expect(checkout(id, 8, key)).rejects.toMatchObject({ status: 409 });
    await expect(checkout(id, 4)).rejects.toMatchObject({ status: 409 });
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ items: [{ availableQuantity: 3 }] });
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
      10,
    );
  });
  it('uses the current server price and exact integer kobo', async () => {
    const id = await listing();
    await query(
      'UPDATE marketplace_listings SET price_kobo=12345 WHERE id=$1',
      [id],
    );
    const result = await checkout(id, 3);
    expect(result.data).toMatchObject({ totalNaira: 370.35 });
    expect(paystack.initialize).toHaveBeenCalledWith(
      'buyer@example.test',
      37035,
      matchers.any(String),
      matchers.stringMatching(/^OB-/),
    );
  });
  it('moves the prescription to partial and full delivery from linked orders and backfills existing deliveries', async () => {
    await query(
      "INSERT INTO prescriptions(id,prescriber_id,pharmacy_facility_id,drug_id,qty,auth_status,order_stage) VALUES ($1,$2,$3,$4,3,'Approved','Waiting')",
      [prescription, buyer, buyerFacility, medicine],
    );
    await admin();
    const listingId = await listing();
    const first = (
      await checkout(listingId, 1, randomUUID(), {
        prescriptionId: prescription,
      })
    ).data!;
    const second = (
      await checkout(listingId, 2, randomUUID(), {
        prescriptionId: prescription,
      })
    ).data!;
    const current = async () =>
      (
        await query(
          'SELECT order_stage,auth_status,version FROM prescriptions WHERE id=$1',
          [prescription],
        )
      )[0];
    const deliver = async (purchase: typeof first) => {
      await service.reconcile(purchase.reference);
      const initial = (await orders.detail(other, purchase.orderId, true))
        .data!;
      const processing = await orders.fulfill(
        other,
        purchase.orderId,
        {
          status: 'PROCESSING',
          note: 'Preparing order',
          expectedVersion: initial.version,
        },
        '127.0.0.1',
      );
      const shipped = await orders.fulfill(
        other,
        purchase.orderId,
        {
          status: 'SHIPPED',
          note: 'Order shipped',
          carrier: 'Carrier',
          trackingNumber: 'TRACK-1',
          expectedVersion: processing.data!.version,
        },
        '127.0.0.1',
      );
      return orders.fulfill(
        other,
        purchase.orderId,
        {
          status: 'DELIVERED',
          note: 'Order delivered',
          expectedVersion: shipped.data!.version,
        },
        '127.0.0.1',
      );
    };
    expect(await current()).toEqual({
      order_stage: 'Waiting',
      auth_status: 'Approved',
      version: 1,
    });
    await deliver(first);
    expect(await current()).toEqual({
      order_stage: 'Partially delivered',
      auth_status: 'Approved',
      version: 2,
    });
    await deliver(second);
    expect(await current()).toEqual({
      order_stage: 'Delivered',
      auth_status: 'Approved',
      version: 3,
    });

    await query("UPDATE prescriptions SET order_stage='Waiting' WHERE id=$1", [
      prescription,
    ]);
    const migration = readFileSync(
      resolve(process.cwd(), 'database/marketplace-prescription-delivery.sql'),
      'utf8',
    );
    await pg.exec(migration);
    const reconciled = {
      order_stage: 'Delivered',
      auth_status: 'Approved',
      version: 5,
    };
    expect(await current()).toEqual(reconciled);
    await pg.exec(migration);
    expect(await current()).toEqual(reconciled);
  });
  it('shares only the selected prescription with both credentials and rotates or revokes access', async () => {
    const id = await listing();
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ items: [{ id, medicineId: medicine }] });
    await query(
      "INSERT INTO prescriptions(id,prescriber_id,pharmacy_facility_id,drug_id,qty,auth_status,order_stage,patient_ref,description) VALUES ($1,$2,$3,$4,3,'Approved','Waiting','CARE-42','Saved directions')",
      [prescription, buyer, buyerFacility, medicine],
    );
    const order = await checkout(id, 2, randomUUID(), {
      prescriptionId: prescription,
    });
    const reference = order.data!.invoiceReference;
    await expect(
      service.createPatientLink(reference, other),
    ).rejects.toMatchObject({ status: 404 });
    const linkPath = '/api/marketplace/invoices/' + reference + '/patient-link';
    await request(app.getHttpServer()).post(linkPath).send({}).expect(401);
    const issued = await request(app.getHttpServer())
      .post(linkPath)
      .auth(token(buyer), { type: 'bearer' })
      .send({})
      .expect(201);
    expect(issued.headers['cache-control']).toBe('private, no-store');
    const link = issued.body as { token: string; code: string };
    await request(app.getHttpServer())
      .post('/api/marketplace/patient-checkout')
      .send({ token: link.token })
      .expect(404);
    await expect(
      service.patientInvoice(link.token, '0000000000000000'),
    ).rejects.toMatchObject({ status: 404 });
    paystack.verify.mockResolvedValueOnce({
      status: 'pending',
      reference: order.data!.reference,
      currency: 'NGN',
      amount: 200000,
    });
    const patientView = await service.patientInvoice(
      link.token,
      link.code.toLowerCase(),
    );
    expect(patientView).toMatchObject({
      prescription: {
        patient_ref: 'CARE-42',
        description: 'Saved directions',
        qty: 3,
      },
      payment: {
        status: 'AWAITING_PAYMENT',
        authorizationUrl: order.data!.authorizationUrl,
      },
    });
    expect(patientView.prescription).not.toHaveProperty('id');
    expect(patientView.payment).not.toHaveProperty('buyer_id');
    const replacement = await service.createPatientLink(reference, buyer);
    await expect(
      service.patientInvoice(link.token, link.code),
    ).rejects.toMatchObject({ status: 404 });
    await service.revokePatientLink(reference, other);
    await expect(
      service.patientInvoice(replacement.token, replacement.code),
    ).resolves.toHaveProperty('payment.status', 'PAID');
    await service.revokePatientLink(reference, buyer);
    await expect(
      service.patientInvoice(replacement.token, replacement.code),
    ).rejects.toMatchObject({ status: 404 });
    const expiring = await service.createPatientLink(reference, buyer);
    await query(
      "UPDATE marketplace_patient_links SET expires_at=now()-interval '1 second'",
    );
    await expect(
      service.patientInvoice(expiring.token, expiring.code),
    ).rejects.toMatchObject({ status: 404 });
  });
  it.each(['Approved', 'Cleared'])(
    'enforces prescription access, matching medicine, approval (%s), and remaining quantities',
    async (approval) => {
      await query(
        'UPDATE medicines SET prescription_required=true WHERE id=$1',
        [medicine],
      );
      const id = await listing();
      await expect(checkout(id)).rejects.toMatchObject({ status: 422 });
      await query(
        "INSERT INTO prescriptions VALUES ($1,$2,$3,$4,3,'Pending','Waiting')",
        [prescription, buyer, buyerFacility, medicine],
      );
      await expect(
        checkout(id, 2, randomUUID(), { prescriptionId: prescription }),
      ).rejects.toMatchObject({ status: 422 });
      expect(paystack.initialize).not.toHaveBeenCalled();
      await query('UPDATE prescriptions SET auth_status=$2 WHERE id=$1', [
        prescription,
        approval,
      ]);
      const earlier = await checkout(id, 2, randomUUID(), {
        prescriptionId: prescription,
      });
      const later = await checkout(id, 2, randomUUID(), {
        prescriptionId: prescription,
      });
      await expect(
        checkout(id, 4, randomUUID(), { prescriptionId: prescription }),
      ).rejects.toMatchObject({ status: 422 });
      await expect(service.reconcile(earlier.data!.reference)).resolves.toEqual(
        {
          status: 'PAID',
        },
      );
      await expect(
        checkout(id, 2, randomUUID(), { prescriptionId: prescription }),
      ).rejects.toMatchObject({
        status: 422,
        response: {
          code: 'PRESCRIPTION_QUANTITY_UNAVAILABLE',
          message: 'You can order up to 1 unit on this prescription.',
        },
      });
      await expect(service.reconcile(later.data!.reference)).resolves.toEqual({
        status: 'PAID_REVIEW',
      });
      expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
        8,
      );
      await expect(
        checkout(id, 1, randomUUID(), { prescriptionId: prescription }),
      ).rejects.toMatchObject({
        status: 422,
        response: {
          code: 'PRESCRIPTION_QUANTITY_UNAVAILABLE',
          message: matchers.stringContaining('Review its balance'),
        },
      });
    },
  );
  it('keeps one reservation and reference after an initialization timeout', async () => {
    const id = await listing();
    const key = randomUUID();
    paystack.initialize.mockRejectedValueOnce(new Error('timeout'));
    await expect(checkout(id, 2, key)).rejects.toThrow('timeout');
    const [order] = await query('SELECT * FROM marketplace_orders');
    expect(order.payment_status).toBe('INITIALIZATION_UNKNOWN');
    await checkout(id, 2, key);
    expect(await query('SELECT id FROM marketplace_orders')).toHaveLength(1);
    const initializationCalls = paystack.initialize.mock.calls as unknown[][];
    expect(initializationCalls[0][2]).toBe(initializationCalls[1][2]);
  });
  it('consumes stock once across webhook and invoice races and protects invoice access', async () => {
    const result = await checkout(await listing());
    const data = result.data!;
    await expect(service.invoice(data.invoiceReference)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      service.invoice(data.invoiceReference, other),
    ).rejects.toMatchObject({ status: 403 });
    await Promise.all([
      service.reconcile(data.reference),
      service.reconcile(data.reference),
      service.invoice(data.invoiceReference, buyer),
    ]);
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(8);
    expect(await service.invoice(data.invoiceReference, buyer)).toMatchObject({
      status: 'PAID',
      isDemo: false,
      totalNaira: 2500.5,
      fulfillmentState: 'AWAITING_CLINICAL_RELEASE',
    });
  });
  it.each(['amount', 'currency', 'reference'])(
    'rejects mismatched payment %s without consuming stock',
    async (field) => {
      const result = await checkout(await listing());
      const data = result.data!;
      paystack.verify.mockResolvedValue({
        status: 'success',
        amount: 250050,
        currency: 'NGN',
        reference: data.reference,
        [field]: field === 'amount' ? 1 : 'wrong',
      });
      await expect(service.reconcile(data.reference)).rejects.toMatchObject({
        status: 409,
      });
      expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
        10,
      );
    },
  );
  it('prevents late payment from consuming expired stock', async () => {
    const id = await listing();
    const first = (await checkout(id, 10)).data!;
    await query(
      "UPDATE marketplace_orders SET expires_at=now()-interval '1 minute'",
    );
    await checkout(id, 10);
    await service.reconcile(first.reference);
    expect(
      (
        await query(
          'SELECT payment_status FROM marketplace_orders WHERE payment_reference=$1',
          [first.reference],
        )
      )[0].payment_status,
    ).toBe('PAID_REVIEW');
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
      10,
    );
  });
  it('does not consume quarantined stock after payment', async () => {
    const data = (await checkout(await listing())).data!;
    await query("UPDATE inventory SET status='QUARANTINED' WHERE id=$1", [
      stock,
    ]);
    await service.reconcile(data.reference);
    expect(
      (await query('SELECT payment_status FROM marketplace_orders'))[0]
        .payment_status,
    ).toBe('PAID_REVIEW');
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(
      10,
    );
  });
  it('protects reservations and batch identity from legacy inventory mutations', async () => {
    await checkout(await listing(), 7);
    await expect(
      query('UPDATE inventory SET quantity=6 WHERE id=$1', [stock]),
    ).rejects.toThrow('reserved');
    await expect(
      query("UPDATE inventory SET selling_unit='pack' WHERE id=$1", [stock]),
    ).rejects.toThrow('identity');
    await query('UPDATE inventory SET quantity=8 WHERE id=$1', [stock]);
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ items: [{ availableQuantity: 1 }] });
  });

  it('allows only one of two different checkout keys to reserve the last stock', async () => {
    const id = await listing();
    const results = await Promise.allSettled([
      checkout(id, 7),
      checkout(id, 7),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await query('SELECT id FROM marketplace_orders')).toHaveLength(1);
  });

  it('releases verified failed payments and exposes the stored failure in invoice reads', async () => {
    const data = (await checkout(await listing(), 10)).data!;
    paystack.verify.mockResolvedValue({
      status: 'failed',
      amount: 1250250,
      currency: 'NGN',
      reference: data.reference,
    });
    await service.reconcile(data.reference);
    expect(
      (await query('SELECT reservation_state FROM marketplace_orders'))[0]
        .reservation_state,
    ).toBe('RELEASED');
    expect(
      (await service.browse(buyer, new ListingQueryDto())).data,
    ).toMatchObject({ items: [{ availableQuantity: 10 }] });
    expect(await service.invoice(data.invoiceReference, buyer)).toMatchObject({
      status: 'PAYMENT_FAILED',
      paystackUrl: null,
    });
  });

  it('defaults to Flutterwave and routes invoices and duplicate webhooks through verified payment', async () => {
    flutterwave.initialize.mockResolvedValue(
      'https://checkout.flutterwave.com/v3/hosted/pay/test',
    );
    const id = await listing();
    const key = randomUUID();
    const result = await service.checkout(buyer, key, {
      listingId: id,
      quantity: 2,
    });
    const data = result.data!;
    expect(data.paymentProvider).toBe('FLUTTERWAVE');
    expect(paystack.initialize).not.toHaveBeenCalled();
    expect(flutterwave.initialize).toHaveBeenCalledWith(
      'buyer@example.test',
      250050,
      data.reference,
      data.invoiceReference,
    );
    await expect(checkout(id, 2, key)).rejects.toMatchObject({ status: 409 });
    await expect(
      checkout(id, 2, key, { paymentProvider: 'FLUTTERWAVE' }),
    ).resolves.toEqual(result);
    expect(flutterwave.initialize).toHaveBeenCalledTimes(1);
    flutterwave.verify.mockResolvedValue({
      status: 'success',
      amount: 250050,
      currency: 'NGN',
      reference: data.reference,
    });
    await service.webhook(Buffer.from('{}'), 'mock', {
      event: 'charge.success',
      data: { reference: data.reference },
    });
    expect(flutterwave.verify).not.toHaveBeenCalled();
    const event = {
      event: 'charge.completed',
      data: { tx_ref: data.reference },
    };
    await service.flutterwaveWebhook('mock', event);
    await service.flutterwaveWebhook('mock', event);
    expect(
      (
        (await query('SELECT quantity FROM inventory')) as {
          quantity: number;
        }[]
      )[0].quantity,
    ).toBe(8);
    expect(await service.invoice(data.invoiceReference, buyer)).toMatchObject({
      status: 'PAID',
      paymentProvider: 'FLUTTERWAVE',
      paystackUrl: null,
      authorizationUrl: null,
    });
  });

  it('replays a Paystack checkout with an omitted provider using the original gateway', async () => {
    const id = await listing();
    const key = randomUUID();
    const original = await checkout(id, 2, key);
    expect(original.data?.paymentProvider).toBe('PAYSTACK');

    await expect(
      service.checkout(buyer, key, { listingId: id, quantity: 2 }),
    ).resolves.toEqual(original);
    expect(paystack.initialize).toHaveBeenCalledTimes(1);
    expect(flutterwave.assertConfigured).not.toHaveBeenCalled();
  });

  it('rejects Flutterwave amount mismatches and retains stock', async () => {
    flutterwave.initialize.mockResolvedValue(
      'https://checkout.flutterwave.com/v3/hosted/pay/test',
    );
    const data = (
      await checkout(await listing(), 2, randomUUID(), {
        paymentProvider: 'FLUTTERWAVE',
      })
    ).data!;
    flutterwave.verify.mockResolvedValue({
      status: 'success',
      amount: 1,
      currency: 'NGN',
      reference: data.reference,
    });
    await expect(service.reconcile(data.reference)).rejects.toMatchObject({
      status: 409,
    });
    expect(
      (
        (await query('SELECT quantity FROM inventory')) as {
          quantity: number;
        }[]
      )[0].quantity,
    ).toBe(10);
  });

  it('replays webhook deliveries idempotently', async () => {
    const data = (await checkout(await listing())).data!;
    const event = {
      event: 'charge.success',
      data: { reference: data.reference },
    };
    await service.webhook(Buffer.from('{}'), 'mock-signature', event);
    await service.webhook(Buffer.from('{}'), 'mock-signature', event);
    expect((await query('SELECT quantity FROM inventory'))[0].quantity).toBe(8);
  });

  it('filters and sorts before pagination across multiple batches', async () => {
    const first = await listing();
    const secondStock = randomUUID();
    const thirdStock = randomUUID();
    await query(
      `INSERT INTO inventory(id,hospital_id,medicine_id,batch_number,expiry_date,quantity,status,selling_unit)
      VALUES ($1,$3,$4,'LOT-2',CURRENT_DATE+400,10,'AVAILABLE','vial'),($2,$3,$4,'LOT-3',CURRENT_DATE+300,10,'AVAILABLE','vial')`,
      [secondStock, thirdStock, facility, medicine],
    );
    const second = await listing({
      inventoryItemId: secondStock,
      unitPriceNaira: '500.00',
    });
    await listing({
      inventoryItemId: thirdStock,
      category: 'Other',
      unitPriceNaira: '1',
    });
    expect(
      (
        await service.browse(buyer, {
          page: 1,
          limit: 1,
          category: 'Biologics',
          sort: 'price_asc',
        })
      ).data,
    ).toMatchObject({ total: 2, items: [{ id: second }] });
    expect(
      (
        await service.browse(buyer, {
          page: 2,
          limit: 1,
          category: 'Biologics',
          sort: 'price_asc',
        })
      ).data,
    ).toMatchObject({ total: 2, items: [{ id: first }] });
  });
  it('persists and searches an explicit category outside the former database enum', async () => {
    const listingId = await listing({ category: '  Radiopharmaceuticals  ' });
    expect(
      (
        await query('SELECT category FROM marketplace_listings WHERE id=$1', [
          listingId,
        ])
      )[0].category,
    ).toBe('Radiopharmaceuticals');
    expect(
      (
        await service.browse(buyer, {
          page: 1,
          limit: 12,
          category: 'Radiopharmaceuticals',
        })
      ).data,
    ).toMatchObject({ total: 1, items: [{ id: listingId }] });
    expect(
      (
        await service.browse(buyer, {
          page: 1,
          limit: 12,
          category: 'Different category',
        })
      ).data,
    ).toMatchObject({ total: 0, items: [] });
    await expect(listing({ category: ' ' })).rejects.toThrow('category');
  });
  it('rejects withdrawn managed categories before upload and on search', async () => {
    await query("UPDATE form_options SET active=false WHERE value='Biologics'");
    await expect(listing()).rejects.toMatchObject({ status: 422 });
    expect(images.upload).not.toHaveBeenCalled();
    await expect(
      service.browse(buyer, { page: 1, limit: 12, category: 'Biologics' }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('price conversion', () => {
  it.each([
    ['0.01', 1],
    ['1250.25', 125025],
    ['10.1', 1010],
  ])('converts %s to integer kobo', (input, expected) => {
    expect(priceToKobo(input)).toBe(expected);
  });
  it.each(['0', '-1', '1.001', 'NaN', '1e4', '01.00'])('rejects %s', (input) =>
    expect(() => priceToKobo(input)).toThrow(),
  );
});

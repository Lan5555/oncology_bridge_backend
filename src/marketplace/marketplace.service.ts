import { FlutterwaveService } from './flutterwave.service';
import { SELLING_UNITS } from '../inventory/selling-unit';
import { OrderTrackingService } from '../orders/order-tracking.service';
import { listingExists } from './listing-exists';
import { PRESCRIPTION_UNITS_USED } from '../prescriptions/prescription-balance';
import {
  ForbiddenException,
  NotFoundException,
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  ActorRow,
  BatchRow,
  ListingRow,
  OrderRow,
  PrescriptionRow,
} from './marketplace.rows';
import { EncryptionService } from '../encryption/encryption.service';
import { ResponseHelper } from '../helpers/response-helper';
import {
  CheckoutDto,
  CreateListingDto,
  ListingQueryDto,
  UpdateListingDto,
} from './marketplace.dto';
import {
  CloudinaryImagesService,
  ListingImage,
  ListingUpload,
} from './cloudinary-images.service';
import { PaystackService, VerifiedPayment } from './paystack.service';
import { MARKETPLACE_LIST_PERMISSION } from '../role/permission-keys';
import { businessLabel } from '../helpers/business-values';
import { managedValue } from '../form_options/form-options.service';

const VERIFIED = `(SELECT v.status FROM verification_applications v WHERE v.user_id=u.id ORDER BY v.submitted_at DESC,v.id DESC LIMIT 1)='VERIFIED'`;
const SELLER = `h.status='ACTIVE' AND h.deleted_at IS NULL AND u.active=true AND u.verification_status='VERIFIED'
 AND u.hospital_id=h.id AND u.account_type='PHARMACY_STORE' AND ${VERIFIED}
 AND EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id=u.role_id AND rp.permission='${MARKETPLACE_LIST_PERMISSION}')`;
const FROM_LISTING = `FROM marketplace_listings l JOIN inventory i ON i.id=l.inventory_item_id
 JOIN medicines m ON m.id=i.medicine_id JOIN hospitals h ON h.id=l.facility_id JOIN users u ON u.id=l.creator_id`;
const ELIGIBLE = `${SELLER} AND l.status='PUBLISHED' AND i.hospital_id=h.id AND i.status='AVAILABLE'
 AND i.expiry_date > CURRENT_DATE AND m.deleted_at IS NULL AND i.selling_unit=l.unit`;
const BALANCE = `LEFT JOIN LATERAL (SELECT
 COALESCE(sum(o.quantity) FILTER (WHERE o.reservation_state='RESERVED' AND o.expires_at>now()),0)::int reserved,
 COALESCE(sum(o.quantity) FILTER (WHERE o.reservation_state='CONSUMED'),0)::int consumed
 FROM marketplace_orders o WHERE o.inventory_item_id=i.id) b ON true`;
const AVAILABLE =
  'GREATEST(0,LEAST(i.quantity-b.reserved,l.quantity-b.consumed-b.reserved))';

type SellerListingRow = ListingRow & {
  status: string;
  stock_quantity: number;
  reserved: number;
  consumed: number;
  stock_eligible: boolean;
};

const SELLER_LISTING_FIELDS = `l.*,m.generic_name,m.brand_name,m.strength,m.prescription_required clinical_rx,
 i.batch_number,to_char(i.expiry_date,'YYYY-MM-DD') expires_on,i.quantity stock_quantity,
 b.reserved,b.consumed,${AVAILABLE} available,
 (i.status='AVAILABLE' AND i.expiry_date>CURRENT_DATE AND m.deleted_at IS NULL AND i.selling_unit=l.unit) stock_eligible,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'url',p.url,'alt',p.alt) ORDER BY p.position)
 FROM marketplace_listing_images p WHERE p.listing_id=l.id),'[]'::jsonb) images`;

function listingRevision(row: SellerListingRow): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        row.category,
        row.price_kobo,
        row.quantity,
        row.description,
        row.storage,
        row.prescription_required,
        row.clinical_rx,
        row.status,
        row.images.map((photo) => photo.id),
      ]),
    )
    .digest('hex');
}

export function priceToKobo(value: string): number {
  if (!/^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/.test(value))
    throw new HttpException(
      {
        message: 'Enter a positive price with at most two decimal places.',
        code: 'INVALID_LISTING',
      },
      422,
    );
  const [whole, fraction = ''] = value.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 9000000000000)
    throw new HttpException(
      {
        message: 'Price is outside the supported range.',
        code: 'INVALID_LISTING',
      },
      422,
    );
  return amount;
}

@Injectable()
export class MarketplaceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketplaceService.name);
  private timer?: NodeJS.Timeout;
  private working = false;
  constructor(
    private readonly db: DataSource,
    private readonly images: CloudinaryImagesService,
    private readonly paystack: PaystackService,
    private readonly encryption: EncryptionService,
    private readonly config: ConfigService,
    private readonly tracking: OrderTrackingService,
    private readonly flutterwave: FlutterwaveService,
  ) {}

  onModuleInit() {
    // Database-backed work is safe across multiple replicas; external operations use stable IDs.
    this.timer = setInterval(() => {
      void this.maintenance();
    }, 30000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private fail(status: number, code: string, message: string): never {
    throw new HttpException({ message, code }, status);
  }
  private async lock(manager: EntityManager) {
    await manager.query(
      "SELECT pg_advisory_xact_lock(hashtext('oncology-marketplace-stock'))",
    );
  }
  private async actor(manager: EntityManager, id: string, listing = false) {
    const [user] = await manager.query<ActorRow[]>(
      `SELECT u.*,r.name role_name,h.name facility_name,h.status facility_status,h.deleted_at facility_deleted,
      ${VERIFIED} verified_record,
      EXISTS(SELECT 1 FROM role_permissions rp WHERE rp.role_id=u.role_id AND rp.permission='${MARKETPLACE_LIST_PERMISSION}') can_list
      FROM users u JOIN roles r ON r.id=u.role_id JOIN hospitals h ON h.id=u.hospital_id WHERE u.id=$1`,
      [id],
    );
    if (
      !user?.active ||
      user.verification_status !== 'VERIFIED' ||
      !user.verified_record
    )
      this.fail(
        403,
        'NOT_VERIFIED',
        'An active account with approved licence verification is required.',
      );
    if (user.facility_status !== 'ACTIVE' || user.facility_deleted)
      this.fail(403, 'FACILITY_FORBIDDEN', 'An active facility is required.');
    const account = (user.account_type || user.role_name).trim().toUpperCase();
    if (
      !['DOCTOR', 'PHARMACIST', 'PHARMACY_STORE'].includes(account) ||
      (listing && (account !== 'PHARMACY_STORE' || !user.can_list))
    )
      this.fail(
        403,
        'FACILITY_FORBIDDEN',
        listing
          ? 'Your account does not have permission to list facility stock.'
          : 'Your account cannot use the medicine marketplace.',
      );
    return user;
  }

  async browse(actorId: string, query: ListingQueryDto) {
    await this.actor(this.db.manager, actorId);
    if (query.category?.trim())
      await managedValue(this.db.manager, 'marketplace', query.category);
    const values: unknown[] = [];
    const add = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    const where = [ELIGIBLE];
    if (query.q) {
      const p = add(`%${query.q}%`);
      where.push(`(m.generic_name ILIKE ${p} OR m.brand_name ILIKE ${p})`);
    }
    if (query.location) {
      const p = add(`%${query.location}%`);
      where.push(`(h.city ILIKE ${p} OR h.name ILIKE ${p})`);
    }
    if (query.category?.trim())
      where.push(
        `LOWER(l.category)=LOWER(${add(businessLabel(query.category, 'category', 100))})`,
      );
    if (query.inStock === 'true') where.push(`${AVAILABLE}>0`);
    const base = `${FROM_LISTING} ${BALANCE} WHERE ${where.join(' AND ')}`;
    const sorts = {
      newest: 'l.created_at DESC',
      price_asc: 'l.price_kobo ASC',
      price_desc: 'l.price_kobo DESC',
      expiry_asc: 'i.expiry_date ASC',
    };
    // A repeatable read keeps total and page consistent while checkout traffic changes stock.
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const [count] = await manager.query<{ total: number }[]>(
        `SELECT count(*)::int total ${base}`,
        values,
      );
      const rows = await manager.query<ListingRow[]>(
        `SELECT l.*,i.medicine_id,m.generic_name,m.brand_name,m.strength,m.prescription_required clinical_rx,
        i.batch_number,to_char(i.expiry_date,'YYYY-MM-DD') expires_on,h.name seller_name,h.city,
        ${AVAILABLE} available,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'url',p.url,'alt',p.alt) ORDER BY p.position)
          FROM marketplace_listing_images p WHERE p.listing_id=l.id),'[]'::jsonb) images
        ${base} ORDER BY ${sorts[query.sort ?? 'newest']},l.id ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [
          ...values,
          query.limit ?? 12,
          ((query.page ?? 1) - 1) * (query.limit ?? 12),
        ],
      );
      return ResponseHelper.Success('', {
        items: rows.map((r: ListingRow) => ({
          id: r.id,
          inventoryItemId: r.inventory_item_id,
          medicineId: r.medicine_id,
          name: r.generic_name,
          brand: r.brand_name ?? '',
          strength: r.strength ?? '',
          category: r.category,
          description: r.description ?? '',
          unit: r.unit,
          unitPriceNaira: Number(r.price_kobo) / 100,
          availableQuantity: Number(r.available),
          batchNumber: r.batch_number,
          expiresOn: r.expires_on,
          storage: r.storage ?? '',
          prescriptionRequired: r.prescription_required || r.clinical_rx,
          images: r.images,
          seller: {
            id: r.facility_id,
            name: r.seller_name,
            city: r.city,
            verified: true,
          },
        })),
        total: count.total,
        page: query.page ?? 1,
        limit: query.limit ?? 12,
      });
    });
  }

  async sellerListings(actorId: string, query: ListingQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 12;
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const actor = await this.actor(manager, actorId, true);
      const [count] = await manager.query<{ total: number }[]>(
        'SELECT count(*)::int total FROM marketplace_listings WHERE facility_id=$1',
        [actor.hospital_id],
      );
      const rows = await manager.query<SellerListingRow[]>(
        `SELECT ${SELLER_LISTING_FIELDS} ${FROM_LISTING} ${BALANCE}
          WHERE l.facility_id=$1 AND i.hospital_id=l.facility_id
          ORDER BY l.created_at DESC,l.id LIMIT $2 OFFSET $3`,
        [actor.hospital_id, limit, (page - 1) * limit],
      );
      return ResponseHelper.Success('Listings loaded.', {
        items: rows.map((row) => ({
          id: row.id,
          inventoryItemId: row.inventory_item_id,
          name: [row.generic_name, row.brand_name, row.strength]
            .filter(Boolean)
            .join(' ? '),
          batchNumber: row.batch_number,
          expiresOn: row.expires_on,
          category: row.category,
          description: row.description,
          unit: row.unit,
          storage: row.storage,
          prescriptionRequired: row.prescription_required || row.clinical_rx,
          clinicalPrescriptionRequired: row.clinical_rx,
          unitPriceNaira: Number(row.price_kobo) / 100,
          availableQuantity: Number(row.available),
          maxAvailableQuantity: Math.max(0, row.stock_quantity - row.reserved),
          status: row.status,
          canEdit: row.status === 'PUBLISHED' && row.stock_eligible,
          revision: listingRevision(row),
          images: row.images,
        })),
        page,
        limit,
        total: count.total,
      });
    });
  }

  private async editableListing(
    manager: EntityManager,
    actorId: string,
    listingId: string,
    dto: UpdateListingDto,
    category: string,
  ) {
    await this.lock(manager);
    const actor = await this.actor(manager, actorId, true);
    const [row] = await manager.query<SellerListingRow[]>(
      `SELECT ${SELLER_LISTING_FIELDS} ${FROM_LISTING} ${BALANCE}
      WHERE l.id=$1 AND l.facility_id=$2 AND i.hospital_id=l.facility_id FOR UPDATE OF i,l`,
      [listingId, actor.hospital_id],
    );
    if (!row)
      this.fail(
        404,
        'LISTING_NOT_FOUND',
        'Listing not found at your facility.',
      );
    if (row.status !== 'PUBLISHED' || !row.stock_eligible)
      this.fail(
        409,
        'STOCK_UNAVAILABLE',
        'This listing or its batch is no longer eligible for editing.',
      );
    if (listingRevision(row) !== dto.revision)
      this.fail(
        409,
        'LISTING_CHANGED',
        'This listing changed. Reopen it to see the latest details before saving.',
      );
    if (category !== row.category)
      await managedValue(manager, 'marketplace', category);
    const available =
      dto.availableQuantity === undefined
        ? undefined
        : Number(dto.availableQuantity);
    if (
      available !== undefined &&
      (!Number.isSafeInteger(available) ||
        available < 1 ||
        available > row.stock_quantity - row.reserved ||
        available + row.reserved + row.consumed > 2147483647)
    )
      this.fail(
        409,
        'STOCK_UNAVAILABLE',
        'The quantity for sale exceeds the stock available to new buyers.',
      );
    return {
      row,
      quantity:
        available === undefined
          ? row.quantity
          : available + row.reserved + row.consumed,
    };
  }

  async updateListing(
    actorId: string,
    listingId: string,
    dto: UpdateListingDto,
    files: ListingUpload[],
    ip: string,
  ) {
    const category = businessLabel(dto.category, 'category', 100);
    const price = priceToKobo(dto.unitPriceNaira);
    const description = dto.description.trim();
    if (!description)
      this.fail(
        422,
        'INVALID_LISTING',
        'A product and pack description is required.',
      );
    let order: unknown;
    try {
      order = JSON.parse(dto.photoOrder);
    } catch {
      this.fail(422, 'INVALID_IMAGE', 'Invalid photo selection.');
    }
    if (
      !Array.isArray(order) ||
      order.length < 1 ||
      order.length > 5 ||
      new Set(order).size !== order.length ||
      !order.every((entry) => typeof entry === 'string')
    )
      this.fail(
        422,
        'INVALID_IMAGE',
        'Keep or add between 1 and 5 product photos.',
      );
    const photoOrder = order as string[];
    const uploadedKeys = files.map((_, index) => 'new:' + index);
    await this.db.transaction(async (manager) => {
      const { row } = await this.editableListing(
        manager,
        actorId,
        listingId,
        dto,
        category,
      );
      if (
        photoOrder.some(
          (id) =>
            !uploadedKeys.includes(id) &&
            !row.images.some((image) => image.id === id),
        ) ||
        uploadedKeys.some((key) => !photoOrder.includes(key))
      )
        this.fail(
          422,
          'INVALID_IMAGE',
          'Choose only photos from this listing or select files to upload.',
        );
    });
    const uploads = files.length ? await this.images.upload(files) : [];
    try {
      return await this.db.transaction(async (manager) => {
        const { row, quantity } = await this.editableListing(
          manager,
          actorId,
          listingId,
          dto,
          category,
        );
        const prescription =
          row.clinical_rx || dto.prescriptionRequired === 'true';
        await manager.query(
          'UPDATE marketplace_listings SET category=$2,price_kobo=$3,quantity=$4,description=$5,prescription_required=$6 WHERE id=$1',
          [listingId, category, price, quantity, description, prescription],
        );
        if (
          uploads.length ||
          photoOrder.length !== row.images.length ||
          row.images.some((image, index) => image.id !== photoOrder[index])
        ) {
          const removed = row.images
            .filter((image) => !photoOrder.includes(image.id))
            .map((image) => image.id);
          if (removed.length) {
            await manager.query(
              'DELETE FROM marketplace_listing_images WHERE listing_id=$1 AND id=ANY($2::uuid[])',
              [listingId, removed],
            );
            await manager.query(
              "UPDATE marketplace_image_uploads SET state='PENDING',cleanup_after=now() WHERE id=ANY($1::uuid[])",
              [removed],
            );
          }
          // Temporary positions avoid conflicts when the cover and gallery are reordered.
          await manager.query(
            'UPDATE marketplace_listing_images SET position=-position-1 WHERE listing_id=$1',
            [listingId],
          );
          for (const [position, id] of photoOrder.entries()) {
            const photo = uploads[uploadedKeys.indexOf(id)];
            if (photo)
              await this.attachImage(manager, listingId, {
                ...photo,
                position,
              });
            else
              await manager.query(
                'UPDATE marketplace_listing_images SET position=$3 WHERE listing_id=$1 AND id=$2',
                [listingId, id, position],
              );
          }
        }
        await manager.query(
          "INSERT INTO audit_logs(user_id,action,description,ip_address,object_type,object_id) VALUES ($1,'MARKETPLACE_LISTING_UPDATED',$2,$3,'MARKETPLACE_LISTING',$4)",
          [
            actorId,
            JSON.stringify({
              listingId,
              previousPriceKobo: Number(row.price_kobo),
              priceKobo: price,
              previousQuantity: row.quantity,
              quantity,
            }),
            ip || 'unknown',
            listingId,
          ],
        );
        return ResponseHelper.Success('Listing updated.', {
          listing: { id: listingId, status: row.status },
        });
      });
    } catch (error) {
      await this.images.cleanup(uploads.map((photo) => photo.storageKey));
      throw error;
    }
  }

  private async validateBatch(
    manager: EntityManager,
    actorId: string,
    dto: CreateListingDto,
  ) {
    const user = await this.actor(manager, actorId, true);
    const [batch] = await manager.query<BatchRow[]>(
      `SELECT i.*,m.storage_temperature,m.prescription_required,m.deleted_at,
      i.expiry_date>CURRENT_DATE valid_expiry FROM inventory i JOIN medicines m ON m.id=i.medicine_id
      WHERE i.id=$1 FOR UPDATE OF i`,
      [dto.inventoryItemId],
    );
    if (!batch || batch.hospital_id !== user.hospital_id)
      this.fail(
        403,
        'FACILITY_FORBIDDEN',
        'The inventory batch must belong to your active facility.',
      );
    if (batch.status !== 'AVAILABLE' || !batch.valid_expiry || batch.deleted_at)
      this.fail(
        409,
        'STOCK_UNAVAILABLE',
        'This batch is not eligible for sale.',
      );
    if (
      !batch.selling_unit ||
      !SELLING_UNITS.includes(
        batch.selling_unit as (typeof SELLING_UNITS)[number],
      ) ||
      batch.selling_unit !== dto.unit
    )
      this.fail(
        422,
        'INVALID_LISTING',
        'The unit must match the reviewed inventory selling unit.',
      );
    if (!batch.storage_temperature?.trim())
      this.fail(
        422,
        'INVALID_LISTING',
        'The linked medicine has no approved storage requirement. Ask an authorized catalogue manager to record it before listing this batch.',
      );
    if (!dto.storage?.trim() || dto.storage !== batch.storage_temperature)
      this.fail(
        422,
        'INVALID_LISTING',
        'Storage must exactly match the approved medicine storage requirement. Refresh inventory and submit the linked medicine requirement unchanged.',
      );
    if (!dto.description.trim())
      this.fail(
        422,
        'INVALID_LISTING',
        'A product and pack description is required.',
      );
    const [reserved] = await manager.query<{ qty: number }[]>(
      `SELECT COALESCE(sum(quantity),0)::int qty FROM marketplace_orders
      WHERE inventory_item_id=$1 AND reservation_state='RESERVED' AND expires_at>now()`,
      [batch.id],
    );
    if (Number(dto.availableQuantity) > batch.quantity - reserved.qty)
      this.fail(
        409,
        'STOCK_UNAVAILABLE',
        'Listing quantity exceeds unreserved stock.',
      );
    if (await listingExists(manager, batch.id))
      this.fail(
        409,
        'INVALID_LISTING',
        'This inventory batch already has a listing.',
      );
    return batch;
  }

  async createListing(
    actorId: string,
    dto: CreateListingDto,
    files: ListingUpload[],
  ) {
    const category = businessLabel(dto.category, 'category', 100);
    const price = priceToKobo(dto.unitPriceNaira);
    await this.db.transaction(async (m) => {
      await this.lock(m);
      await managedValue(m, 'marketplace', category);
      await this.validateBatch(m, actorId, dto);
    });
    const photos = await this.images.upload(files);
    try {
      return await this.db.transaction(async (manager) => {
        await this.lock(manager);
        const batch = await this.validateBatch(manager, actorId, dto);
        await managedValue(manager, 'marketplace', category);
        const id = randomUUID();
        await manager.query(
          `INSERT INTO marketplace_listings(id,inventory_item_id,facility_id,creator_id,category,
          unit,price_kobo,quantity,description,storage,prescription_required) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            id,
            batch.id,
            batch.hospital_id,
            actorId,
            category,
            dto.unit,
            price,
            Number(dto.availableQuantity),
            dto.description.trim(),
            batch.storage_temperature,
            batch.prescription_required || dto.prescriptionRequired === 'true',
          ],
        );
        for (const photo of photos) await this.attachImage(manager, id, photo);
        return ResponseHelper.Success('Listing submitted.', {
          listing: {
            id,
            status: 'PUBLISHED',
            unit: batch.selling_unit,
            availableQuantity: Number(dto.availableQuantity),
            unitPriceNaira: price / 100,
          },
        });
      });
    } catch (error) {
      await this.images.cleanup(photos.map((p) => p.storageKey));
      throw error;
    }
  }
  private async attachImage(
    manager: EntityManager,
    id: string,
    photo: ListingImage,
  ) {
    await manager.query(
      `INSERT INTO marketplace_listing_images(id,listing_id,storage_key,url,alt,position,content_type,byte_size)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        photo.id,
        id,
        photo.storageKey,
        photo.url,
        photo.alt,
        photo.position,
        photo.contentType,
        photo.byteSize,
      ],
    );
    await manager.query(
      "UPDATE marketplace_image_uploads SET state='ATTACHED' WHERE id=$1",
      [photo.id],
    );
  }

  private async prescription(
    manager: EntityManager,
    id: string | undefined,
    user: ActorRow,
    medicineId: string,
    quantity: number,
    excludeOrder?: string,
  ) {
    if (!id)
      this.fail(
        422,
        'PRESCRIPTION_REQUIRED',
        'An approved prescription reference is required.',
      );
    const [rx] = await manager.query<PrescriptionRow[]>(
      'SELECT * FROM prescriptions WHERE id=$1 FOR UPDATE',
      [id],
    );
    if (
      !rx ||
      (rx.prescriber_id !== user.id &&
        rx.pharmacy_facility_id !== user.hospital_id) ||
      rx.drug_id !== medicineId ||
      !['APPROVED', 'CLEARED'].includes(rx.auth_status?.toUpperCase()) ||
      ['DELIVERED', 'DISPENSED', 'CANCELLED', 'REJECTED'].includes(
        rx.order_stage?.toUpperCase(),
      )
    )
      this.fail(
        422,
        'PRESCRIPTION_NOT_APPROVED',
        'The prescription must be approved, accessible, unfulfilled and match this medicine.',
      );
    const [used] = await manager.query<{ qty: string }[]>(
      `SELECT COALESCE(sum(o.quantity),0) qty FROM marketplace_orders o WHERE o.prescription_id=$1
      AND ($2::uuid IS NULL OR o.id<>$2)
      AND ${PRESCRIPTION_UNITS_USED}`,
      [id, excludeOrder ?? null],
    );
    const remaining = Math.max(0, rx.qty - Number(used.qty));
    if (quantity > remaining)
      this.fail(
        422,
        'PRESCRIPTION_QUANTITY_UNAVAILABLE',
        remaining
          ? `You can order up to ${remaining} ${remaining === 1 ? 'unit' : 'units'} on this prescription.`
          : 'No units are available on this prescription. Review its balance in checkout to see what is using the units.',
      );
  }

  async checkout(actorId: string, key: string | undefined, dto: CheckoutDto) {
    if (
      !key ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        key,
      )
    )
      this.fail(
        422,
        'IDEMPOTENCY_CONFLICT',
        'Provide a UUID Idempotency-Key header.',
      );
    if (
      dto.paymentProvider != null &&
      !['PAYSTACK', 'FLUTTERWAVE'].includes(dto.paymentProvider)
    )
      this.fail(
        422,
        'INVALID_PAYMENT_PROVIDER',
        'Select Paystack or Flutterwave.',
      );
    const order = await this.db.transaction(async (manager) => {
      await this.lock(manager);
      const user = await this.actor(manager, actorId);
      const [existing] = await manager.query<OrderRow[]>(
        'SELECT * FROM marketplace_orders WHERE buyer_id=$1 AND idempotency_key=$2',
        [actorId, key],
      );
      // An omitted provider on retry follows the original checkout selection.
      const provider =
        dto.paymentProvider ?? existing?.payment_provider ?? 'FLUTTERWAVE';
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            dto.listingId.toLowerCase(),
            dto.quantity,
            dto.prescriptionId?.toLowerCase() ?? null,
            // Preserve hashes for existing Paystack orders.
            ...(provider === 'FLUTTERWAVE' ? [provider] : []),
            ...(dto.expectedUnitPriceKobo === undefined
              ? []
              : [dto.expectedUnitPriceKobo]),
          ]),
        )
        .digest('hex');
      if (existing && existing.payload_hash !== hash)
        this.fail(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This checkout key was used for different details.',
        );
      try {
        this.gateway(provider).assertConfigured();
      } catch (error) {
        this.logCheckoutFailure(
          provider,
          'checking payment configuration',
          error,
        );
        throw error;
      }
      if (existing) return existing;
      const [row] = await manager.query<ListingRow[]>(
        `SELECT l.*,i.medicine_id,i.quantity stock_quantity,m.generic_name,m.brand_name,m.strength,
        m.prescription_required clinical_rx,i.batch_number,to_char(i.expiry_date,'YYYY-MM-DD') expires_on,h.name seller_name,h.city,
        ${AVAILABLE} available ${FROM_LISTING} ${BALANCE} WHERE l.id=$1 AND ${ELIGIBLE} FOR UPDATE OF i,l`,
        [dto.listingId],
      );
      if (!row || row.available < dto.quantity)
        this.fail(
          409,
          'STOCK_UNAVAILABLE',
          'The requested stock is no longer available.',
        );
      if (
        dto.expectedUnitPriceKobo !== undefined &&
        dto.expectedUnitPriceKobo !== Number(row.price_kobo)
      )
        this.fail(
          409,
          'LISTING_PRICE_CHANGED',
          'The listing price changed. Review the new price before paying.',
        );
      if (row.prescription_required || row.clinical_rx || dto.prescriptionId)
        await this.prescription(
          manager,
          dto.prescriptionId,
          user,
          row.medicine_id,
          dto.quantity,
        );
      const total = Number(row.price_kobo) * dto.quantity;
      if (!Number.isSafeInteger(total) || total > 9000000000000)
        this.fail(
          422,
          'INVALID_QUANTITY',
          'The order total exceeds the supported range.',
        );
      const id = randomUUID();
      const invoice = `OB-${randomUUID().replaceAll('-', '').slice(0, 28)}`;
      const payment = `OB-MP-${id}`;
      const snapshot = {
        medicineId: row.medicine_id,
        name: row.generic_name,
        brand: row.brand_name ?? '',
        strength: row.strength ?? '',
        batchNumber: row.batch_number,
        expiresOn: row.expires_on,
        unit: row.unit,
        storage: row.storage,
        prescriptionRequired: row.prescription_required || row.clinical_rx,
        seller: { id: row.facility_id, name: row.seller_name, city: row.city },
        quantity: dto.quantity,
        unitPriceKobo: Number(row.price_kobo),
        feesKobo: 0,
        deliveryFeeKobo: 0,
      };
      const minutes = Math.min(
        60,
        Math.max(
          5,
          Number(this.config.get('MARKETPLACE_RESERVATION_MINUTES')) || 5,
        ),
      );
      const [created] = await manager.query<OrderRow[]>(
        `INSERT INTO marketplace_orders(id,buyer_id,listing_id,inventory_item_id,facility_id,
        prescription_id,idempotency_key,payload_hash,quantity,unit_price_kobo,total_kobo,snapshot,invoice_reference,payment_reference,expires_at,buyer_snapshot,payment_provider)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now()+($15 * interval '1 minute'),$16,$17) RETURNING *`,
        [
          id,
          actorId,
          row.id,
          row.inventory_item_id,
          row.facility_id,
          dto.prescriptionId ?? null,
          key,
          hash,
          dto.quantity,
          row.price_kobo,
          total,
          snapshot,
          invoice,
          payment,
          minutes,
          {
            name: [user.first_name, user.last_name].filter(Boolean).join(' '),
            facilityName: user.facility_name ?? null,
          },
          provider,
        ],
      );
      await this.tracking.event(
        manager,
        id,
        'created',
        'PENDING_PAYMENT',
        'Order created. Awaiting payment.',
        actorId,
      );
      return created;
    });
    const ready = await this.initialize(order.id, actorId);
    return ResponseHelper.Success(
      'Checkout ready.',
      this.checkoutResult(ready),
    );
  }

  private checkoutResult(order: OrderRow) {
    return {
      paymentProvider: order.payment_provider,
      authorizationUrl: order.authorization_url,
      reference: order.payment_reference,
      invoiceReference: order.invoice_reference,
      orderId: order.id,
      orderReference: order.invoice_reference,
      totalNaira: Number(order.total_kobo) / 100,
      expiresAt: new Date(order.expires_at).toISOString(),
    };
  }
  private async initialize(id: string, actorId: string) {
    return this.db
      .transaction(async (manager) => {
        const [order] = await manager.query<OrderRow[]>(
          'SELECT * FROM marketplace_orders WHERE id=$1 FOR UPDATE',
          [id],
        );
        const user = await this.actor(manager, actorId);
        if (
          ['PAID', 'PAID_REVIEW'].includes(order.payment_status) &&
          order.authorization_url
        )
          return order;
        if (
          new Date(order.expires_at).getTime() <= Date.now() ||
          order.reservation_state !== 'RESERVED'
        )
          this.fail(
            409,
            'STOCK_UNAVAILABLE',
            'This checkout reservation has expired. Start a new checkout.',
          );
        const [eligible] = await manager.query<{ id: string }[]>(
          `SELECT l.id ${FROM_LISTING} WHERE l.id=$1 AND ${ELIGIBLE}`,
          [order.listing_id],
        );
        if (!eligible)
          this.fail(
            409,
            'STOCK_UNAVAILABLE',
            'The seller or stock is no longer eligible for checkout.',
          );
        if (order.authorization_url) return order;
        // Always reuse the persisted provider reference, including ambiguous initialization timeouts.
        let step = 'reading the buyer email';
        try {
          const email = this.encryption.decrypt(user.email);
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
            throw new ServiceUnavailableException(
              'The buyer email is unavailable.',
            );
          step = 'initializing the payment provider';
          const url = await this.gateway(order.payment_provider).initialize(
            email,
            Number(order.total_kobo),
            order.payment_reference,
            order.invoice_reference,
          );
          step = 'saving the checkout link';
          // A SELECT over the update returns rows; raw UPDATE returns [rows, count] in TypeORM.
          const [saved] = await manager.query<OrderRow[]>(
            `WITH initialized AS (
          UPDATE marketplace_orders SET authorization_url=$2,initialization_attempted=true,
          payment_status='AWAITING_PAYMENT' WHERE id=$1 RETURNING *
          ) SELECT * FROM initialized`,
            [id, url],
          );
          return saved;
        } catch (error) {
          this.logCheckoutFailure(order.payment_provider, step, error);
          // Commit the uncertain state. Reconciliation must verify rather than release immediately.
          await manager.query(
            "UPDATE marketplace_orders SET initialization_attempted=true,payment_status='INITIALIZATION_UNKNOWN' WHERE id=$1",
            [id],
          );
          return { ...order, initializationError: error };
        }
      })
      .then((order) => {
        if (order.initializationError) throw order.initializationError;
        return order;
      });
  }

  private logCheckoutFailure(
    provider: OrderRow['payment_provider'],
    step: string,
    error: unknown,
  ) {
    let reason = 'Unexpected error';
    if (error instanceof HttpException) {
      // These checkout steps throw application-defined messages.
      reason = `HTTP ${error.getStatus()} ${error.message}`;
    } else if (error instanceof QueryFailedError) {
      const { code } = error.driverError as { code?: unknown };
      reason =
        typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
          ? `Database error (SQLSTATE ${code})`
          : 'Database error';
    }
    this.logger.warn(
      `Marketplace checkout ${provider} failed while ${step}. ${reason}`,
    );
  }

  async webhook(
    raw: Buffer | undefined,
    signature: string | undefined,
    event: unknown,
  ) {
    this.paystack.authenticateWebhook(raw, signature);
    const parsed = event as {
      event?: unknown;
      data?: { reference?: unknown };
    } | null;
    if (
      parsed?.event === 'charge.success' &&
      typeof parsed?.data?.reference === 'string'
    ) {
      const [order] = await this.db.query<OrderRow[]>(
        "SELECT id FROM marketplace_orders WHERE payment_reference=$1 AND payment_provider='PAYSTACK'",
        [parsed.data.reference],
      );
      if (order) await this.reconcile(parsed.data.reference);
    }
    return { success: true };
  }

  private gateway(provider: OrderRow['payment_provider']) {
    return provider === 'FLUTTERWAVE' ? this.flutterwave : this.paystack;
  }
  async flutterwaveWebhook(signature: string | undefined, event: unknown) {
    this.flutterwave.authenticateWebhook(signature);
    const parsed = event as {
      event?: unknown;
      data?: { tx_ref?: unknown };
    } | null;
    if (
      parsed?.event === 'charge.completed' &&
      typeof parsed.data?.tx_ref === 'string'
    ) {
      const [order] = await this.db.query<OrderRow[]>(
        "SELECT id FROM marketplace_orders WHERE payment_reference=$1 AND payment_provider='FLUTTERWAVE'",
        [parsed.data.tx_ref],
      );
      if (order) await this.reconcile(parsed.data.tx_ref);
    }
    return { success: true };
  }
  async reconcile(reference: string) {
    const [order] = await this.db.query<OrderRow[]>(
      'SELECT payment_provider FROM marketplace_orders WHERE payment_reference=$1',
      [reference],
    );
    if (!order) return;
    const payment = await this.gateway(order.payment_provider).verify(
      reference,
    );
    return this.applyPayment(reference, payment);
  }
  private async applyPayment(reference: string, payment: VerifiedPayment) {
    return this.db.transaction(async (manager) => {
      await this.lock(manager);
      const [order] = await manager.query<OrderRow[]>(
        'SELECT * FROM marketplace_orders WHERE payment_reference=$1 FOR UPDATE',
        [reference],
      );
      if (!order || ['PAID', 'PAID_REVIEW'].includes(order.payment_status))
        return;
      if (
        payment.reference !== reference ||
        payment.currency !== 'NGN' ||
        !Number.isSafeInteger(payment.amount) ||
        payment.amount !== Number(order.total_kobo)
      )
        this.fail(
          409,
          'PAYMENT_MISMATCH',
          'Payment reference, currency or amount did not match the stored order.',
        );
      if (payment.status !== 'success') {
        const failed = ['failed', 'abandoned', 'reversed'].includes(
          payment.status,
        );
        const expired = new Date(order.expires_at).getTime() <= Date.now();
        const cancelled =
          failed || expired || order.reservation_state === 'RELEASED';
        const nextPayment =
          failed || order.payment_status === 'PAYMENT_FAILED'
            ? 'PAYMENT_FAILED'
            : cancelled
              ? 'EXPIRED'
              : 'AWAITING_PAYMENT';
        await manager.query(
          `UPDATE marketplace_orders SET last_verified_at=now(),payment_status=$2,
          reservation_state=CASE WHEN $3 THEN 'RELEASED' ELSE reservation_state END,
          order_status=CASE WHEN $3 THEN 'CANCELLED' ELSE order_status END,
          version=version+CASE WHEN payment_status<>$2 OR ($3 AND order_status<>'CANCELLED') THEN 1 ELSE 0 END,
          updated_at=CASE WHEN payment_status<>$2 OR ($3 AND order_status<>'CANCELLED') THEN now() ELSE updated_at END WHERE id=$1`,
          [order.id, nextPayment, cancelled],
        );
        if (failed)
          await this.tracking.event(
            manager,
            order.id,
            'payment-failed',
            'FAILED',
            'The payment provider reported that payment was unsuccessful.',
          );
        if (cancelled && order.order_status !== 'CANCELLED')
          await this.tracking.event(
            manager,
            order.id,
            'reservation-released',
            'CANCELLED',
            failed
              ? 'Order cancelled after unsuccessful payment.'
              : 'Payment reservation expired. Order cancelled.',
          );
        return;
      }
      let release =
        order.reservation_state !== 'RESERVED' ||
        new Date(order.expires_at).getTime() <= Date.now();
      const [stock] = await manager.query<BatchRow[]>(
        `SELECT i.id,i.quantity,i.medicine_id,m.prescription_required clinical_rx
        ${FROM_LISTING} WHERE l.id=$1 AND ${ELIGIBLE} FOR UPDATE OF i,l`,
        [order.listing_id],
      );
      if (!stock || stock.quantity < order.quantity) release = true;
      // Any policy change after checkout requires review, including a new prescription requirement.
      try {
        const buyer = await this.actor(manager, order.buyer_id);
        if (
          stock &&
          (stock.clinical_rx ||
            order.snapshot.prescriptionRequired ||
            order.prescription_id)
        )
          await this.prescription(
            manager,
            order.prescription_id ?? undefined,
            buyer,
            stock.medicine_id,
            order.quantity,
            order.id,
          );
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        release = true;
      }
      // Release our hold before decrementing so the stock trigger protects only other buyers.
      await manager.query(
        `UPDATE marketplace_orders SET payment_status=$2,reservation_state=$3,paid_at=now(),last_verified_at=now(),
        fulfillment_state=$4,order_status=$5,version=version+1,updated_at=now() WHERE id=$1`,
        [
          order.id,
          release ? 'PAID_REVIEW' : 'PAID',
          release ? 'RELEASED' : 'CONSUMED',
          release ? 'PAYMENT_REVIEW_REQUIRED' : 'AWAITING_CLINICAL_RELEASE',
          release ? 'CANCELLED' : 'CONFIRMED',
        ],
      );
      if (!release)
        await manager.query(
          'UPDATE inventory SET quantity=quantity-$2,updated_at=now() WHERE id=$1',
          [order.inventory_item_id, order.quantity],
        );
      await this.tracking.event(
        manager,
        order.id,
        'payment-received',
        'PAID',
        release
          ? 'Payment received, but this order cannot be fulfilled. Contact support for payment resolution.'
          : 'Payment verified.',
        null,
        order.order_status,
      );
      await this.tracking.event(
        manager,
        order.id,
        release ? 'payment-review' : 'confirmed',
        release ? 'CANCELLED' : 'CONFIRMED',
        release
          ? 'Order unavailable for fulfillment. Payment resolution is required; no refund has been confirmed.'
          : 'Your purchase is confirmed.',
        null,
        order.order_status,
        'payment-worker',
        !release,
      );
      return { status: release ? 'PAID_REVIEW' : 'PAID' };
    });
  }

  async createPatientLink(reference: string, actorId: string) {
    await this.actor(this.db.manager, actorId);
    const token = randomBytes(32).toString('base64url');
    const code = randomBytes(8).toString('hex').toUpperCase();
    const [link] = await this.db.query<{ expires_at: Date }[]>(
      `INSERT INTO marketplace_patient_links (order_id, credential_hash, expires_at)
        SELECT o.id, $3, now() + interval '7 days'
        FROM marketplace_orders o JOIN prescriptions p ON p.id=o.prescription_id
        JOIN users u ON u.id=o.buyer_id
        WHERE o.invoice_reference=$1 AND o.buyer_id=$2
          AND (p.prescriber_id=u.id OR p.pharmacy_facility_id=u.hospital_id)
          AND upper(p.auth_status) IN ('APPROVED','CLEARED')
        ON CONFLICT (order_id) DO UPDATE SET
          credential_hash=excluded.credential_hash, expires_at=excluded.expires_at
        RETURNING expires_at`,
      [reference, actorId, this.patientCredential(token, code)],
    );
    if (!link)
      throw new NotFoundException(
        'No approved prescription can be shared for this invoice.',
      );
    return { token, code, expiresAt: link.expires_at };
  }

  async revokePatientLink(reference: string, actorId: string) {
    await this.db.query(
      `DELETE FROM marketplace_patient_links l USING marketplace_orders o
        WHERE l.order_id=o.id AND o.invoice_reference=$1 AND o.buyer_id=$2`,
      [reference, actorId],
    );
    return { revoked: true };
  }

  private patientCredential(token: string, code: string) {
    return createHash('sha256')
      .update(token + ':' + code)
      .digest('hex');
  }

  async patientInvoice(token: unknown, code: unknown) {
    const unavailable = () =>
      new NotFoundException(
        'This patient link or access code is invalid or has expired.',
      );
    if (
      typeof token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      typeof code !== 'string' ||
      !/^[A-Fa-f0-9]{16}$/.test(code)
    ) {
      throw unavailable();
    }
    const [share] = await this.db.query<
      {
        buyer_id: string;
        invoice_reference: string;
        prescription: Record<string, unknown>;
        payable: boolean;
      }[]
    >(
      `SELECT o.buyer_id, o.invoice_reference,
        upper(p.order_stage) NOT IN ('DELIVERED','DISPENSED','COMPLETED','CANCELLED','REJECTED') payable,
        jsonb_build_object(
          'patient_ref',p.patient_ref,'icd10',p.icd10,'description',p.description,'qty',p.qty,
          'auth_status',p.auth_status,'order_stage',p.order_stage,'created_at',p.created_at,
          'medicine',jsonb_build_object('generic_name',m.generic_name,'brand_name',m.brand_name,'strength',m.strength),
          'pharmacy_name',h.name,'prescriber',jsonb_build_object('name',concat_ws(' ',staff.first_name,staff.last_name))
        ) prescription
        FROM marketplace_patient_links l JOIN marketplace_orders o ON o.id=l.order_id
        JOIN prescriptions p ON p.id=o.prescription_id JOIN users u ON u.id=o.buyer_id
        JOIN medicines m ON m.id=p.drug_id JOIN hospitals h ON h.id=p.pharmacy_facility_id
        LEFT JOIN users staff ON staff.id=p.prescriber_id
        WHERE l.credential_hash=$1 AND l.expires_at>now()
          AND (p.prescriber_id=u.id OR p.pharmacy_facility_id=u.hospital_id)
          AND upper(p.auth_status) IN ('APPROVED','CLEARED')`,
      [this.patientCredential(token, code.toUpperCase())],
    );
    if (!share) throw unavailable();
    const invoice = await this.invoice(share.invoice_reference, share.buyer_id);
    if (!invoice) throw unavailable();
    return {
      prescription: share.prescription,
      payment: {
        items: invoice.items,
        totalNaira: invoice.totalNaira,
        status: invoice.status,
        expiresAt: invoice.expiresAt,
        paymentProvider: invoice.paymentProvider,
        authorizationUrl:
          share.payable && invoice.status === 'AWAITING_PAYMENT'
            ? invoice.authorizationUrl
            : null,
      },
    };
  }

  async invoice(reference: string, actorId?: string) {
    let [order] = await this.db.query<OrderRow[]>(
      'SELECT * FROM marketplace_orders WHERE invoice_reference=$1',
      [reference],
    );
    if (!order) return null;
    if (!actorId || order.buyer_id !== actorId)
      throw new ForbiddenException(
        'Only the buyer can access this marketplace invoice.',
      );
    await this.actor(this.db.manager, actorId);
    if (!['PAID', 'PAID_REVIEW'].includes(order.payment_status)) {
      try {
        await this.reconcile(order.payment_reference);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        // Keep persisted state during provider outages; never infer payment from callback parameters.
      }
      [order] = await this.db.query<OrderRow[]>(
        'SELECT * FROM marketplace_orders WHERE id=$1',
        [order.id],
      );
    }
    const expired =
      order.reservation_state === 'RESERVED' &&
      new Date(order.expires_at).getTime() <= Date.now();
    return {
      reference: order.invoice_reference,
      canShareWithPatient: Boolean(order.prescription_id),
      status: expired ? 'EXPIRED' : order.payment_status,
      totalNaira: Number(order.total_kobo) / 100,
      items: [
        {
          description: order.snapshot.name,
          quantity: order.quantity,
          unitPriceNaira: Number(order.unit_price_kobo) / 100,
        },
      ],
      paymentMethods: ['Debit card', 'Bank transfer', 'USSD'],
      isDemo: false,
      paymentProvider: order.payment_provider,
      authorizationUrl:
        !expired && order.reservation_state === 'RESERVED'
          ? order.authorization_url
          : null,
      paystackUrl:
        !expired &&
        order.reservation_state === 'RESERVED' &&
        order.payment_provider === 'PAYSTACK'
          ? order.authorization_url
          : null,
      expiresAt: new Date(order.expires_at).toISOString(),
      fulfillmentState: order.fulfillment_state,
    };
  }

  private logMaintenanceFailure(step: string, error: unknown) {
    // Never serialize QueryFailedError: it contains SQL, parameters and driver details.
    const cause: unknown =
      error instanceof QueryFailedError ? error.driverError : error;
    const record =
      cause && typeof cause === 'object'
        ? (cause as Record<string, unknown>)
        : {};
    const code =
      typeof record.code === 'string' && /^[A-Z0-9_]{1,64}$/i.test(record.code)
        ? ` [${record.code}]`
        : '';
    const message = (
      typeof record.message === 'string' ? record.message : 'Unknown error'
    )
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, '[redacted URL]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(
        /\b(password|secret|token|api[_-]?key)\s*[=:]\s*\S+/gi,
        '$1=[redacted]',
      )
      .replace(/[\r\n\t]/g, ' ')
      .slice(0, 1000);
    this.logger.warn(
      `Marketplace maintenance failed during ${step}${code}: ${message}. It will retry.`,
    );
  }

  async maintenance() {
    if (this.working) return;
    this.working = true;
    let step = 'expiring reservations';
    try {
      await this.db.transaction(async (manager) => {
        await this.lock(manager);
        // Keep the final command SELECT so TypeORM returns rows rather than [rows, count].
        const expired = await manager.query<{ id: string }[]>(`WITH expired AS (
          UPDATE marketplace_orders SET reservation_state='RELEASED',payment_status='EXPIRED',
          order_status='CANCELLED',version=version+1,updated_at=now()
          WHERE reservation_state='RESERVED' AND expires_at<=now() RETURNING id
          ) SELECT id FROM expired`);
        for (const row of expired)
          await this.tracking.event(
            manager,
            row.id,
            'reservation-released',
            'CANCELLED',
            'Payment reservation expired. Order cancelled.',
          );
      });
      // Also keep verifying released transactions to detect late successful payments.
      step = 'loading payments for reconciliation';
      const rows = await this.db.query<
        Pick<OrderRow, 'payment_reference'>[]
      >(`SELECT payment_reference FROM marketplace_orders WHERE payment_status NOT IN ('PAID','PAID_REVIEW')
        AND (last_verified_at IS NULL OR last_verified_at<now()-interval '2 minutes')
        ORDER BY last_verified_at NULLS FIRST,created_at LIMIT 20`);
      for (const row of rows) {
        try {
          await this.reconcile(row.payment_reference);
        } catch (error) {
          this.logMaintenanceFailure('verifying a payment', error);
          step = 'saving payment verification retry time';
          await this.db.query(
            'UPDATE marketplace_orders SET last_verified_at=now() WHERE payment_reference=$1',
            [row.payment_reference],
          );
        }
      }
      step = 'cleaning up pending images';
      await this.images.cleanupPending();
    } catch (error) {
      this.logMaintenanceFailure(step, error);
    } finally {
      this.working = false;
    }
  }
}

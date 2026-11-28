/* eslint-disable no-control-regex -- Business labels must reject control characters. */
import { SELLING_UNITS } from '../inventory/selling-unit';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

class ListingDetailsDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().normalize('NFC') : value,
  )
  @IsString()
  @Length(1, 100, { message: 'category must contain 1 to 100 characters' })
  @Matches(/^[^\u0000-\u001f\u007f]+$/, {
    message: 'category cannot contain control characters',
  })
  category!: string;
  @IsString()
  @Matches(/^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/)
  unitPriceNaira!: string;
  @IsString() @Length(1, 2000) description!: string;
  @IsIn(['true', 'false']) prescriptionRequired!: string;
}
export class CreateListingDto extends ListingDetailsDto {
  @IsUUID() inventoryItemId!: string;
  @IsString() @Matches(/^[1-9]\d{0,8}$/) availableQuantity!: string;
  @IsIn(SELLING_UNITS) unit!: string;
  @IsString() @Length(1, 500) storage!: string;
}

export class UpdateListingDto extends ListingDetailsDto {
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,8}$/)
  availableQuantity?: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) revision!: string;
  @IsString() @MaxLength(320) photoOrder!: string;
}

export class ListingQueryDto {
  @IsOptional() @IsString() @MaxLength(200) q?: string;
  @IsOptional() @IsString() @MaxLength(200) location?: string;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().normalize('NFC') : value,
  )
  @IsString()
  @MaxLength(100, { message: 'category cannot exceed 100 characters' })
  @Matches(/^[^\u0000-\u001f\u007f]*$/, {
    message: 'category cannot contain control characters',
  })
  category?: string;
  @IsOptional()
  @IsIn(['newest', 'price_asc', 'price_desc', 'expiry_asc'])
  sort?: string;
  @IsOptional() @IsIn(['true', 'false']) inStock?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 12;
}
export class CheckoutDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9000000000000)
  expectedUnitPriceKobo?: number;
  @IsOptional() @IsIn(['PAYSTACK', 'FLUTTERWAVE']) paymentProvider?:
    'PAYSTACK' | 'FLUTTERWAVE';
  @IsUUID() listingId!: string;
  @IsInt() @Min(1) @Max(999999999) quantity!: number;
  @IsOptional() @IsUUID() prescriptionId?: string;
}

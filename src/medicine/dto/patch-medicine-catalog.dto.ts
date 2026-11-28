import {
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const whenProvided = (_object: unknown, value: unknown) => value !== undefined;

export class PatchMedicineCatalogDto {
  @ValidateIf(whenProvided)
  @IsBoolean()
  prescription_required?: boolean;

  @ValidateIf(whenProvided) @IsString() @Length(1, 240) generic_name?: string;
  @ValidateIf(whenProvided) @IsString() @Length(1, 240) brand?: string;
  @ValidateIf(whenProvided) @IsString() @Length(1, 240) brand_name?: string;
  @ValidateIf(whenProvided) @IsString() @Length(1, 240) manufacturer?: string;
  @ValidateIf(whenProvided) @IsString() @Length(1, 120) dosage_form?: string;
  @ValidateIf(whenProvided)
  @IsString()
  @Length(1, 500)
  storage_temperature?: string;
  @IsOptional() @IsString() @MaxLength(120) strength?: string | null;
  @ValidateIf(whenProvided)
  @IsString()
  @Matches(/^\d{14}$/, { message: 'gtin must be a 14 digit GTIN-14' })
  gtin?: string;
}

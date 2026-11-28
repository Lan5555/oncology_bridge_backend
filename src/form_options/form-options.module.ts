import {
  Body,
  Controller,
  Get,
  Global,
  Header,
  Ip,
  Module,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsInt,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { NetworkAdminGuard } from '../guards/network-admin.guard';
import { AuthGuard } from '../guards/auth.guard';
import { OperationalReadGuard } from '../guards/operational-read.guard';
import { FormOptionsService } from './form-options.service';

@Controller('api/form-options')
@UseGuards(AuthGuard, OperationalReadGuard)
export class FormOptionsController {
  constructor(private readonly options: FormOptionsService) {}
  @Get() @Header('Cache-Control', 'private, no-store') get(
    @Query('context') context: string,
    @Req() req: { user: { id: string } },
  ) {
    return this.options.get(context, req.user.id);
  }
}
class CreateMarketplaceCategoryDto {
  @IsString() @MaxLength(100) label!: string;
  @IsInt() @Min(0) @Max(2147483647) position!: number;
}

class UpdateMarketplaceCategoryDto {
  @IsString() @MaxLength(100) value!: string;
  @IsString() @MaxLength(200) label!: string;
  @IsInt() @Min(0) @Max(2147483647) position!: number;
  @IsBoolean() active!: boolean;
}

@Controller('admin/api/marketplace-categories')
@UseGuards(AuthGuard, NetworkAdminGuard)
export class AdminMarketplaceCategoriesController {
  constructor(private readonly options: FormOptionsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list() {
    return this.options.listMarketplaceCategories();
  }

  @Post()
  create(
    @Body() body: CreateMarketplaceCategoryDto,
    @Req() req: { user: { id: string } },
    @Ip() ip: string,
  ) {
    return this.options.saveMarketplaceCategory(body, req.user.id, ip);
  }

  @Patch()
  update(
    @Body() body: UpdateMarketplaceCategoryDto,
    @Req() req: { user: { id: string } },
    @Ip() ip: string,
  ) {
    return this.options.saveMarketplaceCategory(body, req.user.id, ip, body);
  }
}

@Global()
@Module({
  controllers: [FormOptionsController, AdminMarketplaceCategoriesController],
  providers: [FormOptionsService],
  exports: [FormOptionsService],
})
export class FormOptionsModule {}

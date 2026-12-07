import {
  Body,
  Controller,
  Delete,
  Header,
  Get,
  Headers,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Request } from 'express';
import { AuthGuard } from '../guards/auth.guard';
import { MarketplaceService } from './marketplace.service';
import {
  CheckoutDto,
  CreateListingDto,
  ListingQueryDto,
  UpdateListingDto,
} from './marketplace.dto';
import type { ListingUpload } from './cloudinary-images.service';

const ListingPhotos = () =>
  FilesInterceptor('images', 5, {
    limits: {
      files: 5,
      fileSize: 5 * 1024 * 1024,
      fields: 8,
      fieldSize: 8192,
      parts: 13,
    },
  });
type MarketplaceRequest = Request & { user: { id: string } };
@Controller('api/marketplace')
@UseGuards(AuthGuard)
export class MarketplaceController {
  constructor(private readonly service: MarketplaceService) {}
  @Get('listings') browse(
    @Req() req: MarketplaceRequest,
    @Query() query: ListingQueryDto,
  ) {
    return this.service.browse(req.user.id, query);
  }
  @Post('listings')
  @UseInterceptors(ListingPhotos())
  create(
    @Req() req: MarketplaceRequest,
    @Body() body: CreateListingDto,
    @UploadedFiles() images: ListingUpload[],
  ) {
    return this.service.createListing(req.user.id, body, images);
  }
  @Get('listings/mine')
  mine(@Req() req: MarketplaceRequest, @Query() query: ListingQueryDto) {
    return this.service.sellerListings(req.user.id, query);
  }

  @Patch('listings/:id')
  @UseInterceptors(ListingPhotos())
  update(
    @Req() req: MarketplaceRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateListingDto,
    @UploadedFiles() images: ListingUpload[],
    @Ip() ip: string,
  ) {
    return this.service.updateListing(req.user.id, id, body, images ?? [], ip);
  }

  @Post('invoices/:reference/patient-link')
  @Header('Cache-Control', 'private, no-store')
  createPatientLink(
    @Req() req: MarketplaceRequest,
    @Param('reference') reference: string,
  ) {
    return this.service.createPatientLink(reference, req.user.id);
  }

  @Delete('invoices/:reference/patient-link')
  @Header('Cache-Control', 'private, no-store')
  revokePatientLink(
    @Req() req: MarketplaceRequest,
    @Param('reference') reference: string,
  ) {
    return this.service.revokePatientLink(reference, req.user.id);
  }

  @Post('checkout')
  @HttpCode(200)
  checkout(
    @Req() req: MarketplaceRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: CheckoutDto,
  ) {
    return this.service.checkout(req.user.id, key, body);
  }
}

@Controller('api/marketplace/patient-checkout')
export class PatientCheckoutController {
  constructor(private readonly service: MarketplaceService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  open(@Body() body: { token?: unknown; code?: unknown }) {
    return this.service.patientInvoice(body?.token, body?.code);
  }
}

@Controller('api/payments/paystack')
export class MarketplacePaymentsController {
  constructor(private readonly service: MarketplaceService) {}
  @Post('webhook')
  @HttpCode(200)
  webhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-paystack-signature') signature: string | undefined,
    @Body() body: unknown,
  ) {
    return this.service.webhook(req.rawBody, signature, body);
  }
}

@Controller('api/payments/flutterwave')
export class FlutterwavePaymentsController {
  constructor(private readonly service: MarketplaceService) {}
  @Post('webhook')
  @HttpCode(200)
  webhook(
    @Headers('verif-hash') signature: string | undefined,
    @Body() body: unknown,
  ) {
    return this.service.flutterwaveWebhook(signature, body);
  }
}

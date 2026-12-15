import { CollectionAccess, recheckCollection } from '../auth/access.service';
import {
  BadRequestException,
  CallHandler,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  HttpCode,
  HttpException,
  Injectable,
  NestInterceptor,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { defer, finalize } from 'rxjs';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { DocumentsService } from './documents.service';
import { DocumentWorker } from './document-worker';
import { MAX_FILE_BYTES } from './ingestion-limits';

@Injectable()
class UploadSlots implements NestInterceptor {
  private active = 0;

  intercept(_context: unknown, next: CallHandler) {
    if (this.active >= 2)
      throw new HttpException('Too many active uploads', 429);
    this.active++;
    return defer(() => next.handle()).pipe(finalize(() => this.active--));
  }
}

@ApiTags('documents')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('collections/:collectionId/documents')
export class DocumentsController {
  constructor(
    private readonly documents: DocumentsService,
    private readonly worker: DocumentWorker,
  ) {}

  @Post()
  @CollectionAccess('documents')
  @HttpCode(202)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    UploadSlots,
    FileInterceptor('file', {
      limits: { files: 1, fields: 0, parts: 2, fileSize: MAX_FILE_BYTES + 1 },
    }),
  )
  async upload(
    @Req() request: object,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    await recheckCollection(request, collectionId, 'documents');
    const document = await this.documents.create(collectionId, file);
    this.worker.wake();
    return document;
  }

  @Get()
  @CollectionAccess()
  list(
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
  ) {
    if (limit < 1 || limit > 100 || offset < 0 || offset > 10000) {
      throw new BadRequestException('Expected limit 1–100 and offset 0–10000');
    }
    return this.documents.list(collectionId, limit, offset);
  }

  @Get(':documentId')
  @CollectionAccess()
  get(
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    return this.documents.get(collectionId, documentId);
  }

  @Post(':documentId/retry')
  @CollectionAccess('documents')
  @HttpCode(202)
  async retry(
    @Req() request: object,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    await recheckCollection(request, collectionId, 'documents');
    const document = await this.documents.retry(collectionId, documentId);
    this.worker.wake();
    return document;
  }

  @Delete(':documentId')
  @CollectionAccess('documents')
  @HttpCode(204)
  async delete(
    @Req() request: object,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    await recheckCollection(request, collectionId, 'documents');
    return this.documents.delete(collectionId, documentId);
  }
}

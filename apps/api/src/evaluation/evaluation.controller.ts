import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CollectionAccess, PlatformAccess } from '../auth/access.service';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { EvaluationService } from './evaluation.service';

@Controller('evaluations')
@UseGuards(CollectionsApiKeyGuard)
export class EvaluationController {
  constructor(private readonly service: EvaluationService) {}

  @Post('collections')
  @PlatformAccess()
  collection(@Req() req: Request, @Body() body: unknown) {
    return this.service.createCollection(req, body);
  }

  @Post(':collectionId/versions')
  @CollectionAccess('manage')
  version(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Body() body: unknown,
  ) {
    return this.service.version(req, scope, body);
  }

  @Get(':collectionId/datasets')
  @CollectionAccess('manage')
  datasets(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Query('offset') value: string,
  ) {
    return this.service.datasets(req, scope, offset(value));
  }

  @Post(':collectionId/runs')
  @CollectionAccess('manage')
  run(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Body() body: unknown,
  ) {
    return this.service.createRun(req, scope, body);
  }

  @Get(':collectionId/runs')
  @CollectionAccess('manage')
  runs(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Query('offset') value: string,
  ) {
    return this.service.runs(req, scope, offset(value));
  }

  @Post(':collectionId/runs/:id/advance')
  @CollectionAccess('manage')
  async advance(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('collectionId') scope: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const abort = new AbortController();
    const close = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', close);
    try {
      return await this.service.advance(req, scope, id, abort.signal);
    } finally {
      res.off('close', close);
    }
  }

  @Post(':collectionId/runs/:id/cancel')
  @CollectionAccess('manage')
  cancel(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.cancel(req, scope, id);
  }

  @Get(':collectionId/runs/:id/report')
  @CollectionAccess('manage')
  report(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.report(req, scope, id);
  }

  @Get(':collectionId/runs/:id/report.md')
  @CollectionAccess('manage')
  @Header('Content-Type', 'text/markdown; charset=utf-8')
  async markdown(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const report = await this.service.report(req, scope, id);
    const metrics = report.metrics.document;
    return [
      '# Evaluation run ' + id,
      '',
      'Status **' + report.status + '**',
      'Local acceptance **' +
        report.acceptance.local +
        '** · Production acceptance **' +
        report.acceptance.production +
        '**',
      '',
      ...Object.entries(report.counts).map(
        ([label, count]) => '- ' + label + ' ' + count,
      ),
      '',
      'Document retrieval ' +
        (metrics ? '(' + metrics.samples + ' cases)' : 'BLOCKED'),
      '',
      ...(metrics
        ? Object.entries(metrics.scores).map(
            ([k, m]) =>
              '- K=' +
              k +
              ' · Recall ' +
              m.recall.toFixed(3) +
              ' · Precision ' +
              m.precision.toFixed(3) +
              ' · MRR ' +
              m.reciprocalRank.toFixed(3) +
              ' · nDCG ' +
              m.ndcg.toFixed(3),
          )
        : []),
      '',
      'Structural excerpts verified ' +
        report.metrics.structuralCitation.verifiedExcerpts,
      '',
      'Generated-answer, semantic citation, and native tool-selection metrics are unavailable.',
    ].join('\n');
  }

  @Get(':collectionId/runs/:id/compare/:baseline')
  @CollectionAccess('manage')
  compare(
    @Req() req: Request,
    @Param('collectionId') scope: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('baseline', ParseUUIDPipe) baseline: string,
  ) {
    return this.service.compare(req, scope, id, baseline);
  }
}

function offset(value: string | undefined) {
  return value && /^[0-9]{1,4}$/.test(value)
    ? Math.min(2000, Number(value))
    : 0;
}

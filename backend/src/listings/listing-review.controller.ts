import { randomUUID } from 'node:crypto'
import { Body, Controller, Headers, HttpCode, Inject, Param, Post, Req } from '@nestjs/common'
import { type AuthRequest } from '../auth/auth.guard.js'
import { idempotencyKey } from '../orders/idempotency-key.js'
import { ListingReviewService } from './listing-review.service.js'

@Controller('listings')
export class ListingReviewController {
  constructor(@Inject(ListingReviewService) private readonly service: ListingReviewService) {}

  @Post('review-queue')
  @HttpCode(200)
  queue(@Req() request: AuthRequest) {
    return this.service.queue(request.auth.account)
  }

  @Post(':id/report')
  @HttpCode(200)
  report(@Req() request: AuthRequest, @Param('id') rawId: string, @Body() body: unknown) {
    return this.service.report(request.auth.account, rawId, body)
  }

  @Post(':id/pause-review')
  @HttpCode(200)
  pause(@Req() request: AuthRequest, @Param('id') rawId: string, @Body() body: unknown) {
    return this.service.pause(request.auth.account, rawId, body)
  }

  @Post(':id/dismiss-report')
  @HttpCode(200)
  dismiss(@Req() request: AuthRequest, @Param('id') rawId: string, @Body() body: unknown) {
    return this.service.dismiss(request.auth.account, rawId, body)
  }

  @Post(':id/source-response')
  @HttpCode(200)
  sourceResponse(@Req() request: AuthRequest, @Param('id') rawId: string, @Body() body: unknown) {
    return this.service.sourceResponse(request.auth.account, rawId, body)
  }

  @Post(':id/review')
  @HttpCode(200)
  review(@Req() request: AuthRequest, @Param('id') rawId: string, @Body() body: unknown) {
    return this.service.review(request.auth.account, rawId, body)
  }

  @Post(':id/review-history')
  @HttpCode(200)
  history(@Req() request: AuthRequest, @Param('id') rawId: string) {
    return this.service.history(request.auth.account, rawId)
  }

  @Post(':id/review-orders/:orderId/resolve')
  @HttpCode(200)
  resolveAffectedOrder(
    @Req() request: AuthRequest,
    @Param('id') rawId: string,
    @Param('orderId') rawOrderId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') header?: string | string[]
  ) {
    const key = header === undefined ? randomUUID() : idempotencyKey(header)
    return this.service.resolveAffectedOrder(request.auth.account, key, rawId, rawOrderId, body)
  }
}

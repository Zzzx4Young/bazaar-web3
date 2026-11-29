-- Supports order detail issue/refund lookups and admin dispute queue queries.
CREATE INDEX "IssueRecord_orderId_createdAt_id_idx"
  ON "IssueRecord"("orderId", "createdAt", "id");

CREATE INDEX "RefundRequest_orderId_createdAt_id_idx"
  ON "RefundRequest"("orderId", "createdAt", "id");

CREATE INDEX "RefundRequest_status_orderId_idx"
  ON "RefundRequest"("status", "orderId");

-- Supports periodic orphan media expiry sweep without scanning all media assets.
CREATE INDEX "MediaAsset_status_createdAt_idx"
  ON "MediaAsset"("status", "createdAt");

-- Supports admin listing review queue without scanning clear, non-pending listings.
CREATE INDEX "Listing_review_queue_idx"
  ON "Listing"("reviewUpdatedAt" DESC, "id" DESC)
  WHERE "reviewPending" = true OR "reviewStatus" <> 'clear';

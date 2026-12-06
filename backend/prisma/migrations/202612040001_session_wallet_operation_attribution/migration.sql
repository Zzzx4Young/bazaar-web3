ALTER TABLE "Session" ADD COLUMN "revokedByWalletOperationId" UUID;

CREATE OR REPLACE FUNCTION clear_session_wallet_operation_attribution()
RETURNS trigger AS $$
BEGIN
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS NOT NULL THEN
    NEW."revokedByWalletOperationId" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER session_clear_wallet_operation_attribution
BEFORE UPDATE ON "Session"
FOR EACH ROW
EXECUTE FUNCTION clear_session_wallet_operation_attribution();

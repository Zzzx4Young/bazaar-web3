-- Allow the lock-free object deletion state ('deleting') introduced for M02 cleanup.
ALTER TABLE "PrivateUpload" DROP CONSTRAINT "PrivateUpload_state_check";
ALTER TABLE "PrivateUpload" ADD CONSTRAINT "PrivateUpload_state_check" CHECK (
  "status" IN (
    'uploading',
    'receiving',
    'quarantined',
    'checking',
    'ready',
    'rejected',
    'check_timeout',
    'cleanup_pending',
    'deleting',
    'expired',
    'cleaned'
  )
);

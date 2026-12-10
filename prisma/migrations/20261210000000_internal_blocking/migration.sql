ALTER TABLE "NumberPolicy" ADD COLUMN "automationResumeAfter" TIMESTAMP(3);

-- Existing blocks remain effective locally, regardless of the old Meta sync result.
UPDATE "NumberPolicy" SET "remoteStatus" = NULL;

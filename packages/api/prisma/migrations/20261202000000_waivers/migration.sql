-- CreateTable
CREATE TABLE "waivers" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "contract_id" UUID NOT NULL,
    "consumer_service_id" UUID,
    "rule" TEXT NOT NULL,
    "pointer" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by" TEXT,
    "revoke_reason" TEXT,

    CONSTRAINT "waivers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waiver_events" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "waiver_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "waiver_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "waivers_workspace_id_contract_id_created_at_idx" ON "waivers"("workspace_id", "contract_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "waivers_workspace_id_id_key" ON "waivers"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "waiver_events_waiver_id_action_key" ON "waiver_events"("waiver_id", "action");

-- AddForeignKey
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_workspace_id_contract_id_fkey" FOREIGN KEY ("workspace_id", "contract_id") REFERENCES "contracts"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_workspace_id_consumer_service_id_fkey" FOREIGN KEY ("workspace_id", "consumer_service_id") REFERENCES "services"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waiver_events" ADD CONSTRAINT "waiver_events_workspace_id_waiver_id_fkey" FOREIGN KEY ("workspace_id", "waiver_id") REFERENCES "waivers"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;



-- Rule ids the CLI can report; pointers are "" (the root) or RFC 6901 JSON Pointers.
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_rule_check" CHECK ("rule" IN (
  'type.changed', 'type.widened', 'type.narrowed', 'field.removed', 'field.added.optional',
  'field.added.required', 'required.added', 'required.removed', 'schema.unsupported'
));
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_pointer_check" CHECK (
  length("pointer") <= 500 AND ("pointer" = '' OR "pointer" ~ '^(/([^~/]|~[01])*)+$')
);
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_reason_check" CHECK (length(btrim("reason")) >= 10 AND length("reason") <= 500);
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_created_by_check" CHECK (length("created_by") > 0);
-- Every waiver expires, at most 90 days after it was granted.
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_expiry_check" CHECK (
  "expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '90 days'
);
-- Revocation fields are set together, by someone, with a reason.
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_revocation_check" CHECK (
  ("revoked_at" IS NULL AND "revoked_by" IS NULL AND "revoke_reason" IS NULL)
  OR ("revoked_at" IS NOT NULL AND length("revoked_by") > 0 AND length(btrim("revoke_reason")) > 0)
);

ALTER TABLE "waiver_events" ADD CONSTRAINT "waiver_events_action_check" CHECK ("action" IN ('created', 'revoked'));
ALTER TABLE "waiver_events" ADD CONSTRAINT "waiver_events_actor_check" CHECK (length("actor") > 0);

-- A waiver's terms never change; the only allowed update is revoking it once.
CREATE FUNCTION "waivers_guard_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."revoked_at" IS NOT NULL THEN
    RAISE EXCEPTION 'waiver % is already revoked', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."revoked_at" IS NULL
    OR (NEW."id", NEW."workspace_id", NEW."contract_id", NEW."consumer_service_id", NEW."rule", NEW."pointer",
        NEW."reason", NEW."created_by", NEW."created_at", NEW."expires_at")
       IS DISTINCT FROM
       (OLD."id", OLD."workspace_id", OLD."contract_id", OLD."consumer_service_id", OLD."rule", OLD."pointer",
        OLD."reason", OLD."created_by", OLD."created_at", OLD."expires_at")
  THEN
    RAISE EXCEPTION 'waiver terms are immutable; only revocation is allowed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "waivers_revoke_only"
  BEFORE UPDATE ON "waivers"
  FOR EACH ROW EXECUTE FUNCTION "waivers_guard_update"();

CREATE FUNCTION "waiver_events_reject_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'waiver_events rows are immutable'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "waiver_events_immutable"
  BEFORE UPDATE ON "waiver_events"
  FOR EACH ROW EXECUTE FUNCTION "waiver_events_reject_update"();

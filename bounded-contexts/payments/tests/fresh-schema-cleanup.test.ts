import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  paymentsOrderInputSchemaMigrations,
  paymentsOrderInputSchemaSql,
} from "../features/payments/integrations/order-input/order-input-schema";
import { paymentsPaymentSchemaMigrations, paymentsPaymentSchemaSql } from "../features/payments/read-model/schema";
import {
  paymentsOrderCancellationRefundEffectSchemaMigrations,
  paymentsOrderCancellationRefundEffectSchemaSql,
} from "../features/refunds/integrations/ordering/order-cancellation-refund-effect-schema";
import {
  paymentsSupportRefundEffectSchemaMigrations,
  paymentsSupportRefundEffectSchemaSql,
} from "../features/refunds/integrations/support/support-refund-effect-schema";
import { paymentsSchemaSql } from "../support/runtime-support/schema";

const paymentsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(paymentsRoot, "..", "..");

describe("fresh payments schemas", () => {
  it("keeps final checkout payment columns in base schemas without compatibility shims", () => {
    const checkoutAdjacentSchemas = [
      paymentsPaymentSchemaSql,
      paymentsOrderInputSchemaSql,
      paymentsSupportRefundEffectSchemaSql,
    ];

    for (const schema of checkoutAdjacentSchemas) {
      expect(schema).not.toMatch(/ADD COLUMN IF NOT EXISTS/i);
      expect(schema).not.toMatch(/DROP CONSTRAINT/i);
      expect(schema).not.toMatch(/regexp_replace\(support_request_id/i);
      expect(schema).not.toMatch(/request_json/i);
    }

    expect(paymentsPaymentSchemaSql).toContain("balance_credit_amount numeric(12, 2) NOT NULL DEFAULT 0");
    expect(paymentsPaymentSchemaSql).toContain("saved_checkout_instrument_id text NULL");
    expect(paymentsPaymentSchemaSql).toContain("readiness text NOT NULL CHECK");
    expect(paymentsOrderInputSchemaSql).toContain("source_reference_id text NULL");
    expect(paymentsOrderInputSchemaSql).toContain("shipping_allowance_percentage_bps integer NOT NULL DEFAULT 500");
    expect(paymentsSupportRefundEffectSchemaSql).toContain("refund_effect_id text NOT NULL");
  });

  it("keeps Payments localization free of schema and query payloads", () => {
    const localization = [
      "contracts/localization/locales/en/payments.ts",
      "bounded-contexts/payments/features/payments/ui/localization/locales/en.ts",
    ]
      .map((path) => readFileSync(resolve(repoRoot, path), "utf8"))
      .join("\n");

    expect(localization).not.toContain("CREATE TABLE IF NOT EXISTS payments_");
    expect(localization).not.toContain("ALTER TABLE payments_");
    expect(localization).not.toContain("FROM payments_payment_pages");
    expect(localization).not.toMatch(/payments\.features\.[^"]*(?:schema|queries|Schema)\./);
  });

  it("expands retained payment creation reservations after creating the table at boot", () => {
    const tableDefinition = paymentsSchemaSql.indexOf(
      "CREATE TABLE IF NOT EXISTS payments_payment_creation_reservations",
    );
    const expansion = paymentsSchemaSql.indexOf("ALTER TABLE payments_payment_creation_reservations");

    expect(tableDefinition).toBeGreaterThanOrEqual(0);
    expect(expansion).toBeGreaterThan(tableDefinition);
  });

  it("expands retained provider operations after the base schema with the same recovery columns as the ledger", () => {
    const expansion = paymentsSchemaSql.indexOf("ALTER TABLE payments_provider_operations");
    expect(paymentsPaymentSchemaSql).toContain("CREATE TABLE IF NOT EXISTS payments_provider_operations");
    expect(paymentsSchemaSql).toContain(paymentsPaymentSchemaSql);
    expect(expansion).toBeGreaterThan(
      paymentsSchemaSql.indexOf(paymentsPaymentSchemaSql) + paymentsPaymentSchemaSql.length,
    );
    const bootSql = paymentsSchemaSql.slice(expansion, paymentsSchemaSql.indexOf(";", expansion));
    const migrationSql = paymentsPaymentSchemaMigrations
      .flatMap(({ statements }) => [...statements])
      .find((sql) => sql.startsWith("ALTER TABLE payments_provider_operations"));
    for (const column of [
      "creation_protocol text NULL",
      "inline_dispatched_at timestamptz NULL",
      "creation_replay_blocked_at timestamptz NULL",
      "creation_failures integer CHECK (creation_failures BETWEEN 0 AND 3) NOT NULL DEFAULT 0",
    ]) {
      expect(bootSql).toContain(`ADD COLUMN IF NOT EXISTS ${column}`);
      expect(migrationSql).toContain(`ADD COLUMN IF NOT EXISTS ${column}`);
    }
  });

  it("adds the waiting events column to retained refund effect tables after creating them at boot", () => {
    for (const { table, base, migrations } of [
      {
        table: "payments_order_cancellation_refund_effects",
        base: paymentsOrderCancellationRefundEffectSchemaSql,
        migrations: paymentsOrderCancellationRefundEffectSchemaMigrations,
      },
      {
        table: "payments_support_refund_effects",
        base: paymentsSupportRefundEffectSchemaSql,
        migrations: paymentsSupportRefundEffectSchemaMigrations,
      },
    ]) {
      const column = "ADD COLUMN IF NOT EXISTS waiting_events jsonb NULL";
      const expansion = paymentsSchemaSql.indexOf(`ALTER TABLE ${table}`);

      expect(base).toContain("waiting_events jsonb NULL");
      expect(base).not.toMatch(/ADD COLUMN IF NOT EXISTS/i);
      expect(expansion).toBeGreaterThan(paymentsSchemaSql.indexOf(base) + base.length - 1);
      expect(paymentsSchemaSql.slice(expansion, paymentsSchemaSql.indexOf(";", expansion))).toContain(column);
      expect(migrations.flatMap(({ statements }) => [...statements]).join("\n")).toContain(`${table} ${column}`);
    }
  });

  it("keeps additive migrations for stale checkout payment read-model tables", () => {
    const migrationSql = [...paymentsOrderInputSchemaMigrations, ...paymentsPaymentSchemaMigrations]
      .flatMap((migration) => migration.statements)
      .join("\n");
    const migrationIds = paymentsOrderInputSchemaMigrations.map((migration) => migration.migrationId);

    expect(migrationSql).toContain("payments_order_inputs ADD COLUMN IF NOT EXISTS sales_tax_amount");
    expect(migrationSql).toContain("payments_order_inputs ADD COLUMN IF NOT EXISTS marketplace_checkout_fee_amount");
    expect(migrationSql).toContain("payments_order_inputs ADD COLUMN IF NOT EXISTS seller_payout_amount");
    expect(migrationSql).toContain("payments_order_inputs ADD COLUMN IF NOT EXISTS pending_payment_at");
    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS authenticity_fee_amount");
    expect(migrationIds).toContain("20260707_payments_order_inputs_checkout_terms_convergence");
    expect(migrationIds).toContain("20260718_payments_order_inputs_authenticity_fee_amount");
    expect(migrationSql).toContain("payments_payment_pages ADD COLUMN IF NOT EXISTS seller_payouts");
    expect(migrationSql).toContain("payments_payment_pages ADD COLUMN IF NOT EXISTS disputed_at");
  });

  it("keeps additive migrations for support refund return inputs", () => {
    const migrationSql = paymentsSupportRefundEffectSchemaMigrations
      .flatMap((migration) => migration.statements)
      .join("\n");

    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS return_delivered_at");
    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS refund_release_due_at");
    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS return_condition_disputed_at");
    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS return_shipping_deduction_amount");
  });

  it("keeps indexes for migration-added payment instrument columns out of boot-time schema SQL", () => {
    const providerFingerprintIndex = "payments_saved_checkout_instruments_provider_fingerprint_idx";
    const paymentMigrationSql = paymentsPaymentSchemaMigrations.flatMap((migration) => migration.statements).join("\n");

    expect(paymentsPaymentSchemaSql).toContain("provider_fingerprint text NULL");
    expect(paymentsPaymentSchemaSql).not.toContain(providerFingerprintIndex);
    expect(paymentMigrationSql).toContain(
      "payments_saved_checkout_instruments ADD COLUMN IF NOT EXISTS provider_fingerprint",
    );
    expect(paymentMigrationSql).toContain(providerFingerprintIndex);
  });

  it("builds the buyer's index on payment creation reservations outside boot-time schema SQL", () => {
    const index = "CREATE INDEX CONCURRENTLY IF NOT EXISTS payments_creation_reservations_buyer_idx";

    expect(paymentsSchemaSql).not.toContain("payments_creation_reservations_buyer_idx");
    expect(paymentsPaymentSchemaMigrations.flatMap(({ statements }) => [...statements]).join("\n")).toContain(index);
  });
});

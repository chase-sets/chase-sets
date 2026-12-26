import { z } from "zod";

// Decoded money responses. Objects stay loose so a field added by a newer Payments API still decodes during a
// rolling deploy; every field listed here is required in the shape it has always had.

const paymentsProviderEventSchema = z.looseObject({
  provider_event_id: z.string(),
  provider_name: z.string(),
  event_kind: z.string(),
  provider_object_reference: z.string().nullable(),
  received_at: z.string(),
});

export const paymentsPaymentDetailSchema = z.looseObject({
  payment_id: z.string(),
  buyer_account_id: z.string(),
  order_ids: z.array(z.string()).readonly(),
  amount: z.string(),
  balance_credit_amount: z.string(),
  processor_amount: z.string(),
  marketplace_checkout_fee_amount: z.string(),
  marketplace_checkout_fee_policy_version: z.string().nullable(),
  marketplace_checkout_fee_quote_fingerprint: z.string().nullable(),
  payment_method_category: z.string().nullable(),
  saved_checkout_instrument_id: z.string().nullable(),
  currency_code: z.string(),
  processor_name: z.string(),
  processor_payment_kind: z.enum(["checkout-session", "payment-intent", "balance-credit"]).nullable(),
  processor_payment_reference: z.string().nullable(),
  processor_client_secret: z.string().nullable(),
  processor_redirect_url: z.string().nullable(),
  processor_status: z.string(),
  source_context: z.string().nullable(),
  source_reference_id: z.string().nullable(),
  status: z.string(),
  failure_code: z.string().nullable(),
  failure_message: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  captured_at: z.string().nullable(),
  failed_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  processor_publishable_key: z.string().nullable(),
  provider_events: z.array(paymentsProviderEventSchema).readonly(),
});

export type PaymentsPaymentDetail = z.infer<typeof paymentsPaymentDetailSchema>;

const paymentsCheckoutFeeQuoteSchema = z.looseObject({
  payment_method_category: z.enum(["card", "bank-account", "platform-credit"]),
  external_basis_amount: z.string(),
  marketplace_checkout_fee_amount: z.string(),
  marketplace_checkout_fee_reduction_amount: z.string(),
  total_amount: z.string(),
  processor_amount: z.string(),
  policy_version: z.string(),
  quote_fingerprint: z.string(),
  quoted_at: z.string(),
});

export const paymentsCheckoutStatusSchema = z.looseObject({
  order_ids: z.array(z.string()).readonly(),
  currency_code: z.string(),
  amount: z.string(),
  marketplace_checkout_fee: paymentsCheckoutFeeQuoteSchema,
  payment_method_quotes: z.array(paymentsCheckoutFeeQuoteSchema).readonly(),
  wallet_credit: z.looseObject({
    requested_amount: z.string(),
    applied_amount: z.string(),
    external_amount: z.string(),
  }),
  can_start_payment: z.boolean(),
  unavailable_reasons: z.array(z.string()).readonly(),
  unavailable_reason_details: z
    .array(
      z.looseObject({
        code: z.string(),
        message: z.string(),
      }),
    )
    .readonly(),
});

export type PaymentsCheckoutStatus = z.infer<typeof paymentsCheckoutStatusSchema>;

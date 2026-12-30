/** The answer to previewing one payout request. */
export type SettlementPayoutPreview = Readonly<{
  account_id: string;
  requested_amount: string;
  fee_amount: string;
  net_amount: string;
  monthly_active_fee_amount: string;
  is_first_payout_of_month: boolean;
  fee_policy_version: string;
  fee_lines: readonly Readonly<{
    code: "payout-fee" | "monthly-active-fee";
    label: string;
    amount: string;
  }>[];
  currency_code: string;
  available_balance_amount: string;
  platform_available_amount: string;
  estimated_wallet_balance_after: string;
  can_request: boolean;
  unavailable_reasons: readonly string[];
  unavailable_reason_details: readonly Readonly<{
    code: string;
    message: string;
  }>[];
}>;

export type SettlementPayoutQuickAmounts = Readonly<{
  currency_code: string;
  minimum_amount: string;
  maximum_amount: string;
  full_available_amount: string;
}>;

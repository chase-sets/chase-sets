import { queryVocabularyPolicy } from "../domain/query-vocabulary-policy";

// Only active revisions of the Discovery-owned vocabulary are visible. Keep
// the candidate windows and ordering fields so a reader can pick the policy
// at the request instant, including a boundary crossed during a cache hit.
export const discoverySuggestionVocabularyReaderViewSql = `CREATE VIEW public.discovery_suggestion_vocabulary_candidates
WITH (security_invoker = false, security_barrier = true) AS
SELECT document_id, value, effective_from, effective_until, updated_at
FROM public.platform_policy_documents
WHERE policy_key = '${queryVocabularyPolicy.policyKey}' AND status = 'active'`;

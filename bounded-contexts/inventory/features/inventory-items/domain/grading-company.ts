/** Other names of the grading companies Catalog has. eBay writes most of them as "Certified Guaranty Company (CGC)". */
const gradingCompanyNames: ReadonlyMap<string, string> = new Map([
  ["PROFESSIONAL SPORTS AUTHENTICATOR", "PSA"],
  ["BECKETT", "BGS"],
  ["BGS/BECKETT", "BGS"],
  ["BECKETT GRADING SERVICES", "BGS"],
  ["CGC CARDS", "CGC"],
  ["CERTIFIED GUARANTY COMPANY", "CGC"],
  ["SPORTSCARD GUARANTY CORPORATION", "SGC"],
  ["ACE GRADING", "ACE"],
  ["TAG GRADING", "TAG"],
  ["TECHNICAL AUTHENTICATION & GRADING", "TAG"],
  ["REVOLUTION CARD GRADING", "RCG"],
  ["BECKETT COLLECTORS CLUB GRADING", "BCCG"],
  ["AUTOMATED GRADING SYSTEMS", "AGS"],
  ["FORENSIC CARD GRADING", "FCG"],
]);

/** One name for a grading company, however a file or Catalog writes it. */
export function gradingCompanyKey(name: string): string {
  const company = name.normalize("NFKC").trim().toUpperCase().replace(/\s+/gu, " ");
  return (
    /\((PSA|BGS|CGC|SGC|ACE|TAG|RCG|BCCG|AGS|FCG)\)$/u.exec(company)?.[1] ?? gradingCompanyNames.get(company) ?? company
  );
}

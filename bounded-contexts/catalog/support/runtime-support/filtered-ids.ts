const generatedListSql = /^SELECT \*( FROM [\s\S]+?) LIMIT \$\d+ OFFSET \$\d+$/;

/**
 * Turns a generated `SELECT *` list query into one for the ids of every row its filter matches, in
 * the same order and without the list's page. A bulk change by filter must cover all of them.
 */
export function catalogFilteredIdsSql(listSql: string, idColumn: string): string {
  const selected = generatedListSql.exec(listSql)?.[1];
  if (!selected) {
    throw new Error("Catalog can only select every id from a generated list query.");
  }
  return `SELECT ${idColumn}${selected}`;
}

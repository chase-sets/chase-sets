import { writeFileSync } from "node:fs";
import path from "node:path";
import { acquireHeavySlot } from "../lib/heavy-slot.mjs";

acquireHeavySlot("script-battery");

const { formatSqlPartition, sqlPartitionPath } = await import("./sql-execution-surface-partition-format.mjs");
const { classifySqlExecutionSurface, exceptionalSqlPartition, listNonTestTypeScriptModules } =
  await import("./sql-execution-surface.mjs");

const repoRoot = path.resolve(import.meta.dirname, "../..");
const files = listNonTestTypeScriptModules(repoRoot);
const result = classifySqlExecutionSurface({ repoRoot, files });
const partition = exceptionalSqlPartition(files, result);
writeFileSync(sqlPartitionPath, await formatSqlPartition(partition), "utf8");
console.log(
  `Wrote ${path.relative(repoRoot, sqlPartitionPath).replaceAll("\\", "/")}: ` +
    `${partition.sqlExecuting.length} SQL-executing, ${partition.unprovableForm.length} unprovable-form, ` +
    `${result.modules.length - partition.sqlExecuting.length - partition.unprovableForm.length} not-SQL; ` +
    `${partition.unresolvedMemberRoots.count} unresolved member roots.`,
);

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const files = [
  "batch_documents_page.css",
  "channels_page.css",
  "imports_page.css",
  "packing_slips_page.css",
  "pricing_health_page.css",
  "search_page.css",
].map((file) => path.join(root, "deployables", "corten-pilot", "marketplace", "src", "views", file));
const literalColor = /#[0-9a-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch)\s*\(/i;
const violations = files.flatMap((file) => {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  return lines.flatMap((line, index) =>
    literalColor.test(line) ? [`${path.relative(root, file)}:${index + 1}: ${line.trim()}`] : [],
  );
});

if (violations.length > 0) {
  console.error("Corten route CSS must use semantic color and shadow tokens:\n" + violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Corten semantic CSS guard passed (${files.length} files).`);
}

export function parseVerifyStaticChain(packageJson) {
  const chain = packageJson?.scripts?.["verify:static"];
  if (typeof chain !== "string" || chain.trim() === "") {
    throw new Error("package.json scripts.verify:static must be a non-empty command chain");
  }
  return chain.split(/\s*&&\s*/).map((command) => {
    const match = /^pnpm run ([^\s]+)(?:\s+(.*))?$/.exec(command.trim());
    if (!match) throw new Error(`Unsupported verify:static link: ${command}`);
    const link = { name: match[1], command: command.trim(), forwarded: match[2] ?? "" };
    Object.defineProperty(link, "script", { value: packageJson.scripts[match[1]], enumerable: false });
    return link;
  });
}

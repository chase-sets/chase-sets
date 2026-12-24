// scripts/bundle-node-service.mjs writes deployables/<service>/dist for the service it is given, so only that package's
// own build with it shows where a dist file comes from.
export function buildsOwnServiceBundle(buildCommand, packageDirectory) {
  const service = /^deployables\/([^/]+)$/.exec(packageDirectory)?.[1];
  return service !== undefined && buildCommand === `node ../../scripts/bundle-node-service.mjs ${service}`;
}

// `start:production` runs the service and `<command>:production` runs that command, each from its own dist file.
export function productionLauncherFiles(scriptName) {
  const production = /^([a-z-]+):production$/.exec(scriptName)?.[1];
  if (!production) return null;
  const entry = production === "start" ? "main" : production;
  return { generated: `dist/${entry}.js`, source: `src/${entry}.ts` };
}

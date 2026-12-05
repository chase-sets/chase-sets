import path from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

export const doksValuesProbeChartPath = fileURLToPath(new URL("./values-probe/", import.meta.url));
const outputTemplate = "templates/values.tpl";
const chartName = "doks-values-probe";
const transportSwitches = new Set(["--atomic", "--wait", "--create-namespace"]);
const transportOptions = new Set(["--namespace", "--timeout", "--version"]);
const valueOverrides = new Set(["--set", "--set-string"]);

function isArgument(arg) {
  return typeof arg === "string" && arg.length > 0 && !arg.startsWith("-") && !/[\r\n\u0000]/u.test(arg);
}

function isLocalAbsolute(file) {
  return typeof file === "string" && path.isAbsolute(file) && !/^(?:\\\\|\/\/)/u.test(file);
}

function isOwnedValuesFile(file, valuesRoot) {
  if (!isLocalAbsolute(file) || !isLocalAbsolute(valuesRoot) || /[",]/u.test(file)) return false;
  try {
    const root = realpathSync(valuesRoot);
    const resolved = realpathSync(file);
    if (!isLocalAbsolute(root) || !isLocalAbsolute(resolved)) return false;
    const relative = path.relative(root, resolved);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative) &&
      /\.ya?ml$/u.test(relative)
    );
  } catch {
    return false;
  }
}

function unsupported() {
  throw new Error("Unsupported DOKS Helm install plan; cannot derive expected release values.");
}

export function readDoksHelmUpgrade(command) {
  const releaseIndex = command?.[2] === "--install" ? 3 : 2;
  if (
    !Array.isArray(command) ||
    command[0] !== "helm" ||
    command[1] !== "upgrade" ||
    !isArgument(command[releaseIndex]) ||
    !isArgument(command[releaseIndex + 1])
  ) {
    unsupported();
  }
  return { release: command[releaseIndex], reference: command[releaseIndex + 1], optionStart: releaseIndex + 2 };
}

export function planDoksValuesRender(command, valuesRoot) {
  const { optionStart } = readDoksHelmUpgrade(command);
  const material = [];
  for (let index = optionStart; index < command.length; index += 1) {
    const flag = command[index];
    if (transportSwitches.has(flag)) continue;
    const value = command[++index];
    if (!isArgument(value)) unsupported();
    if (transportOptions.has(flag)) continue;
    if (flag === "--values" ? !isOwnedValuesFile(value, valuesRoot) : !valueOverrides.has(flag)) unsupported();
    material.push(flag, value);
  }
  if (material.length === 0) unsupported();

  // Empty chart defaults and no cluster validation: only Helm's input merge gets rendered.
  return ["template", chartName, doksValuesProbeChartPath, ...material, "--show-only", outputTemplate];
}

export function decodeDoksValuesRender(output) {
  if (typeof output !== "string") throw new Error("Invalid DOKS Helm values render.");
  try {
    const lines = output.trim().split(/\r?\n/u);
    if (lines.length !== 3 || lines[0] !== "---" || lines[1] !== `# Source: ${chartName}/${outputTemplate}`) {
      throw new Error();
    }
    const payload = JSON.parse(lines[2]);
    if (
      payload?.apiVersion !== "v1" ||
      payload.kind !== "ConfigMap" ||
      payload.metadata?.name !== chartName ||
      typeof payload.data?.["values.json"] !== "string"
    ) {
      throw new Error();
    }
    const values = JSON.parse(payload.data["values.json"]);
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
    return values;
  } catch {
    // Do not include input from the renderer in an error or release receipt.
    throw new Error("Invalid DOKS Helm values render.");
  }
}

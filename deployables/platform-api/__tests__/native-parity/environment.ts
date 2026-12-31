import type { Bench } from "./bench";

type Settings = Readonly<Record<string, string>>;

/**
 * Runs `during` with these settings on both sides. The TypeScript API reads its own at each request, and a
 * native host when it starts. One that is empty is not set.
 */
export async function under(bench: Bench, settings: Settings, during: () => Promise<void>) {
  const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
  const put = (name: string, value: string | undefined) => {
    if (value) process.env[name] = value;
    else delete process.env[name];
  };
  try {
    for (const [name, value] of Object.entries(settings)) put(name, value);
    await bench.restart(settings);
    await during();
  } finally {
    for (const [name, value] of before) put(name, value);
    await bench.restart();
  }
}

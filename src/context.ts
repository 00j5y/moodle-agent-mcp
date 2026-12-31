import type { Connections } from "./connections.ts";
import { asTyped, isInCache } from "./launch.ts";
import type { Messages } from "./messages.ts";
import type { Asker } from "./prompt.ts";
import type { Paths } from "./settings.ts";
import type { KeyPlaceName, Secrets, Vault } from "./vault.ts";

/** What each command works with. */
export interface Context {
  messages: Messages;
  paths: Paths;
  connections: Connections;
  place: KeyPlaceName | undefined;
  /** For `signin`: the session goes to, or comes from, another computer. */
  session?: "print" | "receive" | undefined;
  /** What follows the name of the command. */
  given: string[];
  ask: Asker;
  say: (text: string) => void;
  /** Once is enough, for a command that saves several secrets. */
  isKeyPlaceTold?: boolean;
  isCacheTold?: boolean;
}

/** The command to copy: this very program, never a name to look up on npm. */
export function commandLine(name: string): string {
  return `${asTyped(["node", process.argv[1] ?? ""])} ${name}`;
}

/** Before something else keeps the path of this program, to start it later. */
export function sayIfInCache(context: Context): void {
  if (context.isCacheTold || !isInCache()) return;
  context.say(context.messages.inCache);
  context.isCacheTold = true;
}

type Change = (secrets: Secrets) => void;

/**
 * Checks that the vault works before asking the user for anything, then lets
 * `obtain` save there what it got. Leaves no empty vault behind if it got
 * nothing.
 */
export async function keep(
  { connections: { vault }, place, messages, say }: Context,
  obtain: (save: (change: Change) => Promise<void>) => Promise<void>,
): Promise<void> {
  const isNew = await vault.prepare(place);
  try {
    await obtain(async (change) => {
      // Another command may have erased the vault meanwhile.
      while (!(await vault.update(change))) await vault.prepare(place);
    });
  } catch (error) {
    // An empty vault does no harm: the trouble to tell is still the first one.
    if (isNew) {
      await vault.discardIfEmpty().catch(() => say(messages.emptyVaultLeft));
    }
    throw error;
  }
}

export async function sayWhereKeyIs(
  context: Context,
  vault: Vault,
): Promise<void> {
  const { messages, paths, say } = context;
  if (context.isKeyPlaceTold) return;
  if ((await vault.keyPlace()) === "file") {
    say(messages.keptInFile(paths.keyFile));
  }
  context.isKeyPlaceTold = true;
}

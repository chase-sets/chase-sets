import type { Bench } from "./bench";
import { id } from "./callers";
import { sides } from "./databases";

const tables = ["auth_identity_user_memberships", "auth_identity_memberships"] as const;

/** Whether a member acts, by the status of the User and by the table that holds the membership. */
export async function membership({ compare, databases, at }: Bench) {
  const [member, user, aside] = [id("mem", 1), id("usr", 1), id("usr", 99)];
  const everywhere = (sql: string, values: readonly string[]) =>
    Promise.all(sides.map((side) => databases.on(side, "auth").query(sql, [...values])));
  const status = (value: string) =>
    everywhere("UPDATE auth_identity_users SET status = $2 WHERE user_id = $1", [user, value]);
  const rename = (from: string, to: string) =>
    everywhere("UPDATE auth_identity_users SET user_id = $2 WHERE user_id = $1", [from, to]);
  const move = (from: string, to: string) =>
    everywhere(
      `WITH moved AS (DELETE FROM ${from} WHERE membership_id = $1 RETURNING *) INSERT INTO ${to} SELECT * FROM moved`,
      [member],
    );
  const [first, second] = tables;

  for (const table of tables) {
    if (table === second) await move(first, second);
    const acts = async (name: string) => {
      for (const caller of ["owner", "agent"] as const)
        await compare.same(`${name}, ${caller}, ${table}`, 200, at("/preferences", caller));
    };
    await acts("an active User");
    await status("suspended");
    for (const caller of ["owner", "agent"] as const)
      await compare.same(`a suspended User, ${caller}, ${table}`, 401, at("/preferences", caller));
    await compare.same(`another member, ${table}`, 200, at("/preferences", "manager"));
    await status("active");
    await acts("a User who is active again");
    await rename(user, aside);
    await acts("a User without a row");
    await rename(aside, user);
  }
  await move(second, first);
  await compare.same("as it was", 200, at("/preferences", "owner"));
}

import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";

/**
 * The id of one of the User's Contact Methods. The email a User is created with is named after the User;
 * every other Contact Method has an id of its own.
 */
export function parseContactMethodId(value: unknown, userId: string): string {
  const primaryEmail = `${userId}-primary-email`;
  return typeof value === "string" && value.trim() === primaryEmail
    ? primaryEmail
    : parseTypedIdBoundary(value, "ctm", "contactMethodId");
}

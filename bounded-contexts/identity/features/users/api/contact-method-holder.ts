import { t } from "@chase-sets/localization";
import type { ContactMethodType } from "../../../support/runtime-support/common";
import type { UserServices } from "./runtime";

type ContactMethodReads = Pick<UserServices, "getUserByEmail" | "getUserByPhone">;

/** Whether a User other than this one has the contact method. */
export async function isHeldByAnotherUser(
  services: ContactMethodReads,
  userId: string,
  type: ContactMethodType,
  value: string,
): Promise<boolean> {
  const holder = type === "email" ? await services.getUserByEmail(value) : await services.getUserByPhone(value);
  return holder !== null && holder.user_id !== userId;
}

export const contactMethodInUseMessage = () => t("identity.features.users.api.route.contact.method.in.use");

// One account per provisioned mailbox. Removing the Azure setting revokes
// collection immediately even if the user's consent row still exists.
export function approvedMailbox(account: string): string | null {
  if (!/^urn:li:person:[\w-]+$/.test(account)) return null;
  try {
    const map = JSON.parse(process.env.PGI_MAIL_ACCOUNTS ?? "{}");
    const mailbox = map?.[account];
    if (typeof mailbox !== "string" || !/^[^\s@]+@[^\s@]+$/.test(mailbox)) return null;
    const duplicates = Object.values(map).filter((v) => String(v).toLowerCase() === mailbox.toLowerCase());
    return duplicates.length === 1 ? mailbox.toLowerCase() : null;
  } catch {
    return null;
  }
}

export const senders = [
  "messages-noreply@linkedin.com",
  "notifications-noreply@linkedin.com",
  "invitations@linkedin.com",
];
export const isNotification = (address: string) => senders.includes(address.trim().toLowerCase());

import type { Message } from "./model.ts";

/** Portable imports have no native status records. Attach a change to the first reply,
 * preserving the user's prompt. A segment without a reply still gets its label. */
export function labeledMessages(rows: { message: Message; label?: string }[]): Message[] {
  const messages: Message[] = [];
  let pending: { label: string; index: number } | undefined;
  const flush = (index = pending?.index) => {
    if (!pending || index === undefined) return;
    const message = messages[index]!;
    message.text = `[${pending.label}]\n\n${message.text}`;
    pending = undefined;
  };
  for (const { message, label } of rows) {
    if (label) {
      flush();
      pending = { label, index: messages.length };
    }
    messages.push({ ...message });
    if (message.role === "assistant") flush(messages.length - 1);
  }
  flush();
  return messages;
}

export function extractChatReply(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = parsed.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : text;
  } catch {
    return text;
  }
}

export function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

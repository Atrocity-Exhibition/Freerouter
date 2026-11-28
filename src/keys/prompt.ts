import { isCancel, password } from "@clack/prompts";
import { FreerouterError } from "../util/errors";

function requireTty(): void {
  if (!process.stdin.isTTY) {
    throw new FreerouterError("Entering a secret requires an interactive terminal (TTY).");
  }
}

export async function promptSecret(message: string): Promise<string> {
  requireTty();
  const value = await password({ message, mask: "*" });
  if (isCancel(value)) {
    throw new FreerouterError("Operation cancelled.");
  }
  return typeof value === "string" ? value : "";
}

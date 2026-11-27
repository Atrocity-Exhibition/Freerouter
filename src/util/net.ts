export function displayHost(bind: string): string {
  if (bind === "0.0.0.0" || bind === "::" || bind === "[::]") {
    return "127.0.0.1";
  }
  return bind;
}

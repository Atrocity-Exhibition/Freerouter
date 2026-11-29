export function displayHost(bind: string): string {
  if (bind === "0.0.0.0" || bind === "::" || bind === "[::]") {
    return "127.0.0.1";
  }
  return bind;
}

/** Host to probe when checking whether the gateway is listening on a bind address. */
export function probeHost(bind: string): string {
  if (bind === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (bind === "::" || bind === "[::]") {
    return "::1";
  }
  return bind;
}

export function hostForUrl(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) return host;
  return host.includes(":") ? `[${host}]` : host;
}

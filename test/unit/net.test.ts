import { describe, expect, it } from "vitest";
import { displayHost, hostForUrl, probeHost } from "../../src/util/net";

describe("net helpers", () => {
  it("probes loopback for wildcard binds", () => {
    expect(probeHost("0.0.0.0")).toBe("127.0.0.1");
    expect(probeHost("::")).toBe("::1");
    expect(probeHost("[::]")).toBe("::1");
    expect(probeHost("::1")).toBe("::1");
    expect(probeHost("192.168.1.10")).toBe("192.168.1.10");
  });

  it("brackets IPv6 hosts for URLs", () => {
    expect(hostForUrl("::1")).toBe("[::1]");
    expect(hostForUrl("[::1]")).toBe("[::1]");
    expect(hostForUrl("127.0.0.1")).toBe("127.0.0.1");
  });

  it("displays wildcard binds as loopback", () => {
    expect(displayHost("0.0.0.0")).toBe("127.0.0.1");
    expect(displayHost("::")).toBe("127.0.0.1");
    expect(displayHost("localhost")).toBe("localhost");
  });
});

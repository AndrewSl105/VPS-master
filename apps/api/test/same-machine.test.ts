import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { domains, projects, servers } from "../src/db/schema";
import { foreignRoutesOnSharedCaddy, routedHostnames } from "../src/modules/domains/caddy";
import { isSameMachine, sameMachineAs } from "../src/modules/servers/same-machine";
import { addServer, removeServer, serverDto } from "../src/modules/servers/service";
import { nodes } from "../src/nodes/registry";

const noop = () => undefined;

describe("isSameMachine", () => {
  it("matches a shared address, whichever field holds it", () => {
    expect(isSameMachine({ host: "198.51.100.7" }, { publicIpv4: "198.51.100.7" })).toBe(true);
    expect(isSameMachine({ publicIpv6: "2001:DB8::7" }, { publicIpv6: "2001:db8::7" })).toBe(true);
  });
  it("matches the SSH host key", () => {
    expect(
      isSameMachine(
        { hostKeyFingerprint: "SHA256:abc" },
        { hostKeyFingerprint: "SHA256:abc", host: "other.example.com" },
      ),
    ).toBe(true);
  });
  it("is false for different machines, a record against itself, and empty fields", () => {
    expect(isSameMachine({ host: "198.51.100.7" }, { host: "198.51.100.8" })).toBe(false);
    expect(isSameMachine({ id: "a", host: "198.51.100.7" }, { id: "a", host: "198.51.100.7" })).toBe(false);
    expect(isSameMachine({ host: null, publicIpv4: null }, { host: null, publicIpv4: null })).toBe(false);
  });
});

describe("routedHostnames", () => {
  it("collects every match.host of every HTTP server, lower-cased", () => {
    const cfg = {
      apps: {
        http: {
          servers: {
            srv0: {
              routes: [
                { match: [{ host: ["A.example.com"] }] },
                { match: [{ host: ["b.example.com", "www.b.example.com"] }] },
                { handle: [] },
              ],
            },
          },
        },
      },
    };
    expect(routedHostnames(cfg).sort()).toEqual(["a.example.com", "b.example.com", "www.b.example.com"]);
  });
  it("tolerates empty or odd configs", () => {
    expect(routedHostnames(null)).toEqual([]);
    expect(routedHostnames({ apps: {} })).toEqual([]);
  });
});

describe("one VPS added twice (an SSH record and an agent record)", () => {
  beforeAll(() => {
    runMigrations();
    db.insert(servers)
      .values([
        {
          id: "twin-ssh",
          name: "Desk (ssh)",
          transport: "ssh",
          status: "online",
          host: "198.51.100.20",
          port: 22,
          username: "deploy",
          publicIpv4: "198.51.100.20",
          hostKeyFingerprint: "SHA256:twin",
          dockerVersion: "29.0",
          dataDir: "/var/lib/panel-node",
        },
        {
          id: "twin-agent",
          name: "Desk (agent)",
          transport: "agent",
          status: "online",
          publicIpv4: "198.51.100.20",
          dockerVersion: "29.0",
          dataDir: "/var/lib/panel-node",
        },
        {
          id: "elsewhere",
          name: "Elsewhere",
          transport: "agent",
          status: "online",
          publicIpv4: "198.51.100.99",
          dockerVersion: "29.0",
          dataDir: "/var/lib/panel-node",
        },
      ])
      .run();
    db.insert(projects)
      .values([
        {
          id: "tp1",
          name: "desk-prod",
          slug: "desk-prod",
          repoUrl: "https://github.com/x/desk",
          authType: "public",
          serverId: "twin-agent",
        },
        {
          id: "tp2",
          name: "moved",
          slug: "moved",
          repoUrl: "https://github.com/x/moved",
          authType: "public",
          serverId: "elsewhere",
        },
      ])
      .run();
    db.insert(domains)
      .values([
        {
          id: "td1",
          projectId: "tp1",
          hostname: "desk.example.com",
          serviceName: "client",
          containerPort: 80,
          status: "active",
        },
        {
          id: "td2",
          projectId: "tp2",
          hostname: "moved.example.com",
          serviceName: "web",
          containerPort: 80,
          status: "active",
        },
      ])
      .run();
  });

  it("each record lists the other as the same machine", () => {
    expect(sameMachineAs(nodes.server("twin-ssh")).map((s) => s.id)).toEqual(["twin-agent"]);
    expect(serverDto(nodes.server("twin-agent")).sameMachineAs).toEqual(["Desk (ssh)"]);
    expect(serverDto(nodes.server("elsewhere")).sameMachineAs).toEqual([]);
  });

  it("the SSH record's Caddy sync would drop the agent record's routes: detected", () => {
    expect(foreignRoutesOnSharedCaddy("twin-ssh", ["desk.example.com"])).toEqual([
      { hostname: "desk.example.com", server: "Desk (agent)" },
    ]);
    // The owner itself, and a route left behind by a project now on another machine, are not "foreign".
    expect(foreignRoutesOnSharedCaddy("twin-agent", ["desk.example.com"])).toEqual([]);
    expect(foreignRoutesOnSharedCaddy("twin-ssh", ["moved.example.com"])).toEqual([]);
  });

  it("'Stop and delete' is refused, 'Only detach' is allowed", async () => {
    await expect(
      removeServer("twin-ssh", { confirmName: "Desk (ssh)", mode: "purge" }, noop),
    ).rejects.toMatchObject({ code: "shared_node_stack" });
    expect(
      db
        .select()
        .from(servers)
        .all()
        .some((s) => s.id === "twin-ssh"),
    ).toBe(true);
  });

  it("adding the same address again is refused", () => {
    expect(() =>
      addServer({ host: "198.51.100.20", port: 2222, username: "root", password: "x" }, noop),
    ).toThrow(/already in the panel as "Desk \(ssh\)", "Desk \(agent\)"/);
  });
});

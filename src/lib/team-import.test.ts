import { describe, expect, it } from "vitest";

import { teamImportPreview } from "./team-import";

describe("team import preview", () => {
  it.each([1, 2])("previews version %s team files", (version) => {
    const preview = teamImportPreview({
      format: "openmaus.team",
      version,
      team: {
        name: " Engineering ",
        description: " Ships software ",
        members: [{ name: " Ada ", title: " Tech Lead " }],
        ...(version === 1
          ? { room: { name: "Engineering", bulletin: "", defaultResponder: { kind: "everyone" } } }
          : {}),
      },
    });

    expect(preview).toMatchObject({
      name: "Engineering",
      description: "Ships software",
      members: [{ name: "Ada", title: "Tech Lead" }],
    });
  });

  it("rejects unsupported and empty files", () => {
    expect(() => teamImportPreview({ format: "openmaus.team", version: 3, team: {} })).toThrow("not supported");
    expect(() =>
      teamImportPreview({ format: "openmaus.team", version: 2, team: { name: "Empty", members: [] } }),
    ).toThrow("no members");
  });

  it("previews a team or playbook with more than 200 bots", () => {
    const bots = Array.from({ length: 201 }, (_, i) => ({ key: `bot-${i}`, name: `Bot ${i}` }));
    expect(teamImportPreview({ format: "openmaus.team", version: 2, team: { name: "Big", members: bots } }).members).toHaveLength(201);
    expect(teamImportPreview({ format: "openmaus.package", version: 1, package: { name: "Big", agents: bots } }).members).toHaveLength(201);
  });

  it("previews the complete package setup before installation", () => {
    const preview = teamImportPreview({
      format: "openmaus.package",
      version: 1,
      package: {
        name: "Lead Desk",
        summary: "Find qualified conversations.",
        agents: [
          { key: "scout", name: "Scout", title: "Researcher" },
          { key: "writer", name: "Writer", title: "Outreach" },
        ],
        chiefOfStaff: "scout",
        rooms: [{}],
        playbooks: [{}, {}],
        routines: [{}],
        requirements: {
          apps: [
            { label: "Reddit" },
            { label: "Google Sheets", optional: true },
          ],
        },
      },
    });

    expect(preview).toMatchObject({
      kind: "package",
      name: "Lead Desk",
      chiefOfStaff: "Scout",
      rooms: 1,
      playbooks: 2,
      routines: 1,
      apps: [
        { label: "Reddit", optional: false },
        { label: "Google Sheets", optional: true },
      ],
    });
  });

  it("previews a portable Markdown playbook", () => {
    const preview = teamImportPreview(`---
botmrr: 1
name: Lead Desk
summary: Find qualified conversations.
agents:
  - key: scout
    name: Scout
    title: Researcher
chiefOfStaff: scout
rooms: []
playbooks: []
routines: []
requirements:
  apps:
    - label: Reddit
---

# Lead Desk

## Activation

Create the team.`);

    expect(preview).toMatchObject({
      kind: "package",
      name: "Lead Desk",
      chiefOfStaff: "Scout",
      apps: [{ label: "Reddit", optional: false }],
    });
  });

  it("keeps user-facing copy free of BotMRR and .mausteam.json", () => {
    expect(() => teamImportPreview({ format: "nope" })).toThrow(
      "This is not a Wink playbook or a team file.",
    );
    expect(() => teamImportPreview("plain text")).toThrow(
      "This file doesn't start with a team playbook part, so it can't be imported.",
    );
    expect(() => teamImportPreview("---\n[]\n---\n")).toThrow(
      "This file is missing the team's plan, so it can't be imported.",
    );
    expect(() => teamImportPreview("---\nbotmrr: 9\nname: x\n---\n")).toThrow(
      "This playbook Markdown version is not supported.",
    );
    expect(() => teamImportPreview({ format: "openmaus.package", version: 2, package: {} })).toThrow(
      "Playbook version 2 is not supported.",
    );
  });
});

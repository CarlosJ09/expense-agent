import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRegistry, defineTool, toToolSpec } from "./registry.ts";

const searchTool = defineTool({
  name: "search",
  description: "Searches things.",
  inputSchema: z.object({
    query: z.string().describe("What to look for"),
    limit: z.number().int().default(10),
  }),
  risk: "read",
  async handler(input) {
    return input;
  },
});

describe("toToolSpec", () => {
  it("converts the zod schema into an OpenAI function spec", () => {
    const spec = toToolSpec(searchTool);

    expect(spec.type).toBe("function");
    expect(spec.function.name).toBe("search");
    expect(spec.function.description).toBe("Searches things.");
    expect(spec.function.parameters).toMatchObject({
      type: "object",
      properties: { query: { type: "string", description: "What to look for" } },
      // Fields with defaults are optional for the model to send.
      required: ["query"],
    });
  });

  it("omits the $schema key, which models don't need", () => {
    expect(toToolSpec(searchTool).function.parameters).not.toHaveProperty("$schema");
  });
});

describe("createRegistry", () => {
  it("looks tools up by name and exposes their specs", () => {
    const registry = createRegistry([searchTool]);

    expect(registry.get("search")).toBe(searchTool);
    expect(registry.get("missing")).toBeUndefined();
    expect(registry.specs()).toHaveLength(1);
  });

  it("rejects duplicate tool names", () => {
    expect(() => createRegistry([searchTool, searchTool])).toThrow(/Duplicate tool name: search/);
  });
});

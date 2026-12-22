// Copyright (c) 2026 Spencer Williams
// Licensed under the MIT License.

import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { ERAS } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

describe("stdio server process", () => {
    test.each(ERAS)("serves a $era client", async ({ era, mode }) => {
        const client = new Client(
            { name: "stdio-test-client", version: "1.0.0" },
            { versionNegotiation: { mode } }
        );
        await client.connect(new StdioClientTransport({
            command: process.execPath,
            args: [CLI],
            stderr: "ignore",
        }));
        try {
            expect(client.getProtocolEra()).toBe(era);
            expect(client.getServerVersion().name).toBe("fp-conv-mcp");

            const { tools } = await client.listTools();
            expect(tools.map((t) => t.name)).toContain("convert_format");

            const result = await client.callTool({
                name: "encode_number",
                arguments: { value: 1.5, format: "fp16" },
            });
            expect(JSON.parse(result.content[0].text).hex).toBe("0x3E00");

            const failed = await client.callTool({
                name: "encode_number",
                arguments: { value: 1, format: "bogus" },
            });
            expect(failed.isError).toBe(true);
            expect(failed.content[0].text).toMatch(/Unknown format/);
        } finally {
            await client.close();
        }
    });
});

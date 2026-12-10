import manifest from "../../package.json" with { type: "json" };

/**
 * The coordinate skill's version, from its package manifest: what the CLI and the MCP server report.
 */
export const COORDINATE_VERSION: string = manifest.version;

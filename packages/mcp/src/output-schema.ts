import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ListToolsRequestSchema,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';

type JsonNode = unknown;

const isRecord = (node: JsonNode): node is Record<string, JsonNode> =>
  node !== null && typeof node === 'object' && !Array.isArray(node);

/** Keywords whose value is instance data, never a schema: kept verbatim. */
const LITERAL_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);

/** Keywords whose value maps names to schemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
]);

/**
 * A copy of `schema` in which no object schema forbids keys it does not
 * list: every `additionalProperties: false` on an object schema is dropped,
 * at any depth, and everything else is kept as it is. Literal values are
 * data, not schemas, so nothing inside them is touched.
 */
const openObjects = (schema: JsonNode): JsonNode => {
  if (Array.isArray(schema)) {
    return schema.map(openObjects);
  }
  if (!isRecord(schema)) {
    return schema;
  }
  const isObjectSchema = schema.type === 'object';
  return Object.fromEntries(
    Object.entries(schema)
      .filter(
        ([key, value]) =>
          !(isObjectSchema && key === 'additionalProperties' && value === false)
      )
      .map(([key, value]) => {
        if (LITERAL_KEYWORDS.has(key)) {
          return [key, value];
        }
        if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
          return [
            key,
            Object.fromEntries(
              Object.entries(value).map(([name, entry]) => [
                name,
                openObjects(entry),
              ])
            ),
          ];
        }
        return [key, openObjects(value)];
      })
  );
};

const openTools = (result: ListToolsResult): ListToolsResult => ({
  ...result,
  tools: result.tools.map((tool) =>
    tool.outputSchema
      ? {
          ...tool,
          outputSchema: openObjects(
            tool.outputSchema
          ) as typeof tool.outputSchema,
        }
      : tool
  ),
});

/**
 * Publishes every tool's output schema with its objects open to keys they do
 * not list, so an output key added in a later release is not an error to a
 * client that still holds the schema of the build before.
 *
 * Why it matters: a client fetches the tool list once, when it connects, and
 * checks every `structuredContent` against the output schema it got then; a
 * session outlives a deploy. The SDK turns each zod output object into a JSON
 * Schema object with `additionalProperties: false`, so the first call after a
 * deploy that added a key, at any depth, was refused by every such client
 * until it reconnected. Opening the published schema costs no check on this
 * side: the server validates its own output with zod, which already accepts
 * keys an object does not list.
 *
 * The SDK builds the tools/list answer itself, from the registered zod
 * schemas, and installs its handler when the first tool registers. So this
 * wraps the handler as it is installed and opens each output schema in the
 * answer: call it before the first tool registers.
 */
export const openOutputSchemas = (server: McpServer): void => {
  const protocol = server.server;
  const setRequestHandler = protocol.setRequestHandler.bind(protocol);
  protocol.setRequestHandler = ((
    schema: unknown,
    handler: (...args: unknown[]) => unknown
  ) =>
    setRequestHandler(
      schema as never,
      (schema === ListToolsRequestSchema
        ? async (...args: unknown[]) =>
            openTools((await handler(...args)) as ListToolsResult)
        : handler) as never
    )) as typeof protocol.setRequestHandler;
};

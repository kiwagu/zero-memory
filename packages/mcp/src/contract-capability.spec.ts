import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { CONTRACT_VERSION, entityIdSchemas } from '@workspace/contracts';
import type { ICommandBus, IQueryBus } from '@workspace/cqrs';
import { describe, expect, it } from 'vitest';

import { buildMcpServer, CONTRACT_CAPABILITY_KEY } from './mcp-server.js';

/**
 * The handshake is asserted through a REAL client over a linked in-memory
 * transport rather than by reading the server's internals: what matters is
 * what a client actually ends up holding after initialize, and the SDK client
 * parses the result against a closed schema. A test that peeked at the server
 * object would still pass if the capability were dropped in transit — which is
 * precisely the failure mode that ruled out announcing the version through
 * `serverInfo`.
 */
describe('initialize handshake', () => {
  it('announces the contract version to a client that parses the result', async () => {
    const noop = { execute: () => Promise.resolve(undefined) };
    const server = buildMcpServer({
      commandBus: noop as unknown as ICommandBus,
      queryBus: noop as unknown as IQueryBus,
      runInToolContext: (fn) => fn(),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'contract-spec', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const experimental = client.getServerCapabilities()?.experimental;
      expect(experimental?.[CONTRACT_CAPABILITY_KEY]).toEqual({
        version: CONTRACT_VERSION,
      });
      expect(CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

/**
 * A client keeps the tool list it fetched when it connected, and a session
 * outlives a deploy. So after a deploy that adds a key to a tool's output, a
 * client that validates `structuredContent` against its cached output schema
 * still holds the schema of the build before. Adding an output key is an
 * additive change (a minor contract bump), so that client must keep working.
 *
 * The earlier build is reproduced on the wire: the client receives the
 * current `tools/list` answer with the added key taken out of the tool's
 * output schema — exactly the list the earlier build served — and then calls
 * the current server, whose output carries the key.
 */
describe('a client holding the tool list of the build before', () => {
  const memoryId = entityIdSchemas.memory.create();
  const forgetResult = {
    memory_id: memoryId,
    invalidated: true,
    rule: { outcome: 'kept_live', note: 'the rule stays live' },
  };

  type JsonSchema = {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };

  /** Takes `key` out of the object schema at `path` inside `schema`. */
  const withoutKey = (schema: JsonSchema, path: string[], key: string) => {
    const node = path.reduce<JsonSchema | undefined>(
      (at, step) => at?.properties?.[step],
      schema
    );
    if (!node?.properties?.[key]) {
      throw new Error(`no key "${key}" at /${path.join('/')}`);
    }
    delete node.properties[key];
    node.required = node.required?.filter((name) => name !== key);
  };

  type ListedTool = { name: string; outputSchema?: JsonSchema };

  /**
   * Connects a real client to the current server. `rewrite`, when given,
   * edits each tools/list answer before the client reads it.
   */
  const connect = async (rewrite?: (tools: ListedTool[]) => void) => {
    const commandBus = { execute: () => Promise.resolve(forgetResult) };
    const queryBus = { execute: () => Promise.resolve(undefined) };
    const server = buildMcpServer({
      commandBus: commandBus as unknown as ICommandBus,
      queryBus: queryBus as unknown as IQueryBus,
      runInToolContext: (fn) => fn(),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'earlier-build', version: '0.0.0' });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const deliver = clientTransport.onmessage;
    clientTransport.onmessage = (message: JSONRPCMessage, extra) => {
      const tools = (message as { result?: { tools?: ListedTool[] } }).result
        ?.tools;
      if (tools && rewrite) rewrite(tools);
      deliver?.(message, extra);
    };
    return { client, server };
  };

  /** Connects a client whose tools/list answers lack `key` at `path`. */
  const connectEarlierClient = async (
    tool: string,
    path: string[],
    key: string
  ) => {
    const connected = await connect((tools) => {
      const listed = tools.find((candidate) => candidate.name === tool);
      if (listed?.outputSchema) withoutKey(listed.outputSchema, path, key);
    });
    const { tools } = await connected.client.listTools();
    // The premise: the client holds an output schema for the tool, and the
    // object at `path` in it lacks the key. Without a schema the client would
    // check nothing, and the call would pass for that reason alone.
    const delivered = tools.find((candidate) => candidate.name === tool)
      ?.outputSchema as JsonSchema | undefined;
    const parent = path.reduce<JsonSchema | undefined>(
      (at, step) => at?.properties?.[step],
      delivered
    );
    expect(parent?.properties, `no object at /${path.join('/')}`).toBeDefined();
    expect(parent?.properties).not.toHaveProperty(key);
    return connected;
  };

  it.each([
    { where: 'at the top level', path: [], key: 'rule' },
    { where: 'inside a nested object', path: ['rule'], key: 'note' },
  ])(
    'keeps calling a tool whose output gained a key $where',
    async ({ path, key }) => {
      const { client, server } = await connectEarlierClient(
        'forget',
        path,
        key
      );
      try {
        const result = await client.callTool({
          name: 'forget',
          arguments: { memory_id: memoryId },
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual(forgetResult);
      } finally {
        await client.close();
        await server.close();
      }
    }
  );

  it('publishes every object of every output schema open', async () => {
    const { client, server } = await connect();
    try {
      const { tools } = await client.listTools();
      const objects: { at: string; additionalProperties: unknown }[] = [];
      const visit = (node: unknown, at: string): void => {
        if (Array.isArray(node)) {
          node.forEach((item, index) => visit(item, `${at}/${index}`));
          return;
        }
        if (node === null || typeof node !== 'object') return;
        const schema = node as {
          type?: unknown;
          additionalProperties?: unknown;
        };
        if (schema.type === 'object') {
          objects.push({
            at,
            additionalProperties: schema.additionalProperties,
          });
        }
        for (const [key, value] of Object.entries(node)) {
          visit(value, `${at}/${key}`);
        }
      };
      for (const tool of tools) {
        if (tool.outputSchema) visit(tool.outputSchema, tool.name);
      }
      // The walk reached nested objects, not only each tool's top level.
      const nested = objects.filter(({ at }) => at.includes('/'));
      expect(nested.length).toBeGreaterThan(0);
      expect(
        objects.filter(
          ({ additionalProperties }) => additionalProperties === false
        )
      ).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

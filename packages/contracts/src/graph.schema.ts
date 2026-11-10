import { z } from 'zod';

import { entityIdSchemas } from './entity-prefixes.js';
import {
  memoryIdSchema,
  memoryKindSchema,
  memoryLinkTypeSchema,
  memoryScopeSchema,
} from './memory.schema.js';

/** An entity id: a branded `ent_` entity id. */
export const entityIdSchema = entityIdSchemas.entity.schema;
export type EntityId = z.infer<typeof entityIdSchema>;

/** Mint a fresh entity id (trusted construction). */
export const newEntityId = (): EntityId => entityIdSchemas.entity.create();

/** Kinds of knowledge-graph entities (controlled vocabulary, DESIGN §6.4). */
export const entityTypeSchema = z.enum([
  'person',
  'project',
  'repo',
  'package',
  'service',
  'tool',
  'library',
  'concept',
]);
export type EntityType = z.infer<typeof entityTypeSchema>;

/** Kinds of entity->entity edges (controlled vocabulary). */
export const edgeTypeSchema = z.enum([
  'uses',
  'works_on',
  'prefers',
  'part_of',
  'depends_on',
  'decided',
  'replaces',
  'relates_to',
]);
export type EdgeType = z.infer<typeof edgeTypeSchema>;

/** An entity mention attached to a `remember` call. */
export const entityMentionSchema = z.object({
  name: z.string().min(1),
  type: entityTypeSchema.optional(),
});
export type EntityMention = z.infer<typeof entityMentionSchema>;

/** One entity row as listed/searched by the `entities` tool. */
export const entityHitSchema = z.object({
  id: entityIdSchema,
  name: z.string(),
  type: entityTypeSchema,
  scope: memoryScopeSchema,
  created_at: z.string(),
});
export type EntityHit = z.infer<typeof entityHitSchema>;

/** Entity as it appears inside a context briefing or an enriched recall hit. */
export const contextEntitySchema = z.object({
  id: entityIdSchema,
  name: z.string(),
  type: entityTypeSchema,
  /**
   * Present when the briefing collapsed same-named duplicate entities into
   * this row: the distinct types seen across the duplicates. Additive — old
   * packs (and non-briefing contexts) omit it.
   */
  types: z.array(entityTypeSchema).optional(),
  /** How many duplicate entity rows this collapsed row represents. */
  count: z.number().int().positive().optional(),
});
export type ContextEntity = z.infer<typeof contextEntitySchema>;

/** Edge as it appears inside a context briefing (endpoints are names). */
export const contextEdgeSchema = z.object({
  src: z.string(),
  dst: z.string(),
  type: edgeTypeSchema,
  weight: z.number().optional(),
});
export type ContextEdge = z.infer<typeof contextEdgeSchema>;

/** Memory as it appears inside a context briefing. */
export const contextMemorySchema = z.object({
  id: memoryIdSchema,
  content: z.string(),
  kind: memoryKindSchema,
  scope: memoryScopeSchema,
  created_at: z.string(),
  score: z.number().optional(),
  /**
   * True when the briefing capped an over-long content to its first N
   * characters (the full text stays one `recall` away by id). Additive —
   * absent means the content is complete.
   */
  truncated: z.boolean().optional(),
});
export type ContextMemory = z.infer<typeof contextMemorySchema>;

/**
 * A memory reachable from a hit through a TYPED LINK, delivered as a stub.
 *
 * Atomic facts are stored one per memory; the relations that give them meaning
 * (what superseded this, what it contradicts, what it came from) are edges,
 * and a flat hit list drops them. A stub restores the connection for almost no
 * tokens: it says WHICH memory, HOW it relates, and to WHICH hit — the body
 * stays one `recall` (or `zm://memory/{id}`) away, so the caller spends
 * context only on the relations it actually wants.
 */
export const relatedMemorySchema = z.object({
  id: memoryIdSchema,
  /** The hit this memory is related to. */
  of: memoryIdSchema,
  /** How it relates — direction is normalized to "of -> id". */
  relation: memoryLinkTypeSchema,
  kind: memoryKindSchema,
  /** The opening of the content, whitespace-collapsed. Never the whole body. */
  preview: z.string(),
});
export type RelatedMemory = z.infer<typeof relatedMemorySchema>;

/** `rule_candidates.id`: `rlc_` + 16 + `.` + 10 Crockford characters. */
export const ruleCandidateIdSchema = entityIdSchemas.rule_candidate.schema;
export type RuleCandidateId = z.infer<typeof ruleCandidateIdSchema>;

/**
 * How much of a standing rule a delivery carries: the whole text, the
 * headline plus the applicability gate, or the headline alone. Absent on
 * packs from servers that deliver every rule whole.
 */
export const ruleDeliveryLevelSchema = z.enum(['full', 'gate', 'headline']);
export type RuleDeliveryLevel = z.infer<typeof ruleDeliveryLevelSchema>;

/**
 * Standing rule as it appears inside a context briefing: the promoted rule's
 * imperative text plus whether the owner PINNED it. A pinned rule leads the
 * array — it is exempt from the delivery cap and TTL, so ranking can never
 * drop it — and carries the flag so the reader can tell a guaranteed rule
 * from one that merely fit.
 */
export const contextRuleSchema = z.object({
  /**
   * The delivered text: the whole rule at level `full` (and whenever `level`
   * is absent), otherwise the headline. Always present, so a client that
   * knows nothing of levels still reads a true statement of the rule's name.
   */
  text: z.string(),
  pinned: z.boolean(),
  id: ruleCandidateIdSchema.optional(),
  /**
   * When the rule binds a task. A briefing carries it only at level `gate`,
   * where the line shows it; a read of `zm://rules` or `zm://rules/{id}`
   * carries it whenever the rule has one.
   */
  applies_when: z.string().optional(),
  level: ruleDeliveryLevelSchema.optional(),
});
export type ContextRule = z.infer<typeof contextRuleSchema>;

/**
 * One rule a `build_context` call actually handed the agent, as its metering
 * row records it: the rule's id and the level it arrived at once the result
 * was fitted to the client. Identifiers only, never rule text.
 */
export const ruleDeliveredSchema = z.object({
  id: ruleCandidateIdSchema,
  level: ruleDeliveryLevelSchema,
});
export type RuleDelivered = z.infer<typeof ruleDeliveredSchema>;

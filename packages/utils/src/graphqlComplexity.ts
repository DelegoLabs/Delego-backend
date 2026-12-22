/**
 * GraphQL query complexity analysis (Issue #100).
 *
 * Scoping note: this implements the complexity-scoring core needed to
 * reject expensive queries — depth checking and a per-field cost
 * estimator — as a provider-agnostic module operating on a minimal
 * abstract query-shape (`QueryNode`), not tied to a specific GraphQL
 * server. It does NOT stand up an actual GraphQL server/schema/resolvers,
 * DataLoader wiring, subscriptions, or persisted queries — choosing
 * Apollo vs Yoga vs Mercurius is a toolchain decision that shouldn't be
 * made unilaterally here. Whichever server is chosen, this module's
 * `computeQueryCost`/`checkQueryComplexity` can be wired into that
 * server's validation/plugin hooks with a small adapter that flattens its
 * AST into `QueryNode`s.
 */

/** Minimal structural GraphQL AST types compatible with `graphql`'s AST nodes
 * without requiring `graphql` as an external dependency. */
export interface GraphQLNameNode {
  readonly kind: "Name";
  readonly value: string;
}

export interface GraphQLFieldNode {
  readonly kind: "Field";
  readonly alias?: GraphQLNameNode;
  readonly name: GraphQLNameNode;
  readonly selectionSet?: GraphQLSelectionSetNode;
}

export interface GraphQLInlineFragmentNode {
  readonly kind: "InlineFragment";
  readonly selectionSet?: GraphQLSelectionSetNode;
}

export interface GraphQLFragmentSpreadNode {
  readonly kind: "FragmentSpread";
  readonly name: GraphQLNameNode;
}

export type GraphQLSelectionNode =
  | GraphQLFieldNode
  | GraphQLInlineFragmentNode
  | GraphQLFragmentSpreadNode
  | { readonly kind: string };

export interface GraphQLSelectionSetNode {
  readonly kind: "SelectionSet";
  readonly selections: readonly GraphQLSelectionNode[];
}

export interface GraphQLOperationDefinitionNode {
  readonly kind: "OperationDefinition";
  readonly selectionSet: GraphQLSelectionSetNode;
}

export interface GraphQLFragmentDefinitionNode {
  readonly kind: "FragmentDefinition";
  readonly name: GraphQLNameNode;
  readonly selectionSet: GraphQLSelectionSetNode;
}

export type GraphQLDefinitionNode =
  | GraphQLOperationDefinitionNode
  | GraphQLFragmentDefinitionNode
  | { readonly kind: string };

export interface GraphQLDocumentNode {
  readonly kind: "Document";
  readonly definitions: readonly GraphQLDefinitionNode[];
}

interface GraphQLToken {
  type: "name" | "punct" | "spread" | "string" | "other";
  value: string;
}

function tokenizeGraphQL(source: string): GraphQLToken[] {
  const tokens: GraphQLToken[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    // Whitespace, BOM, or insignificant commas
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "," || ch === "\ufeff") {
      i += 1;
      continue;
    }

    // Line comments
    if (ch === "#") {
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1;
      continue;
    }

    // Block string """..."""
    if (ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (source[i] === "\\" && source[i + 1] === '"' && source[i + 2] === '"' && source[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      tokens.push({ type: "string", value: '"""' });
      continue;
    }

    // Single-line string "..."
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: "string", value: '"' });
      continue;
    }

    // Spread operator ...
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ type: "spread", value: "..." });
      i += 3;
      continue;
    }

    // Punctuators
    if ("{}()[]:@=!$|&".includes(ch)) {
      tokens.push({ type: "punct", value: ch });
      i += 1;
      continue;
    }

    // Names
    if (/[_A-Za-z]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[_0-9A-Za-z]/.test(source[i])) i += 1;
      tokens.push({ type: "name", value: source.slice(start, i) });
      continue;
    }

    // Numbers or other literals
    const start = i;
    i += 1;
    while (i < len && !/[\s,#"{}()[\]:@=!$|&.]/.test(source[i])) i += 1;
    tokens.push({ type: "other", value: source.slice(start, i) });
  }

  return tokens;
}

/** Lightweight GraphQL document parser producing a minimal AST sufficient for
 * operation/fragment traversal and alias counting. */
export function parseGraphQLDocument(source: string): GraphQLDocumentNode {
  const tokens = tokenizeGraphQL(source);
  let pos = 0;

  const peek = (offset = 0): GraphQLToken | undefined => tokens[pos + offset];
  const next = (): GraphQLToken | undefined => tokens[pos++];

  const skipBalanced = (open: string, close: string): void => {
    if (peek()?.type !== "punct" || peek()?.value !== open) return;
    next();
    let depth = 1;
    while (pos < tokens.length && depth > 0) {
      const tok = next();
      if (tok?.type === "punct" && tok.value === open) depth += 1;
      else if (tok?.type === "punct" && tok.value === close) depth -= 1;
    }
  };

  const skipDirectives = (): void => {
    while (peek()?.type === "punct" && peek()?.value === "@") {
      next(); // @
      if (peek()?.type === "name") next(); // directive name
      if (peek()?.type === "punct" && peek()?.value === "(") {
        skipBalanced("(", ")");
      }
    }
  };

  const parseSelectionSet = (): GraphQLSelectionSetNode => {
    const selections: GraphQLSelectionNode[] = [];
    if (peek()?.type !== "punct" || peek()?.value !== "{") {
      return { kind: "SelectionSet", selections };
    }
    next(); // consume '{'

    while (pos < tokens.length) {
      const tok = peek();
      if (!tok) break;
      if (tok.type === "punct" && tok.value === "}") {
        next(); // consume '}'
        break;
      }

      if (tok.type === "spread") {
        next(); // consume '...'
        const afterSpread = peek();
        if (
          afterSpread?.type === "name" &&
          afterSpread.value !== "on"
        ) {
          // FragmentSpread: ...FragmentName @directives
          const fragName = next()!;
          skipDirectives();
          selections.push({
            kind: "FragmentSpread",
            name: { kind: "Name", value: fragName.value },
          });
        } else {
          // InlineFragment: ... (on TypeCondition)? @directives SelectionSet
          if (afterSpread?.type === "name" && afterSpread.value === "on") {
            next(); // consume 'on'
            if (peek()?.type === "name") next(); // consume type name
          }
          skipDirectives();
          const selectionSet =
            peek()?.type === "punct" && peek()?.value === "{"
              ? parseSelectionSet()
              : undefined;
          selections.push({
            kind: "InlineFragment",
            ...(selectionSet ? { selectionSet } : {}),
          });
        }
        continue;
      }

      if (tok.type === "name") {
        const first = next()!;
        let alias: GraphQLNameNode | undefined;
        let name: GraphQLNameNode = { kind: "Name", value: first.value };

        if (peek()?.type === "punct" && peek()?.value === ":") {
          next(); // consume ':'
          alias = name;
          const fieldTok = peek()?.type === "name" ? next()! : first;
          name = { kind: "Name", value: fieldTok.value };
        }

        if (peek()?.type === "punct" && peek()?.value === "(") {
          skipBalanced("(", ")");
        }
        skipDirectives();

        const selectionSet =
          peek()?.type === "punct" && peek()?.value === "{"
            ? parseSelectionSet()
            : undefined;

        selections.push({
          kind: "Field",
          ...(alias ? { alias } : {}),
          name,
          ...(selectionSet ? { selectionSet } : {}),
        });
        continue;
      }

      // Skip any unexpected token to guarantee forward progress
      next();
    }

    return { kind: "SelectionSet", selections };
  };

  const definitions: GraphQLDefinitionNode[] = [];

  while (pos < tokens.length) {
    const tok = peek();
    if (!tok) break;

    if (tok.type === "punct" && tok.value === "{") {
      definitions.push({
        kind: "OperationDefinition",
        selectionSet: parseSelectionSet(),
      });
      continue;
    }

    if (
      tok.type === "name" &&
      (tok.value === "query" || tok.value === "mutation" || tok.value === "subscription")
    ) {
      next(); // operation type
      if (peek()?.type === "name") next(); // optional operation name
      if (peek()?.type === "punct" && peek()?.value === "(") {
        skipBalanced("(", ")");
      }
      skipDirectives();
      if (peek()?.type === "punct" && peek()?.value === "{") {
        definitions.push({
          kind: "OperationDefinition",
          selectionSet: parseSelectionSet(),
        });
      }
      continue;
    }

    if (tok.type === "name" && tok.value === "fragment") {
      next(); // 'fragment'
      const nameTok = peek()?.type === "name" ? next() : undefined;
      if (peek()?.type === "name" && peek()?.value === "on") {
        next(); // 'on'
        if (peek()?.type === "name") next(); // type condition
      }
      skipDirectives();
      const selectionSet =
        peek()?.type === "punct" && peek()?.value === "{"
          ? parseSelectionSet()
          : { kind: "SelectionSet" as const, selections: [] };
      if (nameTok) {
        definitions.push({
          kind: "FragmentDefinition",
          name: { kind: "Name", value: nameTok.value },
          selectionSet,
        });
      }
      continue;
    }

    next();
  }

  return { kind: "Document", definitions };
}

/** A minimal, server-agnostic representation of one selected field in a
 * query, deep enough to compute depth and per-field cost. */
export interface QueryNode {
  fieldName: string;
  args: Record<string, unknown>;
  children: QueryNode[];
  /** Optional observed alias count supplied by an AST adapter. */
  aliasCount?: number;
}

export type FieldCostEstimator = (args: Record<string, unknown>) => number;

export interface QueryComplexityConfig {
  maxDepth: number;
  maxComplexity: number;
  /** Maximum field aliases across operations and reachable fragments. Default: 100. */
  maxAliases?: number;
  /** Per-field-name cost estimators. A field with no estimator here costs
   * `defaultFieldCost`. */
  estimators: Record<string, FieldCostEstimator>;
  /** Cost charged for a field with no specific estimator. */
  defaultFieldCost: number;
  /** Called with the computed cost after a successful check — for metrics,
   * not enforcement (enforcement is `checkQueryComplexity`'s return value). */
  onCost?: (cost: number) => void;
}

export const DEFAULT_FIELD_COST = 1;
export const DEFAULT_MAX_ALIASES = 100;

/** Count actual GraphQL field aliases in an AST or source string. */
export function countGraphQLAliases(document: GraphQLDocumentNode | string): number {
  const ast = typeof document === "string" ? parseGraphQLDocument(document) : document;
  const fragmentMap = new Map<string, GraphQLFragmentDefinitionNode>();
  for (const definition of ast.definitions) {
    if (definition.kind === "FragmentDefinition") {
      const fragment = definition as GraphQLFragmentDefinitionNode;
      fragmentMap.set(fragment.name.value, fragment);
    }
  }
  const visitedFragments = new Set<string>();
  let count = 0;

  const countSelectionSet = (selectionSet: GraphQLSelectionSetNode): void => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === "Field") {
        const field = selection as GraphQLFieldNode;
        if (field.alias) count += 1;
        if (field.selectionSet) countSelectionSet(field.selectionSet);
      } else if (selection.kind === "InlineFragment") {
        const inlineFragment = selection as GraphQLInlineFragmentNode;
        if (inlineFragment.selectionSet) countSelectionSet(inlineFragment.selectionSet);
      } else if (selection.kind === "FragmentSpread") {
        const spread = selection as GraphQLFragmentSpreadNode;
        const name = spread.name.value;
        if (!visitedFragments.has(name)) {
          visitedFragments.add(name);
          const fragment = fragmentMap.get(name);
          if (fragment?.selectionSet) countSelectionSet(fragment.selectionSet);
        }
      }
    }
  };

  for (const definition of ast.definitions) {
    if (definition.kind === "OperationDefinition") {
      const operation = definition as GraphQLOperationDefinitionNode;
      countSelectionSet(operation.selectionSet);
    }
  }
  return count;
}

/** Compute the maximum nesting depth of a query tree. A leaf field has
 * depth 1. */
export function computeQueryDepth(node: QueryNode): number {
  if (node.children.length === 0) return 1;
  return 1 + Math.max(...node.children.map(computeQueryDepth));
}

/**
 * Compute a query's total cost by summing each field's estimated cost
 * (recursively, including children). A field taking a `first`/`limit`
 * argument typically costs proportional to that limit — that's the
 * estimator's job, not this function's; this just sums whatever the
 * estimators (or the default) report.
 */
export function computeQueryCost(
  node: QueryNode,
  estimators: Record<string, FieldCostEstimator>,
  defaultFieldCost: number = DEFAULT_FIELD_COST,
): number {
  const ownCost = estimators[node.fieldName]?.(node.args) ?? defaultFieldCost;
  const childrenCost = node.children.reduce(
    (sum, child) => sum + computeQueryCost(child, estimators, defaultFieldCost),
    0,
  );
  return ownCost + childrenCost;
}

export interface QueryComplexityResult {
  allowed: boolean;
  depth: number;
  cost: number;
  aliasCount?: number;
  reason?: "max_depth_exceeded" | "max_complexity_exceeded" | "max_aliases_exceeded";
}

/**
 * Check a query against `config`'s depth and complexity limits. Depth is
 * checked before cost, since a too-deep query is rejected outright
 * regardless of what its cost would compute to (an unbounded-depth query
 * can also produce a misleadingly small cost sum if leaf fields are cheap).
 */
export function checkQueryComplexity(
  node: QueryNode | GraphQLDocumentNode | string,
  config: QueryComplexityConfig,
): QueryComplexityResult {
  const maxAliases = config.maxAliases ?? DEFAULT_MAX_ALIASES;
  if (!Number.isInteger(maxAliases) || maxAliases <= 0) {
    throw new TypeError("maxAliases must be a positive integer");
  }

  const isDocument =
    typeof node === "string" ||
    (typeof node === "object" && "kind" in node && node.kind === "Document");
  const aliasCount = isDocument
    ? countGraphQLAliases(typeof node === "string" ? parseGraphQLDocument(node) : (node as GraphQLDocumentNode))
    : (node as QueryNode).aliasCount ?? 0;
  if (aliasCount > maxAliases) {
    return {
      allowed: false,
      depth: isDocument ? 0 : computeQueryDepth(node as QueryNode),
      cost: 0,
      aliasCount,
      reason: "max_aliases_exceeded",
    };
  }

  if (isDocument) {
    return { allowed: true, depth: 0, cost: 0, aliasCount };
  }

  const queryNode = node as QueryNode;
  const depth = computeQueryDepth(queryNode);
  if (depth > config.maxDepth) {
    return { allowed: false, depth, cost: 0, reason: "max_depth_exceeded" };
  }

  const cost = computeQueryCost(queryNode, config.estimators, config.defaultFieldCost);
  config.onCost?.(cost);

  if (cost > config.maxComplexity) {
    return { allowed: false, depth, cost, reason: "max_complexity_exceeded" };
  }

  return { allowed: true, depth, cost };
}

/**
 * A cost estimator for a paginated field — cost scales with the requested
 * page size (`first`/`limit` argument), floored at 1 so an unpaginated or
 * zero-limit call still costs something.
 */
export function paginatedFieldCost(argName: "first" | "limit" = "first", perItemCost = 1): FieldCostEstimator {
  return (args: Record<string, unknown>) => {
    const requested = args[argName];
    const count = typeof requested === "number" && requested > 0 ? requested : 1;
    return count * perItemCost;
  };
}

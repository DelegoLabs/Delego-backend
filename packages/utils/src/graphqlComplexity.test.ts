import { describe, it, expect, vi } from "vitest";
import {
  computeQueryDepth,
  computeQueryCost,
  checkQueryComplexity,
  paginatedFieldCost,
  DEFAULT_FIELD_COST,
  DEFAULT_MAX_ALIASES,
  countGraphQLAliases,
  parseGraphQLDocument,
  type QueryNode,
} from "./graphqlComplexity.js";

function leaf(fieldName: string, args: Record<string, unknown> = {}): QueryNode {
  return { fieldName, args, children: [] };
}

function node(fieldName: string, children: QueryNode[], args: Record<string, unknown> = {}): QueryNode {
  return { fieldName, args, children };
}

describe("computeQueryDepth", () => {
  it("returns 1 for a single leaf field", () => {
    expect(computeQueryDepth(leaf("user"))).toBe(1);
  });

  it("returns the depth of the deepest branch", () => {
    const query = node("user", [node("orders", [leaf("items")])]);
    expect(computeQueryDepth(query)).toBe(3);
  });

  it("takes the max across multiple sibling branches", () => {
    const query = node("user", [leaf("name"), node("orders", [leaf("id")])]);
    expect(computeQueryDepth(query)).toBe(3);
  });
});

describe("computeQueryCost", () => {
  it("charges the default cost for a leaf field with no estimator", () => {
    expect(computeQueryCost(leaf("name"), {})).toBe(DEFAULT_FIELD_COST);
  });

  it("sums costs across children", () => {
    const query = node("user", [leaf("name"), leaf("email")]);
    expect(computeQueryCost(query, {})).toBe(3); // user + name + email
  });

  it("uses a field-specific estimator when provided", () => {
    const estimators = { orders: () => 10 };
    const query = node("user", [node("orders", [], {})], {});
    expect(computeQueryCost(query, estimators)).toBe(1 + 10);
  });

  it("respects a custom defaultFieldCost", () => {
    expect(computeQueryCost(leaf("name"), {}, 5)).toBe(5);
  });
});

describe("checkQueryComplexity", () => {
  it("allows a query within depth and complexity limits", () => {
    const query = node("user", [leaf("name")]);
    const result = checkQueryComplexity(query, {
      maxDepth: 5,
      maxComplexity: 100,
      estimators: {},
      defaultFieldCost: 1,
    });
    expect(result.allowed).toBe(true);
    expect(result.depth).toBe(2);
    expect(result.cost).toBe(2);
  });

  it("rejects a query exceeding maxDepth", () => {
    const query = node("a", [node("b", [node("c", [leaf("d")])])]);
    const result = checkQueryComplexity(query, {
      maxDepth: 2,
      maxComplexity: 1000,
      estimators: {},
      defaultFieldCost: 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("max_depth_exceeded");
  });

  it("rejects a query exceeding maxComplexity even within depth limits", () => {
    const query = node("user", [leaf("orders", { first: 500 })]);
    const result = checkQueryComplexity(query, {
      maxDepth: 5,
      maxComplexity: 50,
      estimators: { orders: paginatedFieldCost("first") },
      defaultFieldCost: 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("max_complexity_exceeded");
  });

  it("checks depth before cost — a too-deep query is rejected regardless of cost", () => {
    const query = node("a", [node("b", [node("c", [leaf("d")])])]);
    const result = checkQueryComplexity(query, {
      maxDepth: 1,
      maxComplexity: 1, // would also fail cost, but depth should be reported
      estimators: {},
      defaultFieldCost: 1,
    });
    expect(result.reason).toBe("max_depth_exceeded");
  });

  it("calls onCost with the computed cost when the query is allowed", () => {
    const onCost = vi.fn();
    const query = leaf("name");
    checkQueryComplexity(query, { maxDepth: 5, maxComplexity: 100, estimators: {}, defaultFieldCost: 1, onCost });
    expect(onCost).toHaveBeenCalledWith(1);
  });

  it("does not call onCost when the query is rejected for depth", () => {
    const onCost = vi.fn();
    const query = node("a", [leaf("b")]);
    checkQueryComplexity(query, { maxDepth: 1, maxComplexity: 100, estimators: {}, defaultFieldCost: 1, onCost });
    expect(onCost).not.toHaveBeenCalled();
  });
});

describe("paginatedFieldCost", () => {
  it("scales cost with the requested page size", () => {
    const estimator = paginatedFieldCost("first", 2);
    expect(estimator({ first: 10 })).toBe(20);
  });

  it("floors at 1 item when no limit argument is given", () => {
    const estimator = paginatedFieldCost("first");
    expect(estimator({})).toBe(1);
  });

  it("floors at 1 item for a zero or negative limit", () => {
    const estimator = paginatedFieldCost("limit");
    expect(estimator({ limit: 0 })).toBe(1);
    expect(estimator({ limit: -5 })).toBe(1);
  });

  it("supports a custom argument name", () => {
    const estimator = paginatedFieldCost("limit", 3);
    expect(estimator({ limit: 5 })).toBe(15);
  });
});

describe("GraphQL alias limits", () => {
  it("counts no aliases, one alias, nested aliases, and inline fragments", () => {
    expect(countGraphQLAliases(parseGraphQLDocument("{ user { name } }"))).toBe(0);
    expect(countGraphQLAliases(parseGraphQLDocument("{ user: person { name } }"))).toBe(1);
    expect(countGraphQLAliases(parseGraphQLDocument("{ root { user: person { profile: profile } } }"))).toBe(2);
    expect(countGraphQLAliases(parseGraphQLDocument("{ ... on User { name: displayName } }"))).toBe(1);
  });

  it("ignores colons inside arguments, directives, comments, and strings", () => {
    const query = `
      # comment: notAnAlias: field
      query WithArgs($id: ID!) {
        user(filter: { key: "a: b" }, note: """x: y""") @include(if: true) {
          display: name
        }
      }
    `;
    expect(countGraphQLAliases(query)).toBe(1);
  });

  it("counts named fragments once even when referenced repeatedly", () => {
    const document = parseGraphQLDocument(`
      query Repeated {
        first: node { ...UserFields }
        second: node { ...UserFields }
      }
      fragment UserFields on Node { name: displayName }
    `);
    expect(countGraphQLAliases(document)).toBe(3);
  });

  it("counts aliases across multiple operations", () => {
    expect(countGraphQLAliases(parseGraphQLDocument(`
      query One { one: node }
      query Two { two: node }
    `))).toBe(2);
  });

  it("allows exactly the custom maximum and rejects beyond it", () => {
    const exact = { ...leaf("user"), aliasCount: 3 };
    expect(checkQueryComplexity(exact, {
      maxDepth: 5,
      maxComplexity: 100,
      maxAliases: 3,
      estimators: {},
      defaultFieldCost: 1,
    }).allowed).toBe(true);

    const exceeded = { ...leaf("user"), aliasCount: 4 };
    const result = checkQueryComplexity(exceeded, {
      maxDepth: 5,
      maxComplexity: 100,
      maxAliases: 3,
      estimators: {},
      defaultFieldCost: 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("max_aliases_exceeded");
    expect(result.aliasCount).toBe(4);
  });

  it("uses the documented default and rejects invalid configuration", () => {
    expect(DEFAULT_MAX_ALIASES).toBe(100);
    expect(() => checkQueryComplexity(leaf("user"), {
      maxDepth: 5,
      maxComplexity: 100,
      maxAliases: 0,
      estimators: {},
      defaultFieldCost: 1,
    })).toThrow("maxAliases must be a positive integer");
  });

  it("rejects aliases through parsed GraphQL documents", () => {
    const result = checkQueryComplexity(
      parseGraphQLDocument("{ first: node second: node third: node }"),
      {
        maxDepth: 10,
        maxComplexity: 100,
        maxAliases: 2,
        estimators: {},
        defaultFieldCost: 1,
      },
    );
    expect(result.reason).toBe("max_aliases_exceeded");
    expect(result.aliasCount).toBe(3);
  });
});
